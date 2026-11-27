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
import type { FileOpResult, TrashOpKind, TrashProgressPayload } from '../shared/types'
import { EventHub } from './events'
import { startScan, type ScanHandle } from './scanner'
import { collectSysInfo, getCachedTrashSize, listTrash, trashDirFor } from './system'
import {
	moveToTrashAsync,
	pickDirectory,
	pickFiles,
	purgeTrashEntryAsync,
	restoreFromTrashAsync,
	revealInFinder,
} from './fsops'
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
/** 废纸篓批量操作的序号（用于把 SSE 进度归到某一次操作） */
let trashJobSeq = 0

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

/**
 * 废纸篓列表。
 *
 * 之前这里调 `collectSysInfo()` 只为拿一个 trashDir —— 那里面会跑 ps / df / sysctl /
 * tmutil（macOS 上 tmutil listlocalsnapshots 常常要 1~3 秒），再对每个条目递归 duSize。
 * 结果就是「废纸篓 tab 上的汇总数字迟迟不更新」。
 * 现在：只取 trashDir，条目大小走缓存 + 后台补算，补完再推 `trashSize` 事件。
 */
route('GET', '/api/trash', ({ res }) => {
	const trashDir = trashDirFor(os.homedir())
	const items = listTrash(trashDir, 200, {
		warm: true,
		// 单条大小算完就推一次，前端按 id 增量更新（不重新拉整表）
		onSize: (entry) => hub.broadcast('trashEntrySize', { id: entry.id, size: entry.size, sizeKnown: true }),
	})
	sendJson(res, { items, trashDir })
})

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

/**
 * 废纸篓批量操作（删除 / 还原 / 彻底删除）。
 *
 * 关键设计：
 *  * 逐条串行处理，每条前后都通过 SSE 推 `trashProgress`，字节级累加。
 *    之前的实现是「整批做完才广播一次 trashChanged」，删大目录时前端完全无感。
 *  * 每条处理完立刻广播 `trashChanged` + 该条目结果，前端可以把列表对应项
 *    立即剪掉（不必等下一次 /api/trash 全量刷新）。
 *  * 进度推送做 200ms 节流，避免几万文件的删除把 SSE 打成洪水。
 */
const trashOpRunner = (op: TrashOpKind, fn: (p: string, onProgress?: (delta: number, current: string) => void) => Promise<FileOpResult>) =>
	async ({ res, body }: {
		res: http.ServerResponse
		body: () => Promise<Record<string, unknown>>
	}) => {
		const b = await body()
		const paths = Array.isArray(b.paths) ? (b.paths as string[]).map(String) : []
		if (paths.length === 0) {
			sendJson(res, { results: [] })
			return
		}

		const jobId = `trash-${++trashJobSeq}`
		const startedAt = Date.now()
		let done = 0
		let okCount = 0
		let failedCount = 0
		let bytesDone = 0
		let lastError: string | undefined
		let current = paths[0]
		let lastEmit = 0

		// 进度条分母：只查内存缓存，不 readdir、不 du。
		// 查不到（首次访问 / 刚移入还没补算完）就当 0，前端退化为条目级百分比。
		const bytesTotal = paths.reduce((s, p) => s + getCachedTrashSize(p), 0)

		const emit = (phase: TrashProgressPayload['phase'], force: boolean) => {
			if (!force && Date.now() - lastEmit < 200) return
			lastEmit = Date.now()
			const payload: TrashProgressPayload = {
				jobId,
				op,
				phase,
				total: paths.length,
				done,
				ok: okCount,
				failed: failedCount,
				bytesDone,
				bytesTotal,
				current,
				elapsedMs: Date.now() - startedAt,
				lastError,
			}
			hub.broadcast('trashProgress', { payload })
		}

		emit('start', true)

		const results: FileOpResult[] = []
		for (const p of paths) {
			current = p
			emit('progress', true)
			try {
				const r = await fn(p, (delta) => {
					if (delta > 0) bytesDone += delta
					emit('progress', false)
				})
				results.push(r)
				if (r.ok) okCount++
				else {
					failedCount++
					if (!lastError && r.message) lastError = r.message
				}
			} catch (e) {
				failedCount++
				const msg = (e as Error).message
				if (!lastError) lastError = msg
				results.push({ path: p, ok: false, message: msg })
			}
			done++
			// 单条完成即广播：前端可以立刻把这一项从列表里拿掉
			hub.broadcast('trashChanged', { count: 1, op, path: p, ok: results[results.length - 1].ok })
			emit('progress', true)
		}

		emit('done', true)
		sendJson(res, { results, jobId, bytesDone })
	}

route('POST', '/api/ops/trash', trashOpRunner('trash', moveToTrashAsync))
route('POST', '/api/ops/restore', trashOpRunner('restore', restoreFromTrashAsync))
route('POST', '/api/ops/purge', trashOpRunner('purge', purgeTrashEntryAsync))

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

