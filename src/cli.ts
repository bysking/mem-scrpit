// CLI 入口：npx @bysking/disk-sweeper / bunx @bysking/disk-sweeper
//
// 支持：
//   disk-sweeper                启动服务并打开浏览器
//   disk-sweeper --port 4311    指定端口
//   disk-sweeper --no-open      不自动开浏览器
//   disk-sweeper --host 0.0.0.0 允许局域网访问
//   disk-sweeper scan <path>    命令行扫描（不需要 UI）

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startServer } from './server/index'

const PKG = '@bysking/disk-sweeper'
const BIN = 'disk-sweeper'

/** 版本号从最近的 package.json 读，避免发版后帮助信息里的版本与实际不符 */
const readVersion = (): string => {
	const here = path.dirname(fileURLToPath(import.meta.url))
	for (const rel of ['../package.json', '../../package.json', './package.json']) {
		try {
			const p = JSON.parse(fs.readFileSync(path.join(here, rel), 'utf8')) as { version?: string }
			if (p.version) return p.version
		} catch {
			// 继续找下一个
		}
	}
	return '0.0.0'
}
const VERSION = readVersion()

const HELP = `
Disk Sweeper ${VERSION} — 本地磁盘扫描 / 清理工具

用法:
  ${BIN} [options]            启动本地服务（默认 http://127.0.0.1:4310）
  ${BIN} scan [路径...]       命令行扫描，直接打印目录树与大文件
  ${BIN} --help               显示帮助

选项:
  -p, --port <n>     监听端口（默认 4310，环境变量 PORT）
  -H, --host <addr>  监听地址（默认 127.0.0.1；局域网访问用 0.0.0.0）
      --no-open      不自动打开浏览器
  -q, --quiet        只输出访问地址
  -v, --version      显示版本

无需安装，直接运行:
  npx ${PKG}
  npx ${PKG} -p 8080 --no-open
  npx ${PKG} scan ~/Library/Caches
  bunx ${PKG} scan /Library --depth 5

Windows 提示:
  路径用反斜杠写法，例如:  ${BIN} scan C:\\Users\\me\\AppData\\Local
  原生目录/文件选择器由 PowerShell + System.Windows.Forms 提供；
  删除进本工具自管理的废纸篓 %LOCALAPPDATA%\\DiskSweeper\\Trash（可还原）。

全局安装后可直接用短命令:
  npm i -g ${PKG}
  ${BIN} scan ~/Library/Caches
`

const argv = process.argv.slice(2)

if (argv.includes('-h') || argv.includes('--help')) {
	console.log(HELP.trim())
	process.exit(0)
}
if (argv.includes('-v') || argv.includes('--version')) {
	console.log(VERSION)
	process.exit(0)
}

// 子命令：scan
if (argv[0] === 'scan') {
	// 交给现有的 CLI 扫描实现，参数原样透传
	await import('./server/cli-scan')
} else {
	const getFlag = (names: string[]): string | undefined => {
		for (let i = 0; i < argv.length; i++) {
			if (names.includes(argv[i])) return argv[i + 1]
			if (names.some((n) => argv[i].startsWith(`${n}=`))) return argv[i].split('=').slice(1).join('=')
		}
		return undefined
	}

	const port = Number(getFlag(['--port', '-p']) ?? process.env.PORT ?? 4310)
	if (!Number.isInteger(port) || port <= 0 || port > 65535) {
		console.error(`端口不合法: ${port}`)
		process.exit(1)
	}
	const host = getFlag(['--host', '-H']) ?? process.env.HOST ?? '127.0.0.1'
	const noOpen = argv.includes('--no-open')
	const quiet = argv.includes('--quiet') || argv.includes('-q')

	const server = startServer({ port, host, quiet })

	// 端口被占用时给出可操作提示，而不是抛一堆堆栈
	server.on('error', (err: NodeJS.ErrnoException) => {
		if (err.code === 'EADDRINUSE') {
			const finder =
				process.platform === 'win32'
					? `netstat -ano | findstr :${port}`
					: `lsof -ti:${port}`
			console.error(`\n  端口 ${port} 已被占用。\n`)
			console.error(`  换一个端口：  npx ${PKG} --port ${port + 1}`)
			console.error(`  或查看占用者：${finder}\n`)
		} else if (err.code === 'EACCES') {
			console.error(`\n  权限不足，无法监听 ${host}:${port}。试试 > 1024 的端口。\n`)
		} else {
			console.error(err.message)
		}
		process.exit(1)
	})

	if (!noOpen) {
		// 等 listen 完成后再开浏览器，避免打开过早导致连接失败
		server.once('listening', () => {
			const shown = host === '0.0.0.0' || host === '::' ? 'localhost' : host
			const url = `http://${shown}:${port}`
			// macOS 用 open，Linux 用 xdg-open，Windows 用 start
			const cmd =
				process.platform === 'darwin'
					? ['open', url]
					: process.platform === 'win32'
						? ['cmd', '/c', 'start', '', url]
						: ['xdg-open', url]
			if (!quiet) console.log(`  已尝试打开浏览器（失败可手动访问上面的地址）`)
			void import('./server/runtime').then(({ spawnDetached }) => spawnDetached(cmd))
		})
	}

	// 优雅退出：关掉监听，让进程干净结束
	const shutdown = () => {
		if (!quiet) console.log('\n  正在停止…')
		server.close(() => process.exit(0))
		// 兜底：2 秒内没关完就强制退出（SSE 长连接会占住 close）
		setTimeout(() => process.exit(0), 2000).unref()
	}
	process.on('SIGINT', shutdown)
	process.on('SIGTERM', shutdown)
}
