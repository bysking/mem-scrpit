// HTTP 服务：node:http 实现，Node / Bun 都能跑（Bun 实现了 node:http）
//
// 职责：
//  * API：系统信息 / 目录选择器 / 启动扫描 / 取消 / 删除(进废纸篓) / 还原 / Finder
//  * 扫描进度与结果通过 SSE 推送（见 events.ts），避免轮询
//  * 静态资源：dist/ 打包产物（前端），支持 hash 缓存与 gzip/br 压缩

import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import type { ScanOptions, ScanResult } from '../shared/types'
import { EventHub } from './events'
import { startScan, type ScanHandle } from './scanner'
import { collectSysInfo, listTrash, trashDirFor } from './system'
import { moveToTrash, pickDirectory, pickFiles, purgeTrashEntry, restoreFromTrash, revealInFinder } from './fsops'
import { checkProtected, describeProtection } from './protect'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/**
 * 找前端产物目录。三种运行形态都要覆盖：
 *  1. 发布包：<pkg>/dist/server/index.js  → <pkg>/dist/public
 *  2. 源码运行：<repo>/src/server/index.ts → <repo>/dist/public（或 <repo>/dist）
 *  3. 打包后单文件：<repo>/dist/cli.js（index 被内联）→ <repo>/dist/public
 */
const resolveDist = (): string => {
	const up = (n: number) => path.join(HERE, ...Array(n).fill('..'))
	const candidates = [
		path.join(up(1), 'public'),      // dist/server → dist/public
		path.join(up(2), 'dist', 'public'), // src/server → dist/public
		path.join(up(2), 'dist'),        // src/server → dist（老布局）
		path.join(up(1), 'dist', 'public'), // dist → dist/public（内联进 cli.js 时）
		path.join(HERE, 'public'),
		path.join(HERE, 'client'),
	]
	for (const c of candidates) {
		if (fs.existsSync(path.join(c, 'index.html'))) return c
	}
	return candidates[0]
}

const DIST = resolveDist()

const MIME: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
	'.ico': 'image/x-icon',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2',
	'.ttf': 'font/ttf',
	'.map': 'application/json; charset=utf-8',
}

const hub = new EventHub()
const jobs = new Map<string, ScanHandle>()
let jobSeq = 0

const sendJson = (res: http.ServerResponse, data: unknown, status = 200) => {
	const body = JSON.stringify(data)
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Content-Length': String(Buffer.byteLength(body)),
		'Cache-Control': 'no-store',
	})
	res.end(body)
}

const readBody = (req: http.IncomingMessage): Promise<Record<string, unknown>> =>
	new Promise((resolve, reject) => {
		let size = 0
		const chunks: Buffer[] = []
		req.on('data', (c: Buffer) => {
			size += c.length
			if (size > 100 * 1024) {
				req.destroy()
				reject(new Error('请求体过大'))
				return
			}
			chunks.push(c)
		})
		req.on('end', () => {
			const raw = Buffer.concat(chunks).toString('utf8')
			if (!raw) return resolve({})
			try {
				resolve(JSON.parse(raw) as Record<string, unknown>)
			} catch {
				reject(new Error('请求体不是合法 JSON'))
			}
		})
		req.on('error', reject)
	})

const sanitizeOptions = (raw: Record<string, unknown>): ScanOptions => {
	const roots = Array.isArray(raw.roots) ? raw.roots.map(String).filter(Boolean) : []
	if (roots.length === 0) throw new Error('至少需要一个扫描路径')
	const num = (v: unknown, d: number): number => {
		const n = Number(v)
		return Number.isFinite(n) && n > 0 ? n : d
	}
	return {
		roots,
		maxDepth: Math.min(64, num(raw.maxDepth, 8)),
		maxChildren: Math.min(512, num(raw.maxChildren, 200)),
		topFiles: Math.min(20000, num(raw.topFiles, 500)),
		sameDevice: raw.sameDevice !== false,
		workers: raw.workers ? Math.min(16, num(raw.workers, os.cpus().length)) : undefined,
	}
}

const serveFile = (req: http.IncomingMessage, res: http.ServerResponse, file: string, immutable: boolean) => {
	const type = MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream'
	const body = fs.readFileSync(file)

	const compressible = /^(text|application\/(json|javascript)|image\/svg)/.test(type)
	const accept = String(req.headers['accept-encoding'] ?? '')
	let out: Buffer = body
	let encoding: string | null = null
	if (compressible && body.length > 1024) {
		if (accept.includes('br')) {
			out = zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } })
			encoding = 'br'
		} else if (accept.includes('gzip')) {
			out = zlib.gzipSync(body, { level: 9 })
			encoding = 'gzip'
		}
	}

	const headers: Record<string, string> = {
		'Content-Type': type,
		'Content-Length': String(out.length),
		'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
		Vary: 'Accept-Encoding',
	}
	if (encoding) headers['Content-Encoding'] = encoding

	res.writeHead(200, headers)
	if (req.method === 'HEAD') res.end()
	else res.end(out)
}

/** 静态文件：优先精确匹配，其次 index.html 兜底（前端单页） */
const serveStatic = (req: http.IncomingMessage, res: http.ServerResponse, urlPath: string) => {
	let rel = urlPath
	try {
		rel = decodeURIComponent(urlPath)
	} catch {
		// 保留原样
	}
	const file = path.join(DIST, rel.replace(/^\/+/, '') || 'index.html')

	// 防目录穿越（Windows 路径大小写不敏感，比较前统一小写）
	const norm = (s: string): string => (process.platform === 'win32' ? s.toLowerCase() : s)
	if (!norm(path.resolve(file)).startsWith(norm(path.resolve(DIST)))) {
		res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
		res.end('forbidden')
		return
	}

	let ok = false
	try {
		ok = fs.statSync(file).isFile()
	} catch {
		ok = false
	}

	if (ok) {
		const immutable = /[.-][a-z0-9]{5,}\.(js|css|woff2?|png|svg)$/i.test(file)
		return serveFile(req, res, file, immutable)
	}

	const indexFile = path.join(DIST, 'index.html')
	if (fs.existsSync(indexFile)) return serveFile(req, res, indexFile, false)
	res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' })
	res.end('<!doctype html><meta charset="utf-8"><title>Disk Sweeper</title><h2>前端资源缺失</h2><p>请运行 bun run build 后重试。</p>')
}

export { DIST }

// ---------- 路由 ----------

type Handler = (ctx: {
	req: http.IncomingMessage
	res: http.ServerResponse
	body: () => Promise<Record<string, unknown>>
}) => void | Promise<void>

const routes = new Map<string, Handler>()
const route = (method: string, pathname: string, handler: Handler) => routes.set(`${method} ${pathname}`, handler)

const server = http.createServer((req, res) => {
	const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
	const pathname = url.pathname

	// ---- SSE 事件流 ----
	if (pathname === '/api/events' && (req.method === 'GET' || req.method === 'HEAD')) {
		hub.attach(res)
		return
	}

	// ---- API ----
	if (pathname.startsWith('/api/')) {
		const handler = routes.get(`${req.method} ${pathname}`)
		if (!handler) {
			const exists = [...routes.keys()].some((k) => k.endsWith(` ${pathname}`))
			return sendJson(res, { error: exists ? `方法不允许: ${req.method}` : `未知接口: ${pathname}` }, exists ? 405 : 404)
		}
		Promise.resolve(handler({ req, res, body: () => readBody(req) })).catch((e: Error) => {
			if (!res.headersSent) sendJson(res, { error: e.message }, 500)
			else res.end()
		})
		return
	}

	// ---- 静态资源 ----
	if (req.method === 'GET' || req.method === 'HEAD') {
		try {
			serveStatic(req, res, pathname)
		} catch (e) {
			if (!res.headersSent) sendJson(res, { error: (e as Error).message }, 500)
			else res.end()
		}
		return
	}

	res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
	res.end('not found')
})

route('GET', '/api/health', ({ res }) =>
	sendJson(res, {
		ok: true,
		runtime: typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined' ? 'bun' : 'node',
		node: process.version,
		platform: process.platform,
		dist: DIST,
		trashDir: trashDirFor(os.homedir()),
		clients: hub.size,
	}),
)

route('GET', '/api/sysinfo', ({ res }) => sendJson(res, collectSysInfo()))

route('GET', '/api/trash', ({ res }) => sendJson(res, { items: listTrash(collectSysInfo().trashDir) }))

route('POST', '/api/pick/directory', async ({ res, body }) => {
	const b = await body()
	sendJson(res, pickDirectory(typeof b.prompt === 'string' ? b.prompt : '选择要分析的目录'))
})

route('POST', '/api/pick/files', async ({ res, body }) => {
	const b = await body()
	sendJson(res, pickFiles(typeof b.prompt === 'string' ? b.prompt : '选择要分析的文件'))
})

route('POST', '/api/scan', async ({ res, body }) => {
	const opts = sanitizeOptions(await body())
	for (const r of opts.roots) {
		if (!fs.existsSync(r)) {
			sendJson(res, { error: `路径不存在: ${r}` }, 400)
			return
		}
	}
	const jobId = `job-${++jobSeq}`
	const handle = startScan(
		opts,
		jobId,
		(p) => hub.broadcast('progress', { jobId, payload: p }),
		(r: ScanResult) => {
			jobs.delete(jobId)
			hub.broadcast('done', { jobId, payload: r })
		},
	)
	jobs.set(jobId, handle)
	sendJson(res, { jobId })
})

route('POST', '/api/cancel', async ({ res, body }) => {
	const b = await body()
	const h = typeof b.jobId === 'string' ? jobs.get(b.jobId) : undefined
	if (!h) {
		sendJson(res, { ok: false, message: '任务不存在或已结束' }, 404)
		return
	}
	h.cancel()
	sendJson(res, { ok: true })
})

route('POST', '/api/ops/guard', async ({ res, body }) => {
	const b = await body()
	const paths = Array.isArray(b.paths) ? (b.paths as string[]).map(String) : []
	// 规则判断（不碰磁盘）：前端可对选中项即时预检，命中类别用于分类展示
	sendJson(res, {
		results: paths.map((p) => {
			const r = checkProtected(p)
			return { path: r.path, input: p, reason: r.reason, category: r.category ?? null }
		}),
	})
})

route('GET', '/api/protection', ({ res }) =>
	sendJson(res, {
		platform: process.platform,
		rules: describeProtection(),
	}),
)

const trashRoute = (fn: (p: string) => import('../shared/types').FileOpResult) => async ({ res, body }: {
	res: http.ServerResponse
	body: () => Promise<Record<string, unknown>>
}) => {
	const b = await body()
	const paths = Array.isArray(b.paths) ? (b.paths as string[]).map(String) : []
	const results = paths.map(fn)
	hub.broadcast('trashChanged', { count: results.filter((r) => r.ok).length })
	sendJson(res, { results })
}

route('POST', '/api/ops/trash', trashRoute(moveToTrash))
route('POST', '/api/ops/restore', trashRoute(restoreFromTrash))
route('POST', '/api/ops/purge', trashRoute(purgeTrashEntry))

route('POST', '/api/ops/reveal', async ({ res, body }) => {
	const b = await body()
	sendJson(res, revealInFinder(String(b.path ?? '')))
})

// ---------- 启动 ----------

export type StartOptions = { port?: number; host?: string; quiet?: boolean }

export const startServer = (opts: StartOptions = {}) => {
	const port = opts.port ?? Number(process.env.PORT ?? 4310)
	const host = opts.host ?? process.env.HOST ?? '127.0.0.1'

	server.listen(port, host, () => {
		const shown = host === '0.0.0.0' || host === '::' ? 'localhost' : host
		if (!opts.quiet) {
			const rt = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined' ? 'Bun' : 'Node'
			console.log(`\n  Disk Sweeper  →  http://${shown}:${port}\n`)
			console.log(`  前端资源  ${DIST}`)
			console.log(`  家目录    ${os.homedir()}`)
			console.log(`  废纸篓    ${trashDirFor(os.homedir())}`)
			console.log(`  运行时    ${rt} ${process.version}`)
			if (process.platform === 'darwin') {
				console.log('\n  提示：首次使用原生目录选择器时系统会弹权限请求，请允许「终端」控制 Finder。')
			} else if (process.platform === 'win32') {
				console.log('\n  提示：Windows 原生目录选择器由 PowerShell + System.Windows.Forms 提供，')
				console.log('        若被安全软件拦截，可直接在输入框里粘贴路径。')
			}
			console.log('  按 Ctrl+C 停止服务。\n')
		}
	})

	return server
}

export const broadcast = (type: string, data: unknown) => hub.broadcast(type, data)
export { server }

