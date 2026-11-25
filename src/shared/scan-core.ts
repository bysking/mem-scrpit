// 扫描内核：纯同步递归 DFS，供 worker 线程调用
//
// 设计要点：
// 1. 大小按磁盘实际分配块（st.blocks * 512）统计，与 du 输出一致；块信息缺失时退回 st.size。
// 2. 递归始终走完整棵子树（总量必须准确），但只有 depth <= maxDepth 的节点才建对象，
//    深层仅累加数字，避免几百万 node 撑爆内存。
// 3. 每个目录的子项按大小取前 maxChildren，其余裁剪掉（不影响父节点已累加的总量）。
// 4. 不跟随符号链接（避免环与重复统计）；sameDevice 时跳过其它设备。
// 5. 取消通过 SharedArrayBuffer 标志位，同步扫描期间也能立刻中断。

import fs from 'node:fs'
import path from 'node:path'
import type { TopFileItem } from '../shared/types'

export type ScannedNode = {
	name: string
	path: string
	size: number
	files: number
	dirs: number
	children: ScannedNode[]
}

export type ScanProgress = {
	dirs: number
	files: number
	bytes: number
	errors: number
	path: string
}

export type ScanTaskResult = {
	root: ScannedNode | null
	size: number
	files: number
	dirs: number
	errors: number
	aborted: boolean
	elapsedMs: number
	topFiles: TopFileItem[]
	errorSamples: string[]
}

export type ScanTaskOptions = {
	maxDepth: number
	maxChildren: number
	topFiles: number
	sameDevice: boolean
	cancel?: Int32Array | null
	onProgress?: (p: ScanProgress) => void
	progressIntervalMs?: number
}

type Ctx = {
	maxDepth: number
	maxChildren: number
	sameDev: number | null
	cancel: Int32Array | null
	onProgress?: (p: ScanProgress) => void
	progressIntervalMs: number
	lastEmit: number
	dirs: number
	files: number
	bytes: number
	errors: number
	aborted: boolean
	errorSamples: string[]
	top: TopFileItem[]
	topLimit: number
}

const allocatedBytes = (st: fs.BigIntStats | fs.Stats): number => {
	const blocks = Number(st.blocks ?? 0)
	const alloc = blocks > 0 ? blocks * 512 : 0
	return alloc > 0 ? alloc : Number(st.size ?? 0)
}

const pushError = (ctx: Ctx, msg: string) => {
	ctx.errors++
	if (ctx.errorSamples.length < 5) ctx.errorSamples.push(msg)
}

const emitProgress = (ctx: Ctx, p: string, force = false) => {
	if (!ctx.onProgress) return
	const now = Date.now()
	if (!force && now - ctx.lastEmit < ctx.progressIntervalMs) return
	ctx.lastEmit = now
	ctx.onProgress({ dirs: ctx.dirs, files: ctx.files, bytes: ctx.bytes, errors: ctx.errors, path: p })
}

const offerTop = (ctx: Ctx, p: string, size: number) => {
	const top = ctx.top
	if (top.length >= ctx.topLimit && size <= top[top.length - 1].size) return
	// 插入排序（限长数组，成本可忽略）
	let i = top.length
	while (i > 0 && top[i - 1].size < size) i--
	top.splice(i, 0, { path: p, size })
	if (top.length > ctx.topLimit) top.length = ctx.topLimit
}

const cancelled = (ctx: Ctx): boolean => {
	if (ctx.aborted) return true
	if (ctx.cancel && Atomics.load(ctx.cancel, 0) === 1) {
		ctx.aborted = true
	}
	return ctx.aborted
}

/** 计数模式：不建节点，只累加 */
const countTree = (dirPath: string, ctx: Ctx): { size: number; files: number; dirs: number } => {
	let size = 0
	let files = 0
	let dirs = 0
	if (cancelled(ctx)) return { size: 0, files: 0, dirs: 0 }

	let entries: fs.Dirent[]
	try {
		entries = fs.readdirSync(dirPath, { withFileTypes: true })
	} catch (e) {
		pushError(ctx, `${dirPath}: ${(e as Error).message}`)
		return { size: 0, files: 0, dirs: 0 }
	}
	dirs++
	ctx.dirs++
	emitProgress(ctx, dirPath)

	for (const ent of entries) {
		if (cancelled(ctx)) break
		const full = path.join(dirPath, ent.name)
		if (ent.isDirectory()) {
			const r = countTree(full, ctx)
			size += r.size
			files += r.files
			dirs += r.dirs
		} else if (ent.isFile()) {
			try {
				const st = fs.statSync(full)
				const b = allocatedBytes(st)
				size += b
				ctx.bytes += b
				ctx.files++
				files++
				offerTop(ctx, full, b)
			} catch (e) {
				pushError(ctx, `${full}: ${(e as Error).message}`)
			}
		}
		// 符号链接、socket、fifo 等一律跳过
	}
	return { size, files, dirs }
}

/** 记录模式：建节点，深度到顶后退化为计数模式 */
const walkTree = (dirPath: string, name: string, depth: number, ctx: Ctx): ScannedNode => {
	const node: ScannedNode = { name, path: dirPath, size: 0, files: 0, dirs: 1, children: [] }
	if (cancelled(ctx)) return node

	let entries: fs.Dirent[]
	try {
		entries = fs.readdirSync(dirPath, { withFileTypes: true })
	} catch (e) {
		pushError(ctx, `${dirPath}: ${(e as Error).message}`)
		return node
	}
	ctx.dirs++
	emitProgress(ctx, dirPath)

	const recordChildren = depth + 1 <= ctx.maxDepth

	for (const ent of entries) {
		if (cancelled(ctx)) break
		const full = path.join(dirPath, ent.name)

		if (ent.isDirectory()) {
			if (ctx.sameDev !== null) {
				try {
					const st = fs.lstatSync(full)
					if (st.dev !== ctx.sameDev) continue
				} catch {
					continue
				}
			}
			if (recordChildren) {
				const child = walkTree(full, ent.name, depth + 1, ctx)
				node.size += child.size
				node.files += child.files
				node.dirs += child.dirs
				node.children.push(child)
			} else {
				const r = countTree(full, ctx)
				node.size += r.size
				node.files += r.files
				node.dirs += r.dirs
			}
		} else if (ent.isFile()) {
			try {
				const st = fs.statSync(full)
				const b = allocatedBytes(st)
				node.size += b
				node.files++
				ctx.bytes += b
				ctx.files++
				offerTop(ctx, full, b)
			} catch (e) {
				pushError(ctx, `${full}: ${(e as Error).message}`)
			}
		}
	}

	// 子项按大小裁剪
	if (node.children.length > ctx.maxChildren) {
		node.children.sort((a, b) => b.size - a.size)
		node.children.length = ctx.maxChildren
	} else {
		node.children.sort((a, b) => b.size - a.size)
	}
	return node
}

export function runScanTask(root: string, opts: ScanTaskOptions): ScanTaskResult {
	const t0 = Date.now()
	const ctx: Ctx = {
		maxDepth: Math.max(1, opts.maxDepth),
		maxChildren: Math.max(1, opts.maxChildren),
		sameDev: null,
		cancel: opts.cancel ?? null,
		onProgress: opts.onProgress,
		progressIntervalMs: opts.progressIntervalMs ?? 150,
		lastEmit: 0,
		dirs: 0,
		files: 0,
		bytes: 0,
		errors: 0,
		aborted: false,
		errorSamples: [],
		top: [],
		topLimit: Math.max(10, opts.topFiles),
	}

	const base = path.basename(root) || root
	let rootNode: ScannedNode | null = null

	let st: fs.Stats | undefined
	try {
		st = fs.statSync(root, { throwIfNoEntry: false })
	} catch (e) {
		pushError(ctx, `${root}: ${(e as Error).message}`)
	}
	if (!st) {
		pushError(ctx, `${root}: 不存在或无法访问`)
	} else if (st.isDirectory()) {
		if (opts.sameDevice) ctx.sameDev = st.dev
		rootNode = walkTree(root, base, 1, ctx)
	} else if (st.isFile()) {
		const b = allocatedBytes(st)
		ctx.bytes = b
		ctx.files = 1
		offerTop(ctx, root, b)
		rootNode = { name: base, path: root, size: b, files: 1, dirs: 0, children: [] }
	} else {
		pushError(ctx, `${root}: 不是普通文件或目录`)
	}

	emitProgress(ctx, root, true)

	return {
		root: rootNode,
		size: rootNode?.size ?? 0,
		files: rootNode?.files ?? 0,
		dirs: rootNode?.dirs ?? 0,
		errors: ctx.errors,
		aborted: ctx.aborted,
		elapsedMs: Date.now() - t0,
		topFiles: ctx.top,
		errorSamples: ctx.errorSamples,
	}
}
