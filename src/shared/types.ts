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
  /** 这次操作实际释放/搬运的字节数（彻底删除时用于对账） */
  freed?: number
}

export type TrashEntry = {
  id: string
  originalPath: string
  trashPath: string
  size: number
  /**
   * size 是否已经算出来。
   * 废纸篓条目的大小时后台异步统计（大目录递归很慢），
   * 首次列目录时可能为 false，前端显示「计算中」而不是骗人的 0 B。
   */
  sizeKnown: boolean
  isDir: boolean
  trashedAt: number
}

/** 废纸篓批量操作的类型 */
export type TrashOpKind = 'trash' | 'restore' | 'purge'

/**
 * 批量操作的实时进度（server → client，走 SSE）。
 * 删除大目录是长尾操作，必须能看见「在动」，否则用户会以为没反应。
 */
export type TrashProgressPayload = {
  jobId: string
  op: TrashOpKind
  phase: 'start' | 'progress' | 'done'
  /** 本批要处理的条目总数 */
  total: number
  /** 已处理完的条目数 */
  done: number
  /** 已完成条目里成功/失败的数量 */
  ok: number
  failed: number
  /** 已处理字节（逐文件累加，用于字节级进度条） */
  bytesDone: number
  /** 本批已知的总字节数；0 表示未知（前端退化为条目级百分比） */
  bytesTotal: number
  /** 当前正在处理的条目路径 */
  current?: string
  elapsedMs: number
  /** 本批所有条目中最多的失败原因（便于前端直接展示） */
  lastError?: string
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
