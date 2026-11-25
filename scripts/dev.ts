// 开发模式：先做一次不压缩构建，再启动服务端（改前端后可重启本命令刷新）
//
// 之所以不用 vite：Bun 自带 bundler，前端只有几个组件，跑一次 Bun.build 只要几百毫秒，
// 少一层工具链与依赖，调试时还能直接看到源码映射。

import path from 'node:path'

const root = path.resolve(import.meta.dir, '..')

const build = Bun.spawnSync(['bun', 'run', path.join(root, 'scripts/build.ts'), '--dev'], {
	stdout: 'inherit',
	stderr: 'inherit',
	cwd: root,
})
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1)

process.env.NODE_ENV = 'development'
await import(path.join(root, 'src/server/index.ts'))
