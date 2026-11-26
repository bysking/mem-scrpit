// 扫描调度器：拆分任务 → 多 worker 并行 → 汇总成树
//
// 关键点：
// 1. 单个根目录直接丢给一个 worker 会退化成单线程。这里先用 readdir 做一次
//    很便宜的"分片规划"，把树拆成互不重叠的叶子任务，再交给 worker 池并行跑。
// 2. 拆出来的中间层目录本身不被任何任务扫描，它们的"直系文件"由主线程补算，
//    汇总时 size = 自身直系文件 + 所有子树之和，跟全量递归等价。
// 3. 全局取消用 SharedArrayBuffer 标志位，worker 在同步 DFS 里也能立刻停下。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { allocatedBytes, sanitizeSize } from '../shared/fs-size'
import type {
	ProgressPayload,
	ScanOptions,
	ScanResult,
	TopFileItem,
	TreeNodeData,
	WorkerOutMsg,
	WorkerNode,
	WorkerTaskMsg,
} from '../shared/types'

/**
 * 解析 worker 脚本路径。
 *
 * 坑：Bun.build 可能把本模块内联进入口（如 cli.js），此时 `import.meta.url`
 * 指向的是入口所在目录（dist/），而不是 dist/server/。所以不能只用
 * `new URL('./scan-worker.js', import.meta.url)`，要多探几个候选目录。
 *
 * 支持两种运行方式：
 *  1. 直接跑源码（bun start / node --experimental-strip-types）→ scan-worker.ts
 *  2. 打包后 → scan-worker.js（与入口同目录或 server/ 子目录）
 */
const workerEntry = (): URL => {
	const here = import.meta.url
	const names = ['scan-worker.js', 'scan-worker.ts', 'scan-worker.mjs', 'scan-worker.cjs']
	// 相对当前模块 → 相对入口 → 常见包布局
	const bases = [here, new URL('./server/', here), new URL('./dist/server/', here), new URL('../dist/server/', here)]
	for (const base of bases) {
		for (const n of names) {
			const candidate = new URL(n, base)
			if (fs.existsSync(candidate)) return candidate
		}
	}
	return new URL('./scan-worker.js', here)
}

/** 分配大小（与 du 口径一致：st_blocks * 512，脏值自动回退 st.size，见 shared/fs-size.ts） */
const allocSize = (st: fs.Stats): number => allocatedBytes(st)

/** 规划出的树：leaf 交给 worker，split 只做汇总 */
type PlanNode = {
	kind: 'leaf' | 'split'
	path: string
	name: string
	depth: number
	/** 只算该目录的直系文件（split 节点需要） */
	ownSize: number
	ownFiles: number
	children: PlanNode[]
}

const isDirectory = (p: string): boolean => {
	try {
		return fs.statSync(p).isDirectory()
	} catch {
		return false
	}
}

const listSubdirs = (dir: string, sameDev: number | null): string[] => {
	let entries: fs.Dirent[]
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true })
	} catch {
		return []
	}
	const out: string[] = []
	for (const ent of entries) {
		if (!ent.isDirectory()) continue // isDirectory() 对符号链接返回 false，天然不跟随
		const full = path.join(dir, ent.name)
		if (sameDev !== null) {
			try {
				if (fs.lstatSync(full).dev !== sameDev) continue
			} catch {
				continue
			}
		}
		out.push(full)
	}
	return out
}

const countOwnFiles = (dir: string): { size: number; files: number } => {
	let size = 0
	let files = 0
	let entries: fs.Dirent[]
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true })
	} catch {
		return { size: 0, files: 0 }
	}
	for (const ent of entries) {
		if (!ent.isFile()) continue
		try {
			size += allocSize(fs.statSync(path.join(dir, ent.name)))
			files++
		} catch {
			// 读不到就跳过，与 worker 行为一致
		}
	}
	return { size, files }
}

/**
 * 广度优先规划：只有当拆开能带来并行收益（子目录 ≥ 2）且不会超出树深度时才拆。
 * targetTasks 越大，叶子任务越多、并行越充分。
 */
function buildPlan(root: string, maxDepth: number, sameDevice: boolean, targetTasks: number): PlanNode {
	const name0 = path.basename(root) || root
	const leaf = (p: string, n: string, d: number): PlanNode => ({
		kind: 'leaf',
		path: p,
		name: n,
		depth: d,
		ownSize: 0,
		ownFiles: 0,
		children: [],
	})

	if (!isDirectory(root)) return leaf(root, name0, 1)

	let sameDev: number | null = null
	if (sameDevice) {
		try {
			sameDev = fs.statSync(root).dev
		} catch {
			sameDev = null
		}
	}

	// 一次 BFS 收集"要拆的目录"（恰好是树里 depth < maxDepth 且子目录 ≥ 2 的节点）
	const splitSet = new Set<string>()
	const queue: Array<{ p: string; depth: number }> = [{ p: root, depth: 1 }]
	let planned = 1
	while (queue.length > 0 && planned < targetTasks) {
		const cur = queue.shift()!
		if (cur.depth >= maxDepth) continue
		const subs = listSubdirs(cur.p, sameDev)
		if (subs.length < 2) continue
		splitSet.add(cur.p)
		planned += subs.length - 1
		for (const s of subs) queue.push({ p: s, depth: cur.depth + 1 })
	}

	// 再按 splitSet 递归构树
	const build = (p: string, name: string, depth: number): PlanNode => {
		if (!splitSet.has(p)) return leaf(p, name, depth)
		const own = countOwnFiles(p)
		const subs = listSubdirs(p, sameDev)
		return {
			kind: 'split',
			path: p,
			name,
			depth,
			ownSize: own.size,
			ownFiles: own.files,
			children: subs.map((s) => build(s, path.basename(s), depth + 1)),
		}
	}
	return build(root, name0, 1)
}

const collectLeaves = (n: PlanNode, out: PlanNode[] = []): PlanNode[] => {
	if (n.kind === 'leaf') out.push(n)
	else for (const c of n.children) collectLeaves(c, out)
	return out
}

/** worker 返回的扁平节点表 → 嵌套树 */
function denormalize(nodes: WorkerNode[], rootPath: string): TreeNodeData {
	if (nodes.length === 0) {
		return { path: rootPath, name: path.basename(rootPath) || rootPath, size: 0, files: 0, dirs: 0, children: [] }
	}
	const built: TreeNodeData[] = nodes.map((n) => ({
		path: '',
		name: n.n,
		size: n.s,
		files: n.f,
		dirs: n.d,
		children: [],
	}))
	const kids: number[][] = nodes.map(() => [])
	for (let i = 1; i < nodes.length; i++) kids[nodes[i].p]?.push(i)

	const pathOf: string[] = new Array(nodes.length)
	pathOf[0] = rootPath
	// nodes 是 DFS 顺序，父索引一定小于子索引，顺序填即可
	for (let i = 0; i < nodes.length; i++) {
		for (const k of kids[i]) pathOf[k] = path.join(pathOf[i], nodes[k].n)
	}
	for (let i = 0; i < nodes.length; i++) {
		built[i].path = pathOf[i]
		built[i].children = kids[i].map((k) => built[k])
	}
	return built[0]
}

export type ProgressHandler = (p: ProgressPayload) => void
export type DoneHandler = (r: ScanResult) => void

export type ScanHandle = {
	jobId: string
	cancel: () => void
}

type Job = {
	taskId: string
	plan: PlanNode
	/** 相对该叶子的剩余树深度 */
	maxDepth: number
}

export function startScan(opts: ScanOptions, jobId: string, onProgress: ProgressHandler, onDone: DoneHandler): ScanHandle {
	const startedAt = Date.now()
	const workers = Math.max(1, Math.min(16, opts.workers ?? os.cpus().length))
	const maxDepth = Math.max(1, opts.maxDepth)
	const maxChildren = Math.max(1, opts.maxChildren)
	const topFiles = Math.max(10, opts.topFiles)
	const sameDevice = opts.sameDevice
	const roots = opts.roots.map((r) => r.trim()).filter(Boolean)

	// ---------- 1. 规划 + 拆任务 ----------
	const plans: PlanNode[] = []
	const jobs: Job[] = []
	for (const root of roots) {
		const plan = buildPlan(root, maxDepth, sameDevice, Math.max(4, workers * 4))
		plans.push(plan)
		for (const leafNode of collectLeaves(plan)) {
			jobs.push({
				taskId: `t${jobs.length}`,
				plan: leafNode,
				maxDepth: Math.max(1, maxDepth - leafNode.depth + 1),
			})
		}
	}

	// ---------- 2. 状态 ----------
	const cancelBuf = new SharedArrayBuffer(4)
	const cancelFlag = new Int32Array(cancelBuf)

	type Slot = {
		worker: Worker
		busy: boolean
		task: Job | null
		stats: { dirs: number; files: number; bytes: number; errors: number; path: string }
	}
	const slots: Slot[] = []

	const results = new Map<string, TreeNodeData>()
	const topPool: TopFileItem[] = []
	const errorSamples: string[] = []
	let errorTotal = 0
	let doneTasks = 0
	let aborted = false
	let finished = false
	let nextJob = 0

	// 已完成任务的累计量（slot.stats 只反映"当前正在跑的那个任务"，
	// 任务结束、换上新任务后会被重置，所以这里单独记一笔已收口的数据）
	const doneStats = { dirs: 0, files: 0, bytes: 0, errors: 0 }

	const writeErr = (s: string) => {
		if (errorSamples.length < 8 && !errorSamples.includes(s)) errorSamples.push(s)
	}

	const emitProgress = () => {
		if (finished) return
		let dirs = doneStats.dirs
		let files = doneStats.files
		let bytes = doneStats.bytes
		let errors = doneStats.errors
		const currentPaths: string[] = []
		for (const s of slots) {
			if (!s.busy) continue
			dirs += s.stats.dirs
			files += s.stats.files
			bytes += s.stats.bytes
			errors += s.stats.errors
			if (s.stats.path) currentPaths.push(s.stats.path)
		}
		onProgress({
			dirs,
			files,
			bytes,
			errors,
			elapsedMs: Date.now() - startedAt,
			currentPaths: currentPaths.slice(0, 6),
			workers,
			doneTasks,
			totalTasks: jobs.length,
		})
	}

	const progressTimer = setInterval(emitProgress, 250)

	const cleanup = () => {
		clearInterval(progressTimer)
		for (const s of slots) {
			try {
				s.worker.terminate()
			} catch {
				// ignore
			}
		}
	}

	const assemble = (p: PlanNode): TreeNodeData => {
		if (p.kind === 'leaf') {
			return results.get(p.path) ?? { path: p.path, name: p.name, size: 0, files: 0, dirs: 0, children: [] }
		}
		const kids = p.children.map(assemble)
		kids.sort((a, b) => b.size - a.size)
		// 汇总兜底：脏值折算回 0，绝不让单个坏数字污染整棵树
		const size = sanitizeSize(p.ownSize + kids.reduce((s, k) => s + k.size, 0))
		const files = p.ownFiles + kids.reduce((s, k) => s + k.files, 0)
		const dirs = 1 + kids.reduce((s, k) => s + k.dirs, 0)
		return { path: p.path, name: p.name, size, files, dirs, children: kids.slice(0, maxChildren) }
	}

	const finish = () => {
		if (finished) return
		finished = true
		cleanup()

		const treeRoots = plans.map(assemble)
		const totalSize = treeRoots.reduce((s, r) => s + r.size, 0)
		const totalFiles = treeRoots.reduce((s, r) => s + r.files, 0)
		const totalDirs = treeRoots.reduce((s, r) => s + r.dirs, 0)

		topPool.sort((a, b) => b.size - a.size)
		onDone({
			jobId,
			startedAt,
			elapsedMs: Date.now() - startedAt,
				totalSize,
			totalFiles,
			totalDirs,
			errors: errorTotal,
			errorSamples,
			roots: treeRoots,
			topFiles: topPool.slice(0, topFiles),
			taskCount: jobs.length,
			aborted,
		})
	}

	const assign = (slot: Slot): boolean => {
		if (aborted || nextJob >= jobs.length) return false
		const job = jobs[nextJob++]
		slot.busy = true
		slot.task = job
		slot.stats = { dirs: 0, files: 0, bytes: 0, errors: 0, path: job.plan.path }
		const msg: WorkerTaskMsg = {
			type: 'task',
			taskId: job.taskId,
			root: job.plan.path,
			maxDepth: job.maxDepth,
			maxChildren,
			topFiles,
			sameDevice,
		}
		slot.worker.postMessage(msg)
		return true
	}

	// ---------- 3. 启动 worker ----------
	const entry = workerEntry()
	for (let i = 0; i < workers; i++) {
		const worker = new Worker(entry, { stdout: false, stderr: false })
		const slot: Slot = {
			worker,
			busy: false,
			task: null,
			stats: { dirs: 0, files: 0, bytes: 0, errors: 0, path: '' },
		}
		slots.push(slot)
		worker.postMessage({ type: 'init', buffer: cancelBuf })

		worker.on('message', (msg: WorkerOutMsg) => {
			if (msg.type === 'progress') {
				slot.stats.dirs = msg.dirs
				slot.stats.files = msg.files
				slot.stats.bytes = msg.bytes
				slot.stats.errors = msg.errors
				slot.stats.path = msg.path
				return
			}
			if (msg.type !== 'result') return

			// 把这条任务的结果计入"已完成累计"，再清空 slot 实时统计
			doneStats.dirs += msg.dirs
			doneStats.files += msg.files
			doneStats.bytes += msg.size
			doneStats.errors += msg.errors

			slot.stats.dirs = 0
			slot.stats.files = 0
			slot.stats.bytes = 0
			slot.stats.errors = 0
			slot.stats.path = ''
			slot.busy = false
			slot.task = null

			if (msg.nodes.length > 0) results.set(msg.root, denormalize(msg.nodes, msg.root))
			else results.set(msg.root, { path: msg.root, name: path.basename(msg.root) || msg.root, size: 0, files: 0, dirs: 0, children: [] })

			if (msg.topFiles.length) topPool.push(...msg.topFiles)
			if (topPool.length > topFiles * 8) {
				topPool.sort((a, b) => b.size - a.size)
				topPool.length = topFiles * 4
			}
			errorTotal += msg.errors
			for (const s of msg.errorSamples) writeErr(s)
			doneTasks++
			if (msg.aborted) aborted = true

			assign(slot)
			emitProgress()

			if (aborted || doneTasks >= jobs.length) finish()
		})

		worker.on('error', (err: Error) => {
			errorTotal++
			writeErr(`worker error: ${err.message}`)
			const failed = slot.task
			slot.busy = false
			slot.task = null
			if (failed) {
				// 让该任务以空结果落地，保证汇总不会缺节点
				const p = failed.plan
				results.set(p.path, { path: p.path, name: p.name, size: 0, files: 0, dirs: 0, children: [] })
				doneTasks++
			}
			assign(slot)
			if (aborted || doneTasks >= jobs.length || !slots.some((s) => s.busy)) finish()
		})

		worker.on('exit', (code) => {
			// 异常退出（且任务还没落地）时同样按失败处理，避免主线程永远等不到结果
			if (!finished && slot.busy && code !== 0) {
				errorTotal++
				writeErr(`worker exited with code ${code}`)
				const failed = slot.task
				slot.busy = false
				slot.task = null
				if (failed) {
					results.set(failed.plan.path, { path: failed.plan.path, name: failed.plan.name, size: 0, files: 0, dirs: 0, children: [] })
					doneTasks++
				}
				if (aborted || doneTasks >= jobs.length || !slots.some((s) => s.busy)) finish()
			}
		})

		assign(slot)
	}

	emitProgress()
	if (jobs.length === 0) finish()

	return {
		jobId,
		cancel: () => {
			if (finished) return
			aborted = true
			Atomics.store(cancelFlag, 0, 1)
			for (const s of slots) {
				try {
					s.worker.postMessage({ type: 'cancel' })
				} catch {
					// ignore
				}
			}
		},
	}
}
