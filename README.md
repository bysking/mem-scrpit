# Disk Sweeper

本地磁盘扫描 / 清理工具：多线程扫描、目录大小统计、原生目录选择器、删除进废纸篓可还原。
UI 用 React 19 + antd 6（暗色主题），服务端零运行时依赖（`node:http` + SSE 推送）。

**支持 macOS 与 Windows**：目录/文件选择器、废纸篓（删除/还原/彻底删除）、资源管理器定位都有各自的原生实现。

> 起因：macOS「系统数据」占了 300+ GB，需要先看清楚到底是什么再动手。
> 顺带保留了 `disk-report.sh` —— 一条命令出报告的纯 shell 版，适合不动前端时快速定位。

## 快速开始

### 用 npm（推荐，什么都不用装）

```bash
npx @bysking/disk-sweeper               # 起服务并自动打开浏览器
bunx @bysking/disk-sweeper              # 同上（bun 用户）
npx @bysking/disk-sweeper -p 8080       # 换端口
npx @bysking/disk-sweeper --no-open     # 不自动开浏览器
npx @bysking/disk-sweeper scan ~/Library/Caches   # 命令行扫描，不开 UI
```

安装包**零运行时依赖**（只有一个 389 KB 的 tarball），`npx` 拉下来即用。

### Windows

```powershell
npx @bysking/disk-sweeper                                  # 起服务并打开浏览器
npx @bysking/disk-sweeper scan "C:\Users\me\AppData\Local"
npx @bysking/disk-sweeper scan "D:\" --depth 3
```

Windows 上的平台差异（与 macOS 对照）：

| 能力 | macOS | Windows |
| --- | --- | --- |
| 目录/文件选择器 | `osascript choose folder / choose file` | PowerShell + `System.Windows.Forms`（`FolderBrowserDialog` / `OpenFileDialog`），输出按 UTF-8 解码，中文路径不乱码 |
| 删除去处 | 系统废纸篓 `~/.Trash` | 本工具自管理的 `%LOCALAPPDATA%\DiskSweeper\Trash`（**不进系统回收站**，因此面板里能列出与还原） |
| 文件管理器定位 | `open -R`（Finder） | `explorer /select,"路径"`（资源管理器） |
| 卷容量 / 内存 / 进程 | `df`、`sysctl`、`vm_stat`、`ps` | PowerShell + CIM（`Win32_LogicalDisk` / `Win32_OperatingSystem` / `Get-Process`），只列本地固定磁盘 |
| APFS 快照 | 支持（`tmutil`） | 不适用，界面上不显示 |
| 大小口径 | `st_blocks × 512`（与 `du` 一致） | `st_blocks` 通常为 0，退化为文件逻辑大小（与资源管理器「大小」一致） |

全局安装后可以用短命令：

```bash
npm i -g @bysking/disk-sweeper
disk-sweeper scan ~/Library/Caches
```

### 从源码

```bash
bun install
bun run build        # 打包到 dist/（前端 + 服务端）
bun run start        # http://127.0.0.1:4310
```

开发模式（不压缩，带 sourcemap）：

```bash
bun run dev
```

环境变量：`PORT` 改端口，`HOST` 改监听地址（默认 `127.0.0.1`，局域网访问用 `0.0.0.0`）。


## 功能

| 功能 | 说明 |
| --- | --- |
| 多线程扫描 | 主线程先按子目录把扫描目标拆成互不重叠的叶子任务（约 `CPU × 4` 个），再交给 `Worker` 池并行跑，大目录也能吃满多核 |
| 大小口径 | 用 `st_blocks × 512` 统计**磁盘实际占用**，与 `du` 结果一致（不是文件逻辑大小）；Windows 上 `st_blocks` 为 0 时退化为文件逻辑大小 |
| 目录大小统计 | 树形表格显示每层递归大小、文件数，带相对根目录的占比条；可排序、可勾选 |
| 大文件排行 | 全局保留最大的 N 个文件（默认 500），按大小排序；分页可选 20/50/100/全部（全部为一次性渲染，适合全屏翻阅） |
| 全屏查看 | 结果卡片可全屏（`Esc` 或卡片右上角按钮退出），表格滚动区随视口高度自适应，目录树和大文件表都支持 |
| 删除后保持视图 | 删除条目后原地更新结果（不重扫、不重置展开、不跳页），滚动条位置会恢复到删除前的位置 |
| 实时进度 | SSE 每 250ms 推送一次：已完成任务数、扫描字节数、文件数、当前正在扫的路径 |
| 可取消 | `SharedArrayBuffer` 取消标志，worker 在同步 DFS 里也能立刻停下，已扫完的部分保留 |
| 目录/文件选择 | macOS 用原生 `osascript choose folder / choose file`；Windows 用 PowerShell + `System.Windows.Forms` 的 `FolderBrowserDialog` / `OpenFileDialog`（中文路径不乱码）；也可手输路径或点常用位置 |
| 删除 | macOS 进 `~/.Trash`；Windows 进本工具自管理的 `%LOCALAPPDATA%\DiskSweeper\Trash`（面板里可列出与还原）。条目名编码了原路径与时间戳；跨盘自动退化为「复制 + 删除」 |
| 还原 / 彻底删除 | 废纸篓面板里可还原到原位置，或彻底删除；原位置在别的分区时同样走「复制 + 删除」 |
| 文件管理器定位 | macOS `open -R`（Finder）；Windows `explorer /select,`（资源管理器，含空格/中文路径也能正确定位）；Linux `xdg-open` |
| 系统概览 | 卷容量、内存、内存占用最高的进程、APFS 本地快照数量（仅 macOS 显示） |

## 安全策略（系统级路径保护）

删除不是 `rm`，而是一律进废纸篓；同时**服务端强制拦截**系统级关键路径（前端无法绕过）。
规则集中在 `src/server/protect.ts`，纯函数、可单测。

### macOS

| 类别 | 受保护路径 |
| --- | --- |
| 系统目录（含子目录） | `/System`、`/usr/bin`、`/usr/sbin`、`/usr/lib`、`/usr/libexec`、`/usr/share`、`/bin`、`/sbin`、`/private/etc`、`/private/var/db`、`/private/var/vm`（swap）、`/Library/Extensions`、`/Library/Apple` |
| 顶层目录本身 | `/`、`/Library`、`/Applications`、`/Users`、`/private`、`/usr`、`/Volumes`、`/System/Volumes/Data` |
| 用户关键目录 | 家目录本身、`~/Library` 本身、`~/Library/Keychains`、`~/Library/Containers`、`~/Library/Mobile Documents`、`~/Library/CloudStorage`、`~/.ssh` |
| 回收站 | `~/.Trash` 与 `/.Trashes/<uid>` **目录本身**（内部条目可清空） |

### Windows

| 类别 | 受保护路径 |
| --- | --- |
| 系统目录（含子目录） | `C:\Windows`、`C:\Program Files`、`C:\Program Files (x86)`、`C:\ProgramData`、`C:\Recovery`、`C:\Boot`、`C:\EFI`、`C:\PerfLogs`、`C:\System Volume Information`（**任意盘符**生效，如 `D:\Windows`） |
| 系统级文件 | `pagefile.sys`、`swapfile.sys`、`hiberfil.sys`、`bootmgr`、`bootnxt`、`ntldr`、`boot.ini` |
| 卷根目录 | 任意盘根（`C:\`、`D:\`…） |
| 用户关键目录 | 家目录本身、`AppData`（Local/Roaming/LocalLow 根目录本身） |
| 回收站 | `$Recycle.Bin` 目录本身（内部条目可清空） |
| 本工具废纸篓 | `%LOCALAPPDATA%\DiskSweeper\Trash` 目录本身（内部条目可清空，避免「清理」把还原数据一起删掉） |

### 匹配规则

- **归一化**：绝对路径 + posix 分隔符 + 去尾斜杠 + 大小写不敏感；Windows 去掉盘符后比较，因此任意盘符同样生效。
  注意 Windows 路径**不能**用 `path.resolve`（在 macOS 上会把 `C:\Windows` 当成相对路径拼到 cwd 上）。
- **边界匹配**：规则 `/usr/lib` 命中 `/usr/lib` 与 `/usr/lib/x`，但**不**误伤 `/usr/libfoo`；`C:\Windows` 不误伤 `C:\Windows.old`。
- **数据卷别名**：`/System/Volumes/Data/Users/x/...` 会自动剥离成 `/Users/x/...`，避免把正常家目录文件误判为系统目录。
- **白名单豁免**：`/private/var/db/diagnostics`、`/private/var/db/uuidtext`、`/usr/local`（Homebrew）在受保护子树内但允许清理。

### 其它

- 跨卷时 `~/.Trash` 不可用（`EXDEV`）：macOS 回退到该卷的 `.Trashes/<uid>`，Windows / Linux 退化为「先复制进废纸篓，再删除原文件」。
- Windows 长路径：超过 240 字符的绝对路径在调用 `fs` 时自动补 `\\?\` 前缀，绕过 `MAX_PATH`（260）限制。
- 前端会在目录树里给受保护路径打「受保护」标记，但**真正的拦截在服务端**。
- 保护规则有 81 条断言的单测，`prepublishOnly` 会先跑测试再构建，防止规则回归后发版：

```bash
bun run test:protect          # 或 bun run test
```

## 免责声明

页面最下方有完整免责声明（中英标题 + 三段落），要点：

- 工具仅做占用分析与文件整理，**不保证清理建议的正确性/完整性/安全性**
- 所有删除均由用户主动选择与确认，数据丢失、系统损坏等后果**由使用者自行承担**
- 删除先进回收站，但「彻底删除」与清空回收站后**无法恢复**，重要操作前请备份
- MIT License 分发，**不附带任何明示或暗示的担保**；不接受条款请立即停止使用

免责声明同时把当前平台的受保护路径清单渲染在页面上（来自 `GET /api/protection`），
并附可折叠的「补充说明与豁免项」。

## 架构

```
src/
  shared/
    types.ts       前后端共享类型 + worker 协议
    scan-core.ts   扫描内核：同步 DFS，按 st_blocks 累加，深度到顶后退化成纯计数
  server/
    index.ts       node:http：/api/* + /api/events(SSE) + 静态资源
    events.ts      SSE 事件中心（替代 WebSocket，零依赖）
    runtime.ts     跨运行时兼容层（子进程等）
    scanner.ts     任务拆分、worker 池调度、结果汇总成树
    scan-worker.ts Worker 线程入口，结果压平成数组回传
    system.ts      卷/内存/进程/快照/废纸篓信息（macOS: df/sysctl/vm_stat/ps；Windows: PowerShell + CIM）
    fsops.ts       原生选择器、删除进废纸篓、还原、彻底删除、文件管理器定位（macOS / Windows 双实现）
    cli-scan.ts    命令行版扫描
  client/
    App.tsx        主界面与状态编排
    components/    系统概览 / 实时进度 / 目录树表 / 大文件表 / 废纸篓面板
    lib/           格式化、API/SSE 客户端、表格滚动位置记忆(useTableScrollMemory)
scripts/
  build.ts         构建发布物到 dist/（前端 public/ + 服务端 + worker）
  e2e.ts           SSE 端到端冒烟测试
  dev.ts           开发模式
disk-report.sh     纯 shell 版磁盘分析报告（无依赖，sudo 可读系统目录）
```

### 为什么任务要拆分

一个根目录直接丢给一个 worker，等于退化成单线程。所以扫描前先做一次很便宜的分片规划（只用 `readdir` 判断子目录数量，不 stat 文件）：

1. 广度优先找出「子目录 ≥ 2 且未超出树深度」的目录，拆到约 `CPU × 4` 个叶子；
2. 叶子任务分给 worker 池并行扫；
3. 被拆开的中间层目录自己不被扫描，其**直系文件**由主线程补算，汇总时 `size = 自身直系文件 + 所有子树之和`，与全量递归等价。

实测 `/Users/xxx/Library/Caches`：936k 文件 / 29.3 GB，与 `du` 完全一致。

### Worker 协议

- 主 → worker：`{type:'init', buffer}`（SharedArrayBuffer 取消标志）、`{type:'task', ...}`、`{type:'cancel'}`
- worker → 主：`{type:'progress'|'result', ...}`；结果树压平成 `{p,n,s,f,d}` 数组（父索引 + 名称 + 大小 + 文件数 + 目录数），避免几百万个嵌套对象跨线程传输

## 常见用法

```bash
# 系统数据大头排查
bun run scan /Library
bun run scan /private/var          # 建议 sudo，否则读不到
bun run scan ~/Library

# 只看某个缓存
bun run scan ~/Library/Caches
```

UI 里的「常用位置」标签一键加入（按平台自动切换）：

- **macOS**：`~/Library`、`~/Library/Caches`、`~/.cache`、`~/.npm`、`~/Downloads`、`/Applications`、`/private/var`、`/Library`
- **Windows**：`%LOCALAPPDATA%`、`%LOCALAPPDATA%\Temp`、`%LOCALAPPDATA%\npm-cache`、`%LOCALAPPDATA%\pip`、`~/.cache`、`~/Downloads`、`C:\Program Files`、`C:\Windows\Temp`

```powershell
# Windows 下的等价用法（PowerShell / CMD 均可）
npx @bysking/disk-sweeper scan "C:\Users\me\AppData\Local"
npx @bysking/disk-sweeper scan "D:\" --depth 3
```

## 注意

- 大小是**磁盘分配大小**（`st_blocks × 512`），稀疏文件、APFS 克隆、压缩文件的数字与逻辑大小不同，与 `du` 一致但与 Finder「大小」可能不一致。
- 不跟随符号链接（避免环和重复统计）；`限同卷` 打开时跳过其它设备的子目录。
- 权限不足的目录会被跳过并计入「读取失败」：macOS 扫 `/private/var`、`/Library` 时建议用 `sudo bun run start`；Windows 扫 `C:\Windows` 等目录请以管理员身份启动。
- Windows 上 `st_blocks` 通常为 0，此时大小口径退化为文件逻辑大小（`st.size`），与资源管理器「大小」一致。
- APFS 本地快照会计入「系统数据」，回收：`sudo tmutil thinlocalsnapshots / 20 4`。

## 全屏与滚动保持的实现

**全屏**：结果卡片的 `Card` 在 `maximized` 时切到 `position: fixed; inset: 0`，表格滚动区高度由 `tableBodyHeight(maximized, extra)` 计算：

- 普通模式 `max(220px, 100vh - 520px)`（扣掉上方系统概览 + 扫描控制 + 进度卡）
- 全屏模式 `max(220px, 100vh - 150px)`（只扣卡片标题栏）
- 有选中工具栏 / 有分页器时再额外扣 40~50px

`Esc` 与卡片右上角按钮都能退出；`Tab` 到「大文件」页时该卡片内也有一个全屏按钮。

**滚动保持**：`lib/useTableScroll.ts` 里的 `useTableScrollMemory(wrapRef, dataKey, layoutKey)`：

1. 在 `.ant-table-body` 上监听 `scroll`，把最新 `scrollTop` 存进 ref；
2. `dataKey`（行数）或 `layoutKey`（全屏开关 / 每页条数）变化后，在 layout 阶段、下一帧、120ms 后各回填一次 —— 因为删除后数据变短时浏览器会把 `scrollTop` 夹到新的最大值，antd 重排也可能清零。

配合两个「不要重置」的细节：

- 目录树的展开状态只依赖 `scanId`（每次新扫描 +1），**不**依赖 `rows`，所以删掉一个条目不会把树折叠起来；
- 大文件表用受控 `current` 页码，删行后页码停在原位而不是跳回第 1 页。

删除后不重扫：`dropPaths()` 在客户端把已成功移走的路径从结果树里剔除，并逐层扣减父节点的 `size/files/dirs`，总计同步减少，所以删完立刻能看到体积变化。

## 为什么 npx 和 bunx 都能跑

关键决策是**只依赖 node 标准库**，避开两个运行时各自的专有 API：

| 原实现（Bun 专用） | 现实现（两边通用） | 说明 |
| --- | --- | --- |
| `Bun.serve` | `node:http` | Bun 实现了 `node:http`，Node 原生支持 |
| Bun `Worker` | `node:worker_threads` | SharedArrayBuffer 取消标志两边都支持 |
| WebSocket `/ws` | **SSE** `GET /api/events` | Node 无内置 WS 服务端，SSE 是 HTTP 原生能力，还自带断线重连 |
| `Bun.spawnSync` | `node:child_process` | 见 `server/runtime.ts` |
| `Bun.build`（发布物） | 仅构建时使用 | 运行时不需要 Bun |

因此 `dist/` 的 `dependencies` 是 `{}` —— `npm install @bysking/disk-sweeper` 只下载这一个包。

### 两个打包坑（已修）

1. **worker 路径**：`Bun.build` 多入口时会把共享模块内联进入口，导致 `import.meta.url`
   指向入口所在目录而非 `server/`。`scanner.ts` 的 `workerEntry()` 按「模块目录 → 入口目录 →
   包布局」逐个探测，`.js`/`.ts` 都支持，所以源码跑和打包跑都对。
2. **前端 dist 定位**：`src/server/index.ts` 的 `resolveDist()` 覆盖三种形态
   （`dist/server/`、`src/server/`、内联后的 `dist/`）。

### 验证矩阵

以下组合都实测跑通（扫描 `~/.cache/modelscope`，结果 3130761216 字节 / 105 文件 / 0 错误）：

| 场景 | 命令 | 运行时 |
| --- | --- | --- |
| npm 安装 → npx | `npx @bysking/disk-sweeper` | Node v24 |
| npm 安装 → bunx | `bunx @bysking/disk-sweeper` | Bun |
| 本地 tgz 安装 | `npm i ./bysking-disk-sweeper-1.0.0.tgz` | Node v24 |
| 源码模式 | `bun run start` | Bun + `.ts` worker |

压力测试：`~/Library/Caches` → **30.93 GB / 94 万文件 / 188 并行任务 / 20.2s / 0 错误**
