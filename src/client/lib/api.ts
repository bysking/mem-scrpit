import type { FileOpResult, ProgressPayload, ScanOptions, ScanResult, SysInfo, TrashEntry } from '../../shared/types'

async function post<T>(url: string, body: unknown): Promise<T> {
	const res = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	})
	const json = await res.json()
	if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`)
	return json as T
}

async function get<T>(url: string): Promise<T> {
	const res = await fetch(url)
	const json = await res.json()
	if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`)
	return json as T
}

export const api = {
	sysinfo: () => get<SysInfo>('/api/sysinfo'),
	/** 受保护路径清单（页面底部免责声明展示用） */
	protection: () =>
		get<{ platform: string; rules: { system: string[]; volume: string[]; userCritical: string[]; recycle: string[] } }>(
			'/api/protection',
		),
	trash: () => get<{ items: TrashEntry[] }>('/api/trash'),
	pickDirectory: (prompt?: string) =>
		post<{ path: string | null; cancelled: boolean; error?: string }>('/api/pick/directory', { prompt }),
	pickFiles: (prompt?: string) =>
		post<{ paths: string[]; cancelled: boolean; error?: string }>('/api/pick/files', { prompt }),
	scan: (opts: ScanOptions) => post<{ jobId: string }>('/api/scan', opts),
	cancel: (jobId: string) => post<{ ok: boolean }>('/api/cancel', { jobId }),
	guard: (paths: string[]) =>
		post<{ results: Array<{ path: string; reason: string | null }> }>('/api/ops/guard', { paths }),
	trashPaths: (paths: string[]) => post<{ results: FileOpResult[] }>('/api/ops/trash', { paths }),
	restore: (paths: string[]) => post<{ results: FileOpResult[] }>('/api/ops/restore', { paths }),
	purge: (paths: string[]) => post<{ results: FileOpResult[] }>('/api/ops/purge', { paths }),
	reveal: (path: string) => post<FileOpResult>('/api/ops/reveal', { path }),
}

/** 实时事件通道（SSE）：扫描进度与结果由服务端推送 */
export type WsMessage =
	| { type: 'hello'; home: string; cwd: string }
	| { type: 'progress'; jobId: string; payload: ProgressPayload }
	| { type: 'done'; jobId: string; payload: ScanResult }
	| { type: 'trashChanged'; count?: number }

export type WsStatus = 'connecting' | 'open' | 'closed' | 'error'

/**
 * 订阅服务端事件流。
 *
 * 早先用 WebSocket，但 Node 没有内置 WS 服务端；SSE（EventSource）是 HTTP 原生能力，
 * 零依赖且自带断线重连，正好够用（只需服务端 → 客户端单向推送）。
 */
export function openEvents(onMessage: (m: WsMessage) => void, onStatus: (s: WsStatus) => void) {
	let es: EventSource | null = null
	let closedByUser = false

	const connect = () => {
		if (closedByUser) return
		onStatus('connecting')
		es = new EventSource('/api/events')

		es.onopen = () => onStatus('open')
		es.onerror = () => {
			// EventSource 会自动重连（readyState=CONNECTING），这里只反映状态
			onStatus(es?.readyState === EventSource.CLOSED ? 'error' : 'closed')
		}

		const bind = (type: string) => {
			es?.addEventListener(type, (ev) => {
				try {
					const payload = JSON.parse((ev as MessageEvent).data)
					onMessage({ type, ...payload } as WsMessage)
				} catch {
					/* 忽略无法解析的消息 */
				}
			})
		}
		for (const t of ['hello', 'progress', 'done', 'trashChanged']) bind(t)
	}

	connect()

	return {
		close: () => {
			closedByUser = true
			es?.close()
		},
		/** 兼容旧调用点：取消扫描走普通 POST，不再需要长连接 */
		cancel: (jobId: string) => {
			void fetch('/api/cancel', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ jobId }),
			}).catch(() => undefined)
		},
	}
}
