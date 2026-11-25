// worker 线程：独立线程里跑一次完整扫描任务，边扫边把进度和结果回传主线程
import { runScanTask } from '../shared/scan-core'
import type { ScannedNode } from '../shared/scan-core'
import type { WorkerNode, WorkerOutMsg, WorkerTaskMsg } from '../shared/types'

type Self = typeof globalThis & { postMessage: (m: unknown) => void }
const ctx = self as unknown as Self

let cancelFlag: Int32Array | null = null
let cancelBuf: SharedArrayBuffer | null = null
let busy = false
let taskId = ''

// 把树压平成数组（父节点用索引引用），跨线程传输体积小得多
function flatten(root: ScannedNode): WorkerNode[] {
	const out: WorkerNode[] = []
	const stack: Array<{ node: ScannedNode; parent: number }> = [{ node: root, parent: -1 }]
	while (stack.length) {
		const { node, parent } = stack.pop()!
		const idx = out.length
		out.push({ p: parent, n: node.name, s: node.size, f: node.files, d: node.dirs })
		// 逆序压栈，保证输出顺序和原树一致（顺序不影响，但便于调试）
		for (let i = node.children.length - 1; i >= 0; i--) {
			stack.push({ node: node.children[i], parent: idx })
		}
	}
	return out
}

const post = (m: WorkerOutMsg) => ctx.postMessage(m)

ctx.onmessage = (e: MessageEvent) => {
	const msg = e.data as WorkerTaskMsg | { type: 'cancel' } | { type: 'init'; buffer: SharedArrayBuffer }

	if (msg.type === 'init') {
		cancelBuf = msg.buffer
		cancelFlag = new Int32Array(msg.buffer)
		return
	}

	if (msg.type === 'cancel') {
		if (cancelFlag) Atomics.store(cancelFlag, 0, 1)
		return
	}

	if (msg.type !== 'task' || busy) return

	busy = true
	taskId = msg.taskId
	if (cancelFlag) Atomics.store(cancelFlag, 0, 0)

	let lastEmit = 0
	const result = runScanTask(msg.root, {
		maxDepth: msg.maxDepth,
		maxChildren: msg.maxChildren,
		topFiles: msg.topFiles,
		sameDevice: msg.sameDevice,
		cancel: cancelFlag,
		progressIntervalMs: 200,
		onProgress: (p) => {
			const now = Date.now()
			if (now - lastEmit < 200) return
			lastEmit = now
			post({
				type: 'progress',
				taskId: msg.taskId,
				dirs: p.dirs,
				bytes: p.bytes,
				files: p.files,
				errors: p.errors,
				path: p.path,
			})
		},
	})

	post({
		type: 'result',
		taskId,
		root: msg.root,
		size: result.size,
		files: result.files,
		dirs: result.dirs,
		errors: result.errors,
		aborted: result.aborted,
		elapsedMs: result.elapsedMs,
		nodes: result.root ? flatten(result.root) : [],
		topFiles: result.topFiles,
		errorSamples: result.errorSamples,
	})

	busy = false
}
