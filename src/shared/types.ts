// 前后端共享的类型定义

export type ScanOptions = {
  /** 要分析的一个或多个根路径 */
  roots: string[]
  /** 树的展示深度（超过该深度的目录只计入大小，不进入树） */
  maxDepth: number
  /** 每个目录最多保留多少个子项（按大小取前 N） */
  maxChildren: number
  /** 全局保留多少个最大的文件 */
  topFiles: number
  /** 是否跳过其它挂载点/设备（避免跨卷重复统计） */
  sameDevice: boolean
  /** 并行扫描线程数，默认 = CPU 核数 */
  workers?: number
}

export type TreeNodeData = {
  path: string
  name: string
  /** 递归总大小（字节） */
  size: number
  /** 递归文件数 */
  files: number
  /** 递归目录数 */
  dirs: number
  children?: TreeNodeData[]
}

export type TopFileItem = {
  path: string
  size: number
}

export type ScanResult = {
  jobId: string
  startedAt: number
  elapsedMs: number
  totalSize: number
  totalFiles: number
  totalDirs: number
  errors: number
  errorSamples: string[]
  roots: TreeNodeData[]
  topFiles: TopFileItem[]
  taskCount: number
  aborted: boolean
}

export type ProgressPayload = {
  dirs: number
  files: number
  bytes: number
  errors: number
  elapsedMs: number
  currentPaths: string[]
  workers: number
  doneTasks: number
  totalTasks: number
}

export type VolumeInfo = {
  mount: string
  total: number
  used: number
  free: number
}

export type ProcessInfo = {
  pid: number
  name: string
  rss: number
}

export type SysInfo = {
  home: string
  hostname: string
  platform: string
  cpuCount: number
  volumes: VolumeInfo[]
  memory: {
    total: number
    used: number
    free: number
    appMemory: number
    wired: number
    compressed: number
    swapUsed: number
  }
  topProcesses: ProcessInfo[]
  snapshots: string[]
  trashDir: string
  trashSize: number
  trashCount: number
}

export type FileOpResult = {
  path: string
  ok: boolean
  message?: string
  target?: string
}

export type TrashEntry = {
  id: string
  originalPath: string
  trashPath: string
  size: number
  isDir: boolean
  trashedAt: number
}

// ---- worker 协议 ----

export type WorkerTaskMsg = {
  type: 'task'
  taskId: string
  root: string
  maxDepth: number
  maxChildren: number
  topFiles: number
  sameDevice: boolean
}

export type WorkerCancelMsg = { type: 'cancel' }

/** p=父节点索引(-1 为根)，n=名称，s=大小，f=文件数，d=子目录数 */
export type WorkerNode = { p: number; n: string; s: number; f: number; d: number }

export type WorkerProgressMsg = {
  type: 'progress'
  taskId: string
  dirs: number
  files: number
  bytes: number
  errors: number
  path: string
}

export type WorkerResultMsg = {
  type: 'result'
  taskId: string
  root: string
  size: number
  files: number
  dirs: number
  errors: number
  aborted: boolean
  elapsedMs: number
  nodes: WorkerNode[]
  topFiles: TopFileItem[]
  errorSamples: string[]
}

export type WorkerOutMsg = WorkerProgressMsg | WorkerResultMsg
