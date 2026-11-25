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

/** WebSocket 通道：扫描进度与结果由服务端推送 */
export type WsMessage =
	| { type: 'hello'; home: string; cwd: string }
	| { type: 'progress'; jobId: string; payload: ProgressPayload }
	| { type: 'done'; jobId: string; payload: ScanResult }
	| { type: 'trashChanged' }

export type WsStatus = 'connecting' | 'open' | 'closed' | 'error'

export function openWs(onMessage: (m: WsMessage) => void, onStatus: (s: WsStatus) => void) {
	let ws: WebSocket | null = null
	let retry = 0
	let closedByUser = false

	const connect = () => {
		const proto = location.protocol === 'https:' ? 'wss' : 'ws'
		ws = new WebSocket(`${proto}://${location.host}/ws`)
		onStatus('connecting')
		ws.onopen = () => {
			retry = 0
			onStatus('open')
		}
		ws.onclose = () => {
			onStatus('closed')
			if (!closedByUser) {
				retry = Math.min(retry + 1, 6)
				setTimeout(connect, 400 * retry)
			}
		}
		ws.onerror = () => onStatus('error')
		ws.onmessage = (e) => {
			try {
				onMessage(JSON.parse(e.data) as WsMessage)
			} catch {
				/* 忽略非 JSON 消息 */
			}
		}
	}
	connect()

	return {
		close: () => {
			closedByUser = true
			ws?.close()
		},
		cancel: (jobId: string) => {
			if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'cancel', jobId }))
		},
	}
}
