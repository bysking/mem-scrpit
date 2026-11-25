// Bun HTTP + WebSocket 服务
//
// 职责：
//  * 提供 API：系统信息 / 目录选择器 / 启动扫描 / 取消 / 删除(进废纸篓) / 还原 / Finder
//  * 扫描进度与结果通过 WebSocket 推送，避免轮询
//  * 静态资源：生产模式直接返回 build 产物；开发模式见 scripts/dev.ts

import fs from 'node:fs'
import path from 'node:path'
import type { ServerWebSocket } from 'bun'
import type { ScanOptions, ScanResult } from '../shared/types'
import { startScan, type ScanHandle } from './scanner'
import { collectSysInfo, listTrash } from './system'
import { moveToTrash, purgeTrashEntry, pickDirectory, pickFiles, restoreFromTrash, revealInFinder, guard } from './fsops'

const PORT = Number(process.env.PORT ?? 4310)
const DIST = path.resolve(import.meta.dir, '../../dist')
const HOME = process.env.HOME ?? '/'

type WsData = { id: string }

const clients = new Set<ServerWebSocket<WsData>>()
const jobs = new Map<string, ScanHandle>()
let jobSeq = 0

const json = (data: unknown, status = 200): Response =>
	new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } })

const broadcast = (payload: unknown) => {
	const text = JSON.stringify(payload)
	for (const ws of clients) {
		try {
			ws.send(text)
		} catch {
			clients.delete(ws)
		}
	}
}

const sanitizeOptions = (raw: Record<string, unknown>): ScanOptions => {
	const roots = Array.isArray(raw.roots) ? raw.roots.map(String).filter(Boolean) : []
	if (roots.length === 0) throw new Error('至少需要一个扫描路径')
	const num = (v: unknown, d: Number0): number => {
		const n = Number(v)
		return Number.isFinite(n) && n > 0 ? n : d
	}
	return {
		roots,
		maxDepth: Math.min(64, num(raw.maxDepth, 8)),
		maxChildren: Math.min(512, num(raw.maxChildren, 200)),
		topFiles: Math.min(20000, num(raw.topFiles, 500)),
		sameDevice: raw.sameDevice !== false,
		workers: raw.workers ? Math.min(16, num(raw.workers, 8)) : undefined,
	}
}

type Number0 = number

const serveStatic = async (urlPath: string): Promise<Response> => {
	const file = path.join(DIST, urlPath === '/' ? 'index.html' : urlPath)
	if (fs.existsSync(file) && fs.statSync(file).isFile()) {
		return new Response(Bun.file(file), {
			headers: { 'Cache-Control': file.endsWith('.html') ? 'no-cache' : 'public, max-age=31536000, immutable' },
		})
	}
	const index = path.join(DIST, 'index.html')
	if (fs.existsSync(index)) {
		return new Response(Bun.file(index), { headers: { 'Content-Type': 'text/html', 'Cache-Control': 'no-cache' } })
	}
	return new Response(
		'<!doctype html><meta charset="utf-8"><title>Disk Sweeper</title><body style="font-family:-apple-system;padding:40px"><h2>前端未构建</h2><p>先运行 <code>bun run build</code>，或用 <code>bun run dev</code> 启动开发模式。</p>',
		{ status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
	)
}

const server = Bun.serve<WsData, never>({
	port: PORT,
	idleTimeout: 60,

	fetch: async (req, srv) => {
		const url = new URL(req.url)

		// ---- WebSocket ----
		if (url.pathname === '/ws') {
			const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
			if (srv.upgrade(req, { data: { id } })) return undefined
			return new Response('websocket upgrade failed', { status: 400 })
		}

		// ---- API ----
		if (url.pathname.startsWith('/api/')) {
			try {
				switch (`${req.method} ${url.pathname}`) {
					case 'GET /api/sysinfo':
						return json(collectSysInfo())

					case 'GET /api/trash':
						return json({ items: listTrash(collectSysInfo().trashDir) })

					case 'POST /api/pick/directory': {
						const body = (await req.json().catch(() => ({}))) as { prompt?: string }
						return json(pickDirectory(body.prompt ?? '选择要分析的目录'))
					}

					case 'POST /api/pick/files': {
						const body = (await req.json().catch(() => ({}))) as { prompt?: string }
						return json(pickFiles(body.prompt ?? '选择要分析的文件'))
					}

					case 'POST /api/scan': {
						const body = (await req.json()) as Record<string, unknown>
						const opts = sanitizeOptions(body)
						// 预检：路径存在性
						for (const r of opts.roots) {
							if (!fs.existsSync(r)) return json({ error: `路径不存在: ${r}` }, 400)
						}
						const jobId = `job-${++jobSeq}`
						const handle = startScan(
							opts,
							jobId,
							(p) => broadcast({ type: 'progress', jobId, payload: p }),
							(r: ScanResult) => {
								jobs.delete(jobId)
								broadcast({ type: 'done', jobId, payload: r })
							},
						)
						jobs.set(jobId, handle)
						return json({ jobId })
					}

					case 'POST /api/cancel': {
						const body = (await req.json().catch(() => ({}))) as { jobId?: string }
						const h = body.jobId ? jobs.get(body.jobId) : undefined
						if (!h) return json({ ok: false, message: '任务不存在或已结束' }, 404)
						h.cancel()
						return json({ ok: true })
					}

					case 'POST /api/ops/guard': {
						const body = (await req.json()) as { paths?: string[] }
						const paths = (body.paths ?? []).map(String)
						return json({ results: paths.map((p) => ({ path: p, reason: guard(p) }) ) })
					}

					case 'POST /api/ops/trash': {
						const body = (await req.json()) as { paths?: string[] }
						const paths = (body.paths ?? []).map(String)
						const results = paths.map((p) => moveToTrash(p))
						broadcast({ type: 'trashChanged' })
						return json({ results })
					}

					case 'POST /api/ops/restore': {
						const body = (await req.json()) as { paths?: string[] }
						const results = (body.paths ?? []).map(String).map((p) => restoreFromTrash(p))
						broadcast({ type: 'trashChanged' })
						return json({ results })
					}

					case 'POST /api/ops/purge': {
						const body = (await req.json()) as { paths?: string[] }
						const results = (body.paths ?? []).map(String).map((p) => purgeTrashEntry(p))
						broadcast({ type: 'trashChanged' })
						return json({ results })
					}

					case 'POST /api/ops/reveal': {
						const body = (await req.json()) as { path?: string }
						return json(revealInFinder(String(body.path ?? '')))
					}

					default:
						return json({ error: `未知接口: ${req.method} ${url.pathname}` }, 404)
				}
			} catch (e) {
				return json({ error: (e as Error).message }, 500)
			}
		}

		// ---- 静态资源 ----
		if (req.method === 'GET' || req.method === 'HEAD') {
			return serveStatic(url.pathname)
		}
		return new Response('not found', { status: 404 })
	},

	websocket: {
		open(ws) {
			clients.add(ws)
			ws.send(JSON.stringify({ type: 'hello', home: HOME, cwd: process.cwd() }))
		},
		close(ws) {
			clients.delete(ws)
		},
		message(ws, raw) {
			let msg: { type?: string; jobId?: string }
			try {
				msg = JSON.parse(String(raw))
			} catch {
				return
			}
			if (msg.type === 'cancel' && msg.jobId) jobs.get(msg.jobId)?.cancel()
		},
	},

	error(err) {
		console.error('[server]', err)
		return new Response(JSON.stringify({ error: err.message }), {
			status: 500,
			headers: { 'Content-Type': 'application/json' },
		})
	},
})

console.log(`\n  Disk Sweeper  →  http://localhost:${PORT}\n  dist: ${DIST}\n  home: ${HOME}\n`)
console.log(`  提示：首次使用原生目录选择器时，系统会弹权限请求，请允许 "终端/编辑器" 控制 Finder。\n`)

export { server, PORT }
