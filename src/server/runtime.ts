// 运行时兼容层：把 Bun 专属 API 包成 Node / Bun 都能用的最小接口。
//
// 这个包刻意保持「零运行时依赖」：
//  * HTTP 用 node:http    —— Bun 也支持（Bun 实现了 node:http）
//  * worker 用 node:worker_threads —— Bun 也实现了
//  * 子进程用 node:child_process    —— Bun 也实现了
// 所以同一份代码 npx（node）和 bunx（bun）都能跑。

import { spawn, spawnSync } from 'node:child_process'

export const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'

/** Windows 下不弹黑框（子进程是控制台程序时默认会闪一个窗口） */
const HIDE = process.platform === 'win32' ? { windowsHide: true } : {}

/** 同步执行外部命令，只取 stdout；失败返回空串（与原来 Bun.spawnSync 的容错语义一致） */
export function run(cmd: string[], opts: { timeoutMs?: number } = {}): string {
	try {
		const r = spawnSync(cmd[0], cmd.slice(1), {
			encoding: 'utf8',
			timeout: opts.timeoutMs ?? 15_000,
			stdio: ['ignore', 'pipe', 'pipe'],
			...HIDE,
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
			timeout: opts.timeoutMs ?? 120_000, // 选择器要等用户选完
			stdio: ['ignore', 'pipe', 'pipe'],
			...HIDE,
		})
		return { code: r.status ?? 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
	} catch (e) {
		return { code: 1, stdout: '', stderr: (e as Error).message }
	}
}

/**
 * 后台启动一个进程（不等待），用于打开文件管理器/浏览器。
 * verbatim=true 时不交给 Node 做参数转义，命令行完全按给定字符串拼接
 * （explorer.exe 的 `/select,"路径"` 必须这样传，否则含空格的路径会被多加一层引号）。
 */
export function spawnDetached(cmd: string[], opts: { verbatim?: boolean } = {}): void {
	try {
		const child = spawn(cmd[0], cmd.slice(1), {
			detached: true,
			stdio: 'ignore',
			...HIDE,
			...(opts.verbatim ? { windowsVerbatimArguments: true } : {}),
		})
		child.on('error', () => undefined) // 打开失败不影响主流程
		child.unref()
	} catch {
		// 忽略：打开文件管理器失败不影响主流程
	}
}
