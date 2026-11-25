// 端到端测试：起 WS → 触发扫描 → 收进度/结果 → 校验
// 用法: bun run scripts/e2e.ts [目标路径]
const target = process.argv[2] ?? `${process.env.HOME}/.cache/uv`
const base = 'http://localhost:4310'

const res = await fetch(`${base}/api/scan`, {
	method: 'POST',
	headers: { 'Content-Type': 'application/json' },
	body: JSON.stringify({ roots: [target], maxDepth: 8, maxChildren: 200, topFiles: 100, sameDevice: true, workers: 8 }),
})
const { jobId, error } = (await res.json()) as { jobId?: string; error?: string }
if (!res.ok || !jobId) {
	console.error('启动失败:', error)
	process.exit(1)
}
console.log('jobId =', jobId, ' 目标 =', target)

let progressCount = 0
const start = Date.now()
let done = false

const ws = new WebSocket('ws://localhost:4310/ws')
ws.onopen = () => console.log('WS 已连接，开始监听进度…')
ws.onmessage = (e) => {
	const msg = JSON.parse(String(e.data))
	if (msg.type === 'progress' && msg.jobId === jobId) {
		progressCount++
		const p = msg.payload
		process.stdout.write(`\r[进度 ${progressCount}] ${p.doneTasks}/${p.totalTasks} 任务  dirs=${p.dirs} files=${p.files}  ${(p.bytes / 1024 ** 3).toFixed(2)}GB  ${(p.elapsedMs / 1000).toFixed(1)}s   `)
	}
	if (msg.type === 'done' && msg.jobId === jobId) {
		done = true
		const r = msg.payload
		process.stdout.write('\n')
		console.log('\n✔ 扫描完成')
		console.log(`  总大小   ${(r.totalSize / 1024 ** 3).toFixed(3)} GB (${r.totalSize} bytes)`)
		console.log(`  文件数   ${r.totalFiles}`)
		console.log(`  目录数   ${r.totalDirs}`)
		console.log(`  任务数   ${r.taskCount}   并行线程 8`)
		console.log(`  耗时     ${r.elapsedMs} ms   进度包 ${progressCount} 个`)
		console.log(`  错误     ${r.errors}`)
		console.log(`  根节点   ${r.roots.length} 个, children=${r.roots[0]?.children?.length}`)
		console.log(`  Top 文件 ${r.topFiles.length} 个`)
		if (r.topFiles[0]) console.log(`  最大文件 ${(r.topFiles[0].size / 1024 ** 2).toFixed(1)} MB  ${r.topFiles[0].path}`)
		ws.close()
		process.exit(0)
	}
}
ws.onerror = (e) => {
	console.error('WS 错误', e)
	process.exit(1)
}

setTimeout(() => {
	if (!done) {
		console.error('\n超时：进度包', progressCount)
		process.exit(1)
	}
}, 300_000)
export {}
