#!/bin/bash
# ============================================================================
# disk-report.sh — 找出 macOS "系统数据"(System Data) 到底被什么吃掉了
#
# 只统计 / 显示超过阈值的项（默认 100MB）。结果边扫边出，不必等跑完。
#
# 用法:
#   ./disk-report.sh                     # 定点扫描（推荐，1~3 分钟）
#   sudo ./disk-report.sh                # 加 sudo 才能读 /private/var 等受限目录
#   ./disk-report.sh --full              # 全盘 du -d3 扫描（慢）
#   ./disk-report.sh --home-only         # 只扫用户目录
#   THRESHOLD_MB=500 ./disk-report.sh    # 只报 >500MB
#   MAX_LINES=30 ./disk-report.sh        # 每节显示行数（默认 20）
#   ITEM_TIMEOUT=90 ./disk-report.sh     # 单个目录最长统计秒数（默认 90）
#   JOBS=12 ./disk-report.sh             # 并行度（默认 CPU 核数）
#
# 原理 & 坑:
#   * macOS 的 / 和 /System/Volumes/Data 是两个 APFS 卷，du -x 不跨卷；
#     整盘扫描的根用 /System/Volumes/Data。
#   * "系统数据" 是 Apple 的兜底分类，真实内容散落在 /Library、/private/var、
#     ~/Library（缓存/容器/开发产物）、APFS 本地快照里。本脚本逐项拆开。
#   * du 必须走完整棵树，所以目录总数大就慢。这里按子目录并行 + 单项超时，
#     某项卡住（云盘占位文件、巨型 node_modules）不会拖死整轮。
# ============================================================================

set -u

# 内部子命令：只测一个路径（供 xargs 并行调用），必须在参数解析之前
if [ "${1:-}" = "--_du1" ]; then
	du -x -s -k "${2:-}" 2>/dev/null
	exit 0
fi

THRESHOLD_MB=${THRESHOLD_MB:-100}
MAX_LINES=${MAX_LINES:-20}
JOBS=${JOBS:-$(sysctl -n hw.ncpu 2>/dev/null || echo 8)}
ITEM_TIMEOUT=${ITEM_TIMEOUT:-90}
THRESH_K=$((THRESHOLD_MB * 1024))        # du -k 输出单位 KB
THRESH_B=$((THRESHOLD_MB * 1024 * 1024)) # stat 输出单位 Byte

MODE=full_scan
SCOPE=all
for a in "$@"; do
	case "$a" in
	--full) MODE=full ;;
	--home-only) SCOPE=home ;;
	-h | --help)
		sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'
		exit 0
		;;
	*) echo "未知参数: $a（用 --help）" >&2 ;;
	esac
done

# ---------- 家目录 ----------
if [ "$(id -u)" -eq 0 ]; then
	if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ]; then
		USER_HOME=$(eval echo "~$SUDO_USER")
	else
		USER_HOME=$(ls -d /Users/*/ 2>/dev/null | grep -v '/Users/Shared/' | head -n 1)
		[ -n "$USER_HOME" ] && USER_HOME=${USER_HOME%/}
		USER_HOME=${USER_HOME:-$HOME}
	fi
else
	USER_HOME=$HOME
fi

# ---------- 输出格式 ----------
fmt_k() {
	awk '{
		kb = $1; sub(/^[0-9]+[ \t]/, ""); sub(/^[ \t]+/, "")
		if (kb >= 1048576)   s = sprintf("%8.2f GB", kb / 1048576)
		else if (kb >= 1024) s = sprintf("%8.1f MB", kb / 1024)
		else                 s = sprintf("%8d KB", kb)
		printf "  %s  %s\n", s, $0
	}'
}
fmt_b() {
	awk '{
		b = $1; sub(/^[0-9]+[ \t]/, ""); sub(/^[ \t]+/, "")
		if (b >= 1073741824) s = sprintf("%8.2f GB", b / 1073741824)
		else                 s = sprintf("%8.1f MB", b / 1048576)
		printf "  %s  %s\n", s, $0
	}'
}
hr() { printf '%s\n' "────────────────────────────────────────────────────────────────────────"; }
head1() {
	echo
	hr
	echo " $1"
	hr
}

# 单项超时执行（macOS 没有 timeout，自己用子进程 + kill）
tmo() {
	local sec=$1
	shift
	"$@" &
	local pid=$!
	( sleep "$sec" && kill -9 "$pid" 2>/dev/null ) &
	local watch=$!
	wait "$pid" 2>/dev/null
	local rc=$?
	kill -9 "$watch" 2>/dev/null
	wait "$watch" 2>/dev/null
	return $rc
}

du1() { # 输出 "KB<TAB>path"
	local p="$1"
	[ -e "$p" ] || return 0
	local out
	out=$(tmo "$ITEM_TIMEOUT" du -x -s -k "$p" 2>/dev/null)
	[ -n "$out" ] || return 0
	echo "$out"
}

# 流式扫描：每个路径并行测，测完立刻打印（不排序）
scan_stream() {
	local title="$1"
	shift
	echo "  ▸ $title"
	# 收集所有存在的路径
	local list=()
	for p in "$@"; do [ -e "$p" ] && list+=("$p"); done
	if [ ${#list[@]} -eq 0 ]; then
		echo "    (路径不存在)"
		return 0
	fi
	printf '%s\0' "${list[@]}" |
		xargs -0 -n1 -P "$JOBS" -I{} "$0" --_du1 {} 2>/dev/null >"$WRK.tmp"
	awk -v t="$THRESH_K" 'NF >= 2 && $1 >= t' "$WRK.tmp" | sort -rn | head -n "$MAX_LINES" | fmt_k
	rm -f "$WRK.tmp"
}

# 子目录扫描：对 dir 下每个一级子项并行测，排序后输出
scan_children() {
	local title="$1" d="$2"
	[ -d "$d" ] || return 0
	echo "  ▸ $title"
	{ printf '%s\0' "$d"/* "$d"/.[!.]* 2>/dev/null; } |
		xargs -0 -n1 -P "$JOBS" -I{} "$0" --_du1 {} 2>/dev/null >"$WRK.tmp"
	awk -v t="$THRESH_K" 'NF >= 2 && $1 >= t' "$WRK.tmp" | sort -rn | head -n "$MAX_LINES" | fmt_k
	rm -f "$WRK.tmp"
}

# ---------- 内部子命令：只测一个路径（供 xargs 并行调用） ----------
if [ "${1:-}" = "--_du1" ]; then
	# 自带超时：卡住的目录（云盘占位、超大 node_modules）不会拖死整轮
	sec=${ITEM_TIMEOUT:-90}
	du -x -s -k "$2" 2>/dev/null &
	pid=$!
	( sleep "$sec" && kill -9 "$pid" 2>/dev/null ) &
	watch=$!
	wait "$pid" 2>/dev/null
	kill -9 "$watch" 2>/dev/null
	exit 0
fi

WRK=${TMPDIR:-/tmp}/.disk-report.$$
trap 'rm -f "$WRK".* 2>/dev/null' EXIT

# ---------- 0. 概览 ----------
echo
echo "macOS 磁盘占用分析  ·  阈值 ${THRESHOLD_MB}MB  ·  并行 ${JOBS}  ·  单项超时 ${ITEM_TIMEOUT}s  ·  $(date '+%Y-%m-%d %H:%M:%S')"
echo "用户目录: $USER_HOME    sudo: $([ "$(id -u)" -eq 0 ] && echo yes || echo 'no（受限目录读不到，建议 sudo）')"

head1 "0. 容量概况"
df -h / /System/Volumes/Data 2>/dev/null | grep -E 'Filesystem|disk'
echo
echo "  APFS 本地快照（\"系统数据\"里最隐蔽的大头）:"
n=$(diskutil apfs listSnapshots disk3s1 2>/dev/null | grep -c 'com.apple.' || true)
echo "    root 卷快照数: ${n:-0}"
[ "${n:-0}" -gt 0 ] && diskutil apfs listSnapshots disk3s1 2>/dev/null | grep 'Name:' | sed 's/^/    /' | head -n 5
echo "    清理: sudo tmutil thinlocalsnapshots / 20 4   # 只保留 20GB"
echo "          sudo tmutil deletelocalsnapshots /      # 全删"
echo
echo "  Time Machine 目的地:"
tmutil destinationinfo 2>/dev/null | grep -E 'Name|Kind|Mount Point' | sed 's/^/    /' || echo "    (未配置)"

# ---------- 全盘模式 ----------
if [ "$MODE" = "full" ]; then
	head1 "全盘扫描 /System/Volumes/Data（>${THRESHOLD_MB}MB）"
	echo "  400GB 盘要几分钟，请耐心…"
	du -x -k -d 3 /System/Volumes/Data 2>/dev/null |
		awk -v t="$THRESH_K" 'NF >= 2 && $1 >= t' |
		sort -rn | head -n 80 | fmt_k
fi

# ---------- 1. 系统级 ----------
if [ "$SCOPE" = "all" ]; then
	head1 "1. 系统级目录（也会算进\"系统数据\"）"
	scan_children "/Library（Developer/Xcode、Updates、Caches…）" /Library
	echo
	scan_children "/private/var（日志、数据库、swap、TMPDIR）" /private/var
	echo
	scan_children "/Applications（已安装 App）" /Applications
	echo
	scan_stream "/opt + /usr/local（Homebrew）" /opt/homebrew /usr/local
	echo
	scan_children "/Users/Shared" /Users/Shared

	# 快照 / 备份 / 系统更新残留
	head1 "1.5 其它典型系统数据"
	scan_stream "系统更新残留 & 本地备份" \
		/Library/Updates \
		"/Library/Application Support/MobileSync" \
		"/System/Volumes/Data/.Spotlight-V100" \
		"/System/Volumes/Data/.DocumentRevisions-V100" \
		"/System/Volumes/Data/.fseventsd" \
		"/System/Volumes/Data/.TemporaryItems" \
		"/private/var/db/diagnostics" \
		"/private/var/vm"
fi

# ---------- 2. 用户目录 ----------
head1 "2. 用户目录（${USER_HOME}）"
scan_children "家目录第一层" "$USER_HOME"
echo
scan_children "~/Library 第一层" "$USER_HOME/Library"

# ---------- 3. 开发工具 & 缓存 ----------
head1 "3. 开发工具 & 缓存（\"系统数据\"里的隐性大户）"
scan_stream "常见缓存/工具目录总量" \
	"$USER_HOME/.npm" "$USER_HOME/.cache" "$USER_HOME/.pnpm-store" "$USER_HOME/Library/pnpm" \
	"$USER_HOME/.m2" "$USER_HOME/.gradle" "$USER_HOME/.cargo" "$USER_HOME/.rustup" \
	"$USER_HOME/.conda" "$USER_HOME/.nvm" "$USER_HOME/.vscode" "$USER_HOME/.bun" \
	"$USER_HOME/.yarn" "$USER_HOME/.local" "$USER_HOME/.docker" "$USER_HOME/.orbstack" \
	"$USER_HOME/Library/Caches" "$USER_HOME/Library/Containers" \
	"$USER_HOME/Library/Group Containers" "$USER_HOME/Library/Developer" \
	"$USER_HOME/Library/Application Support" "$USER_HOME/.agent-browser" "$USER_HOME/.Trash"
echo

echo "  上述目录内部最大的子项:"
for p in "$USER_HOME/.cache" "$USER_HOME/Library/Caches" "$USER_HOME/.npm" \
	"$USER_HOME/Library/Application Support" "$USER_HOME/Library/pnpm" \
	"$USER_HOME/Library/Developer" "$USER_HOME/Library/Containers" \
	"$USER_HOME/.vscode" "$USER_HOME/Library/Group Containers" "$USER_HOME/.m2"; do
	[ -d "$p" ] || continue
	{ printf '%s\0' "$p"/* "$p"/.[!.]* 2>/dev/null; } |
		xargs -0 -n1 -P "$JOBS" -I{} "$0" --_du1 {} 2>/dev/null
done | awk -v t="$THRESH_K" 'NF >= 2 && $1 >= t' | sort -rn | head -n 25 | fmt_k

# ---------- 4. 大文件 ----------
head1 "4. 单个大文件（>${THRESHOLD_MB}MB）"
echo "  ▸ Spotlight 元数据（秒级，但可能不完整）:"
mdfind "kMDItemFSSize >= $THRESH_B" 2>/dev/null |
	grep -Ev '^/(System|Volumes|dev|cores)/' |
	head -n 400 |
	while IFS= read -r f; do [ -f "$f" ] && stat -f '%z %N' "$f" 2>/dev/null; done |
	awk -v b="$THRESH_B" 'NF >= 2 && $1 >= b' | sort -rn | head -n 20 | fmt_b
echo
echo "  ▸ 热区 find 兜底扫描:"
for d in "$USER_HOME/Downloads" "$USER_HOME/Documents" "$USER_HOME/Movies" \
	"$USER_HOME/Desktop" "$USER_HOME/Library" /Applications /private/var /Library; do
	[ -d "$d" ] || continue
	tmo "$ITEM_TIMEOUT" find "$d" -xdev -type f -size +"${THRESHOLD_MB}"M \
		-exec stat -f '%z %N' {} + 2>/dev/null
done | awk -v b="$THRESH_B" 'NF >= 2 && $1 >= b' | sort -rn | head -n 25 | fmt_b

# ---------- 5. 建议 ----------
head1 "5. 清理建议（先确认路径，再执行）"
cat <<EOF
  本地快照（常见几 GB ~ 几十 GB）
    sudo tmutil thinlocalsnapshots / 20 4
    sudo tmutil deletelocalsnapshots /

  JS 包管理器缓存（本机最大嫌疑）
    npm cache clean --force
    pnpm store prune
    rm -rf ~/Library/Caches/pnpm ~/.pnpm-store

  Python / AI 模型缓存（动辄几 GB）
    rm -rf ~/.cache/uv ~/Library/Caches/pip ~/Library/Caches/ms-playwright
    rm -rf ~/.cache/huggingface ~/.cache/modelscope

  Xcode / 模拟器
    rm -rf ~/Library/Developer/Xcode/DerivedData
    rm -rf ~/Library/Developer/Xcode/iOS\\ DeviceSupport/*
    xcrun simctl delete unavailable

  Electron / 浏览器缓存
    rm -rf ~/Library/Caches/com.microsoft.VSCode.ShipIt
    rm -rf ~/Library/Caches/Google ~/Library/Caches/LarkShell

  系统日志 / 崩溃报告 / TMPDIR
    sudo rm -rf /private/var/db/diagnostics/* /private/var/db/uuidtext/*
    sudo rm -rf /Library/Logs/DiagnosticReports/*
    （/private/var/folders 重启后系统会自动清，别手动删正在用的）

  系统更新残留 / 废纸篓
    sudo rm -rf /Library/Updates/*
    rm -rf ~/.Trash/*

  Homebrew
    brew cleanup --prune=all

  Docker / 虚拟机
    docker system prune -a --volumes
    （OrbStack / UTM / Parallels 需在 App 内收缩虚拟磁盘）

  ⚠ 别动: /System、/private/var/vm（swap）、/private/var/db（系统数据库）、
           ~/Library/Keychains、正在被 Time Machine 使用的快照
EOF

echo
echo "完成。有目录显示为空通常是权限不足 → sudo ./disk-report.sh"
