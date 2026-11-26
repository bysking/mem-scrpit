# Disk Sweeper

基于 **Bun** 的本地磁盘扫描 / 清理工具：多线程扫描、目录大小统计、原生目录选择器、删除进废纸篓可还原。
UI 用 React 19 + antd 6（暗色主题），服务端用 `Bun.serve`（HTTP API + WebSocket 流式推送）。

> 起因：macOS「系统数据」占了 300+ GB，需要先看清楚到底是什么再动手。
> 顺带保留了 `disk-report.sh` —— 一条命令出报告的纯 shell 版，适合不动前端时快速定位。

## 快速开始

```bash
bun install
bun run build        # 打包前端到 dist/
bun run start        # http://localhost:4310
```

开发模式（不压缩，带 sourcemap，改完前端重跑即可）：

```bash
bun run dev
```

命令行扫描（不需要 UI，打印目录树 + 最大文件）：

```bash
bun run scan ~/Library/Caches
bun run scan /Applications /private/var --depth 8
```

环境变量：`PORT=4310` 可改端口。

## 功能

| 功能 | 说明 |
| --- | --- |
| 多线程扫描 | 主线程先按子目录把扫描目标拆成互不重叠的叶子任务（约 `CPU × 4` 个），再交给 `Worker` 池并行跑，大目录也能吃满多核 |
| 大小口径 | 用 `st_blocks × 512` 统计**磁盘实际占用**，与 `du` 结果一致（不是文件逻辑大小） |
| 目录大小统计 | 树形表格显示每层递归大小、文件数，带相对根目录的占比条；可排序、可勾选 |
| 大文件排行 | 全局保留最大的 N 个文件（默认 500），按大小排序；分页可选 20/50/100/全部（全部为一次性渲染，适合全屏翻阅） |
| 全屏查看 | 结果卡片可全屏（`Esc` 或卡片右上角按钮退出），表格滚动区随视口高度自适应，目录树和大文件表都支持 |
| 删除后保持视图 | 删除条目后原地更新结果（不重扫、不重置展开、不跳页），滚动条位置会恢复到删除前的位置 |
| 实时进度 | WebSocket 每 250ms 推送一次：已完成任务数、扫描字节数、文件数、当前正在扫的路径 |
| 可取消 | `SharedArrayBuffer` 取消标志，worker 在同步 DFS 里也能立刻停下，已扫完的部分保留 |
| 目录/文件选择 | 调用 macOS 原生 `osascript choose folder / choose file`；也可手输路径或点常用位置 |
| 删除 | 一律先进 `~/.Trash`（可还原），条目名编码了原路径与时间戳 |
| 还原 / 彻底删除 | 废纸篓面板里可还原到原位置，或彻底删除 |
| Finder 显示 | 选中条目后在 Finder 中定位 |
| 系统概览 | 卷容量、内存（App 内存/压缩/交换区）、内存占用最高的进程、APFS 本地快照数量 |

## 安全策略

删除不是 `rm`，而是一律进废纸篓；同时服务端有一道 `guard()`，这些路径直接拒绝：

- `/`、`/System`、`/usr`、`/bin`、`/sbin`、`/etc`、`/private/var/db`、`/private/var/vm` 等系统目录
- `/Library`、`/Users`、`/Applications` 这些顶层目录本身
- 家目录本身，以及 `~/.ssh`、`~/Library/Keychains`、`~/Library/Containers`、`~/Library/CloudStorage`、`~/.Trash`
- 跨卷时 `~/.Trash` 不可用（`EXDEV`），自动回退到该卷的 `.Trashes/<uid>`

## 架构

```
src/
  shared/
    types.ts       前后端共享类型 + worker 协议
    scan-core.ts   扫描内核：同步 DFS，按 st_blocks 累加，深度到顶后退化成纯计数
  server/
    index.ts       Bun.serve：/api/* + /ws + 静态资源
    scanner.ts     任务拆分、worker 池调度、结果汇总成树
    scan-worker.ts Worker 线程入口，结果压平成数组回传
    system.ts      卷/内存/进程/快照/废纸篓信息
    fsops.ts       原生选择器、删除进废纸篓、还原、彻底删除、Finder
    cli-scan.ts    命令行版扫描
  client/
    App.tsx        主界面与状态编排
    components/    系统概览 / 实时进度 / 目录树表 / 大文件表 / 废纸篓面板
    lib/           格式化、API/WS 客户端、表格滚动位置记忆(useTableScrollMemory)
scripts/
  build.ts         Bun.build 打包（CSS 与 JS 分离命名）
  e2e.ts           WS 端到端冒烟测试
  dev.ts           开发模式
disk-report.sh     纯 shell 版磁盘分析报告（无依赖，sudo 可读系统目录）
```

### 为什么任务要拆分

一个根目录直接丢给一个 worker，等于退化成单线程。所以扫描前先做一次很便宜的分片规划（只用 `readdir` 判断子目录数量，不 stat 文件）：

1. 广度优先找出「子目录 ≥ 2 且未超出树深度」的目录，拆到约 `CPU × 4` 个叶子；
2. 叶子任务分给 worker 池并行扫；
3. 被拆开的中间层目录自己不被扫描，其**直系文件**由主线程补算，汇总时 `size = 自身直系文件 + 所有子树之和`，与全量递归等价。

实测 `/Users/chenpengxu/Library/Caches`：936k 文件 / 29.3 GB，与 `du` 完全一致。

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

UI 里的「常用位置」标签一键加入：`~/Library`、`~/Library/Caches`、`~/.cache`、`~/.npm`、`~/Downloads`、`/Applications`、`/private/var`、`/Library`。

## 注意

- 大小是**磁盘分配大小**（`st_blocks × 512`），稀疏文件、APFS 克隆、压缩文件的数字与逻辑大小不同，与 `du` 一致但与 Finder「大小」可能不一致。
- 不跟随符号链接（避免环和重复统计）；`限同卷` 打开时跳过其它设备的子目录。
- 权限不足的目录会被跳过并计入「读取失败」，扫 `/private/var`、`/Library` 时建议直接用 `sudo bun run start`。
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
