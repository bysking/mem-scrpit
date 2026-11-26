// 运行时兼容层：把 Bun 专属 API 包成 Node / Bun 都能用的最小接口。
//
// 这个包刻意保持「零运行时依赖」：
//  * HTTP 用 node:http    —— Bun 也支持（Bun 实现了 node:http）
//  * worker 用 node:worker_threads —— Bun 也实现了
//  * 子进程用 node:child_process    —— Bun 也实现了
// 所以同一份代码 npx（node）和 bunx（bun）都能跑。

import { spawnSync } from 'node:child_process'

export const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'

/** 同步执行外部命令，只取 stdout；失败返回空串（与原来 Bun.spawnSync 的容错语义一致） */
export function run(cmd: string[], opts: { timeoutMs?: number } = {}): string {
	try {
		const r = spawnSync(cmd[0], cmd.slice(1), {
			encoding: 'utf8',
			timeout: opts.timeoutMs ?? 15_000,
			stdio: ['ignore', 'pipe', 'pipe'],
		})
		return r.stdout ?? ''
	} catch {
		return ''
	}
}

/** 执行外部命令并返回退出码 + stdout/stderr（选择器需要区分「用户取消」和「出错」） */
export function runFull(cmd: string[], opts: { timeoutMs?: number } = {}): { code: number; stdout: string; stderr: string } {
	try {
		const r = spawnSync(cmd[0], cmd.slice(1), {
			encoding: 'utf8',
			timeout: opts.timeoutMs ?? 120_000, // osascript 要等用户选完
			stdio: ['ignore', 'pipe', 'pipe'],
		})
		return { code: r.status ?? 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
	} catch (e) {
		return { code: 1, stdout: '', stderr: (e as Error).message }
	}
}

/** 后台启动一个进程（不等待），用于 open -R 之类 */
export function spawnDetached(cmd: string[]): void {
	try {
		const { spawn } = require('node:child_process') as typeof import('node:child_process')
		const child = spawn(cmd[0], cmd.slice(1), { detached: true, stdio: 'ignore' })
		child.unref()
	} catch {
		// 忽略：打开 Finder 失败不影响主流程
	}
}
