// 生产构建：把前端打包成 dist/，服务端直接 serve 静态文件
// 用法: bun run build        （压缩）
//       bun run scripts/build.ts --dev   （不压缩，带 sourcemap）
import fs from 'node:fs'
import path from 'node:path'

const dev = process.argv.includes('--dev')
const root = path.resolve(import.meta.dir, '..')
const outdir = path.join(root, 'dist')

fs.rmSync(outdir, { recursive: true, force: true })

const result = await Bun.build({
	entrypoints: [path.join(root, 'src/client/main.tsx')],
	outdir,
	target: 'browser',
	minify: !dev,
	splitting: true,
	sourcemap: dev ? 'inline' : 'none',
	naming: dev
		? { entry: '[name].[ext]', chunk: '[name].[ext]', asset: '[name].[ext]' }
		: { entry: '[name].[hash].[ext]', chunk: '[name].[hash].[ext]', asset: '[name].[hash].[ext]' },
	define: { 'process.env.NODE_ENV': dev ? '"development"' : '"production"' },
})

if (!result.success) {
	console.error('构建失败:')
	for (const log of result.logs) console.error(' ', log.message ?? log)
	process.exit(1)
}

const outputs = result.outputs.filter((o) => /\.(js|css)$/.test(o.path))
const entry = outputs.find((o) => o.path.includes('main') && o.path.endsWith('.js')) ?? outputs.find((o) => o.path.endsWith('.js'))
const css = outputs.find((o) => o.path.endsWith('.css'))
const entryName = entry ? path.basename(entry.path) : 'main.js'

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
  <script type="module" src="/${entryName}"></script>
</body>
</html>`

fs.writeFileSync(path.join(outdir, 'index.html'), html, 'utf8')

const bytes = outputs.reduce((s, o) => s + o.size, 0)
console.log(`构建完成 → dist/  (${outputs.length} 个文件, ${(bytes / 1024).toFixed(0)} KB)`)
for (const o of outputs.sort((a, b) => b.size - a.size).slice(0, 8)) {
	console.log(`  ${(o.size / 1024).toFixed(0).padStart(6)} KB  ${path.basename(o.path)}`)
}
