// 构建脚本：产出可发布的 npm 包目录结构
//
// 产物：
//   dist/
//     cli.js            入口（npx / bunx 执行）
//     server/*.js       服务端 + worker
//     shared/*.js
//     public/           前端静态资源（index.html + hash 命名的 js/css）
//
// 勘察：Bun.build 的 bundle 会把第三方依赖（react/antd）打进前端包，
// 但服务端是纯 node API，不 bundle 更好（保留可读性、worker 路径稳定）。

import fs from 'node:fs'
import path from 'node:path'

const dev = process.argv.includes('--dev')
const root = path.resolve(import.meta.dir, '..')
const outdir = path.join(root, 'dist')
const publicDir = path.join(outdir, 'public')

fs.rmSync(outdir, { recursive: true, force: true })
fs.mkdirSync(publicDir, { recursive: true })

let failed = false

// ---------- 1. 前端 ----------
const frontResult = await Bun.build({
	entrypoints: [path.join(root, 'src/client/main.tsx')],
	outdir: publicDir,
	target: 'browser',
	minify: !dev,
	splitting: true,
	sourcemap: dev ? 'inline' : 'none',
	naming: dev
		? { entry: '[name].[ext]', chunk: '[name].[ext]', asset: '[name].[ext]' }
		: { entry: '[name].[hash].[ext]', chunk: '[name].[hash].[ext]', asset: '[name].[hash].[ext]' },
	define: { 'process.env.NODE_ENV': dev ? '"development"' : '"production"' },
})

if (!frontResult.success) {
	console.error('前端构建失败:')
	for (const log of frontResult.logs) console.error(' ', log.message ?? log)
	failed = true
}

const assets = frontResult.success ? frontResult.outputs.filter((o) => /\.(js|css)$/.test(o.path)) : []
const entryJs = assets.find((o) => o.path.includes('main') && o.path.endsWith('.js')) ?? assets.find((o) => o.path.endsWith('.js'))
const css = assets.find((o) => o.path.endsWith('.css'))

if (frontResult.success && entryJs) {
	const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Disk Sweeper · 磁盘扫描清理</title>
  ${css ? `<link rel="stylesheet" href="/${path.basename(css.path)}" />` : ''}
  <style>html,body,#root{height:100%;margin:0}body{background:#0f1115}</style>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="/${path.basename(entryJs.path)}"></script>
</body>
</html>`
	fs.writeFileSync(path.join(publicDir, 'index.html'), html, 'utf8')
}

// ---------- 2. 服务端 ----------
// 服务端不 bundle：node API + worker_threads 路径需要保持原样，
// TS 用 bun 的转译能力逐个输出成 .js
const serverEntries = [
	'src/cli.ts',
	'src/server/index.ts',
	'src/server/scanner.ts',
	'src/server/scan-worker.ts',
	'src/server/system.ts',
	'src/server/fsops.ts',
	'src/server/runtime.ts',
	'src/server/events.ts',
	'src/server/cli-scan.ts',
	'src/shared/scan-core.ts',
	'src/shared/fs-size.ts',
	'src/shared/types.ts',
]

const serverResult = await Bun.build({
	entrypoints: serverEntries.map((e) => path.join(root, e)),
	outdir,
	target: 'node',
	format: 'esm',
	// 服务端不做代码分割：worker 是通过文件路径启动的独立入口，
	// 共享 chunk 会让 worker 的相对 import 在打包/发布后变脆（而且难调试）。
	// 注意：Bun.build 多入口时会自动内联共享模块，这是预期行为。
	splitting: false,
	minify: false,
	sourcemap: 'none',
	root: path.join(root, 'src'),
	naming: '[dir]/[name].[ext]',
	external: ['node:*'],
})

if (!serverResult.success) {
	console.error('服务端构建失败:')
	for (const log of serverResult.logs) console.error(' ', log.message ?? log)
	failed = true
}

if (failed) process.exit(1)

// ---------- 3. CLI 可执行化 ----------
// npx / bunx 通过 bin 直接执行这个文件，需要 shebang + 可执行位
const cliFile = path.join(outdir, 'cli.js')
if (fs.existsSync(cliFile)) {
	const src = fs.readFileSync(cliFile, 'utf8')
	if (!src.startsWith('#!')) fs.writeFileSync(cliFile, `#!/usr/bin/env node\n${src}`, 'utf8')
	fs.chmodSync(cliFile, 0o755)
}

// ---------- 3. 报告 ----------
const walk = (dir: string): string[] =>
	fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
		d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)],
	)

const all = walk(outdir)
const totalBytes = all.reduce((s, f) => s + fs.statSync(f).size, 0)
console.log(`\n构建完成 → dist/  (${all.length} 个文件, ${(totalBytes / 1024 / 1024).toFixed(2)} MB)`)
for (const f of all.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size).slice(0, 8)) {
	const rel = f.slice(outdir.length + 1)
	console.log(`  ${(fs.statSync(f).size / 1024).toFixed(0).padStart(6)} KB  ${rel}`)
}
