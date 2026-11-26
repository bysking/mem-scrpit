// 实时事件通道：SSE（Server-Sent Events）
//
// 为什么不用 WebSocket：Node 没有内置 WS 服务端，要连 ws 包就打破了「零依赖」。
// SSE 是 HTTP 原生能力（text/event-stream），Node / Bun 都支持，浏览器端用
// EventSource 即可，断线还会自动重连。代价是只能单向推送 —— 对我们足够：
// 扫描进度/结果是服务端 → 客户端；取消走普通 POST /api/cancel。

import type { ServerResponse } from 'node:http'

type Client = {
	id: string
	res: ServerResponse
}

export class EventHub {
	private clients = new Map<string, Client>()
	private seq = 0

	/** 接入一个 SSE 客户端：写好响应头并保持连接 */
	attach(res: ServerResponse): string {
		const id = `c${++this.seq}`
		res.writeHead(200, {
			'Content-Type': 'text/event-stream; charset=utf-8',
			'Cache-Control': 'no-cache, no-transform',
			Connection: 'keep-alive',
			// 关掉 nginx 之类中间层的缓冲
			'X-Accel-Buffering': 'no',
		})
		// 字典序不重要，但先送一个注释行让浏览器立刻触发 open 事件
		res.write(': connected\n\n')

		const client: Client = { id, res }
		this.clients.set(id, client)

		// 心跳，防止连接被系统/代理判定为空闲而掐断
		const ping = setInterval(() => {
			try {
				res.write(': ping\n\n')
			} catch {
				this.detach(id)
			}
		}, 25_000)

		const cleanup = () => {
			clearInterval(ping)
			this.clients.delete(id)
		}
		res.on('close', cleanup)
		res.on('error', cleanup)

		return id
	}

	private detach(id: string) {
		const c = this.clients.get(id)
		if (!c) return
		try {
			c.res.end()
		} catch {
			// 已经断开
		}
		this.clients.delete(id)
	}

	/** 广播一条事件 */
	broadcast(type: string, data: unknown) {
		const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`
		for (const [id, c] of this.clients) {
			try {
				c.res.write(payload)
			} catch {
				this.detach(id)
			}
		}
	}

	get size() {
		return this.clients.size
	}
}
