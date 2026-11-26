// CLI 扫描：bun run scan <路径> [深度]
// 用来在不启动 UI 的情况下验证扫描内核与多线程拆分是否正常。
import os from 'node:os'
import path from 'node:path'
import { startScan } from './scanner'
import type { TreeNodeData } from '../shared/types'

const human = (b: number): string => {
	const u = ['B', 'KB', 'MB', 'GB', 'TB']
	let i = 0
	let v = b
	while (v >= 1024 && i < u.length - 1) {
		v /= 1024
		i++
	}
	return `${v.toFixed(2)} ${u[i]}`
}

const printTree = (n: TreeNodeData, prefix = '', depth = 0, maxDepth = 3, maxLines = 12) => {
	if (depth > maxDepth) return
	const kids = n.children ?? []
	const shown = kids.slice(0, maxLines)
	for (let i = 0; i < shown.length; i++) {
		const k = shown[i]
		const last = i === shown.length - 1 && kids.length <= maxLines
		console.log(`${prefix}${last ? '└─' : '├─'} ${human(k.size).padStart(10)}  ${k.name}`)
		printTree(k, prefix + (last ? '   ' : '│  '), depth + 1, maxDepth, maxLines)
	}
	if (kids.length > maxLines) console.log(`${prefix}   … 另有 ${kids.length - maxLines} 个较小项`)
}

// 参数：路径... [--depth N] [--files N]
// 通过 `disk-sweeper scan <path>` 调用时 argv[0] 是子命令名，要跳过，否则会被当成扫描路径
const argv = process.argv.slice(2)
if (argv[0] === 'scan') argv.shift()
let maxDepth = 8
let topFiles = 20
const roots: string[] = []
for (let i = 0; i < argv.length; i++) {
	const a = argv[i]
	if (a === '--depth' || a === '-d') maxDepth = Math.max(1, Number(argv[++i]) || 8)
	else if (a === '--files' || a === '-f') topFiles = Math.max(1, Number(argv[++i]) || 20)
	else if (!a.startsWith('--')) roots.push(a)
}
if (roots.length === 0) roots.push(process.env.HOME ?? os.homedir() ?? '.')

const t0 = Date.now()
console.log(`扫描 ${roots.length} 个根，树深度 ${maxDepth}，CPU ${os.cpus().length}\n`)

startScan(
	{ roots: roots.map((r) => path.resolve(r)), maxDepth, maxChildren: 200, topFiles, sameDevice: true },
	'cli',
	(p) => {
		const pct = p.totalTasks ? Math.round((p.doneTasks / p.totalTasks) * 100) : 0
		process.stdout.write(
			`\r[${pct}%] dirs=${p.dirs} files=${p.files} ${human(p.bytes)} ${(p.elapsedMs / 1000).toFixed(1)}s  `,
		)
	},
	(r) => {
		process.stdout.write('\n\n')
		console.log(`总计: ${human(r.totalSize)}  文件 ${r.totalFiles}  目录 ${r.totalDirs}  耗时 ${r.elapsedMs}ms  任务 ${r.taskCount}  错误 ${r.errors}`)
		if (r.errorSamples.length) {
			console.log('错误样例:')
			for (const s of r.errorSamples) console.log('  ', s)
		}
		for (const root of r.roots) {
			console.log(`\n根: ${root.path}  ${human(root.size)}`)
			printTree(root, '', 0, 3, 15)
		}
		console.log('\n最大的文件:')
		for (const f of r.topFiles.slice(0, 15)) {
			console.log(`  ${human(f.size).padStart(10)}  ${f.path}`)
		}
		const real = Date.now() - t0
		console.log(`\n墙钟耗时 ${real}ms`)
		process.exit(0)
	},
)
