// 文件操作：原生选择器、删除到废纸篓、还原、彻底删除、文件管理器定位
//
// 平台实现：
//  * macOS：osascript 的 choose folder / choose file；废纸篓 = ~/.Trash；定位 = open -R
//  * Windows：PowerShell + System.Windows.Forms 的 FolderBrowserDialog / OpenFileDialog；
//    废纸篓 = %LOCALAPPDATA%\DiskSweeper\Trash（自管理，面板里可列出/还原）；定位 = explorer /select,
//
// 安全策略：
//  * 删除一律先进废纸篓（可还原），不直接 rm；条目名里编码原路径与时间戳。
//  * 一组"绝对不允许删除"的路径，命中直接拒绝（系统目录、家目录本身、卷根）。
//  * 跨卷时 ~/.Trash 不可用（EXDEV），macOS 回退到该卷的 .Trashes/<uid>，其它平台退化为「复制 + 删除」。
//  * Windows 长路径：超过 240 字符的绝对路径在调用 fs 时补 \\?\ 前缀，避免 MAX_PATH 限制。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { FileOpResult } from '../shared/types'
import { allocatedBytes } from '../shared/fs-size'
import { checkProtected } from './protect'
import { runFull, spawnDetached } from './runtime'
import { invalidateTrashSize, safeEncode, trashDirFor } from './system'

const isWin = process.platform === 'win32'
const isMac = process.platform === 'darwin'

/**
 * 长任务进度回调：`delta` 是这次处理掉的字节数（0 表示「刚要开始处理这个条目」），
 * `current` 是当前路径。上层自己做节流，这里尽量如实回报。
 */
export type OpProgress = (delta: number, current: string) => void

const absPath = (p: string): string => {
	const abs = path.resolve(p)
	const root = path.parse(abs).root
	return abs.length > root.length ? abs.replace(/[\\/]+$/, '') : abs
}

/** Windows MAX_PATH（260）规避：超长的绝对路径补 \\?\ 前缀（只用于 fs 调用，不参与展示） */
const fsPath = (p: string): string => {
	if (!isWin || p.startsWith('\\\\?\\') || p.length < 240) return p
	return p.startsWith('\\\\') ? `\\\\?\\UNC\\${p.slice(2)}` : `\\\\?\\${p}`
}

/**
 * a 是否严格位于 dir 之内（不含 dir 本身；Windows 下大小写不敏感）。
 * 废纸篓条目的还原/彻底删除必须用这个严格版本，否则把废纸篓目录本身
 * 当成条目传进来时会把整个废纸篓删掉。
 */
const insideDir = (a: string, dir: string): boolean => {
	const s = isWin ? a.toLowerCase() : a
	const d = isWin ? dir.toLowerCase() : dir
	return s !== d && s.startsWith(d.endsWith(path.sep) ? d : `${d}${path.sep}`)
}

/**
 * 删除前的统一保护检查（跨 macOS / Windows）。
 * 规则集中在 server/protect.ts，这里只补「路径是否真实存在」。
 */
export function guard(p: string): string | null {
	const r = checkProtected(absPath(p))
	return r.reason
}

const runOsa = (script: string): { out: string; err: string; code: number } => {
	// osascript 要等用户在弹出的选择框里点完，所以超时放宽到 10 分钟
	const r = runFull(['osascript', '-e', script], { timeoutMs: 600_000 })
	return { out: r.stdout, err: r.stderr, code: r.code }
}

const runPs = (script: string): { out: string; err: string; code: number } => {
	// 头部先把控制台输出编码切到 UTF-8，否则中文路径在 GBK 代码页下会乱码
	const wrapped = [
		'$ErrorActionPreference = "Stop"',
		'[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
		script,
	].join('; ')
	const r = runFull(
		['powershell.exe', '-NoProfile', '-NonInteractive', '-STA', '-Command', wrapped],
		{ timeoutMs: 600_000 },
	)
	return { out: r.stdout, err: r.stderr, code: r.code }
}

const psQuote = (s: string): string => `'${s.replace(/'/g, "''")}'`

export function pickDirectory(prompt = '选择要分析的目录'): { path: string | null; cancelled: boolean; error?: string } {
	if (isMac) {
		const script = [
			'try',
			`\tset theFolder to choose folder with prompt "${prompt.replace(/["\\]/g, '')}"`,
			'\treturn POSIX path of theFolder',
			'on error number -128',
			'\treturn ""',
			'end try',
		].join('\n')
		const r = runOsa(script)
		if (r.code !== 0 && !r.out.trim()) return { path: null, cancelled: true, error: r.err.trim() || 'osascript 调用失败' }
		const out = r.out.trim()
		if (!out) return { path: null, cancelled: true }
		return { path: out.replace(/\/$/, '') || '/', cancelled: false }
	}

	if (isWin) {
		const script = [
			'Add-Type -AssemblyName System.Windows.Forms',
			'$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
			`$dlg.Description = ${psQuote(prompt)}`,
			'$dlg.ShowNewFolderButton = $true',
			'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $dlg.SelectedPath } else { "__CANCELLED__" }',
		].join('; ')
		const r = runPs(script)
		const out = r.out.trim()
		if (!out) return { path: null, cancelled: true, error: r.err.trim() || '无法启动 Windows 原生选择器' }
		if (out === '__CANCELLED__') return { path: null, cancelled: true }
		return { path: out.replace(/\\+$/, '') || out, cancelled: false }
	}

	return { path: null, cancelled: true, error: '当前平台不支持原生选择器，请手动输入路径' }
}

export function pickFiles(prompt = '选择要分析的文件'): { paths: string[]; cancelled: boolean; error?: string } {
	if (isMac) {
		const script = [
			'try',
			`\tset theFiles to choose file with prompt "${prompt.replace(/["\\]/g, '')}" with multiple selections allowed`,
			'\tset out to ""',
			'\trepeat with f in theFiles',
			'\t\tset out to out & (POSIX path of f) & linefeed',
			'\tend repeat',
			'\treturn out',
			'on error number -128',
			'\treturn ""',
			'end try',
		].join('\n')
		const r = runOsa(script)
		const out = r.out.trim()
		if (!out) return { paths: [], cancelled: true }
		return { paths: out.split('\n').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean), cancelled: false }
	}

	if (isWin) {
		const script = [
			'Add-Type -AssemblyName System.Windows.Forms',
			'$dlg = New-Object System.Windows.Forms.OpenFileDialog',
			`$dlg.Title = ${psQuote(prompt)}`,
			'$dlg.Multiselect = $true',
			'$dlg.CheckFileExists = $true',
			'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $dlg.FileNames -join "`n" } else { "__CANCELLED__" }',
		].join('; ')
		const r = runPs(script)
		const out = r.out.trim()
		if (!out) return { paths: [], cancelled: true, error: r.err.trim() || '无法启动 Windows 原生选择器' }
		if (out === '__CANCELLED__') return { paths: [], cancelled: true }
		return { paths: out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean), cancelled: false }
	}

	return { paths: [], cancelled: true, error: '当前平台不支持原生选择器' }
}

const uniqueName = (dir: string, base: string): string => {
	if (!fs.existsSync(fsPath(path.join(dir, base)))) return base
	for (let i = 2; i < 2000; i++) {
		const c = `${base}-${i}`
		if (!fs.existsSync(fsPath(path.join(dir, c)))) return c
	}
	return `${base}-${Date.now()}`
}

/** 找到 p 所在的挂载点（止于文件系统根，不再依赖 '/' 字符串） */
const findMountPoint = (p: string): string => {
	let cur = p
	for (let i = 0; i < 64; i++) {
		const parent = path.dirname(cur)
		if (parent === cur) return cur
		try {
			if (fs.statSync(fsPath(parent)).dev !== fs.statSync(fsPath(cur)).dev) return cur
		} catch {
			return cur
		}
		cur = parent
	}
	return path.parse(p).root
}

/** 跨卷/跨盘：先复制再删除（renameSync 会失败于 EXDEV） */
const copyThenRemove = (from: string, to: string): void => {
	fs.cpSync(fsPath(from), fsPath(to), { recursive: true, preserveTimestamps: true, force: false, errorOnExist: false })
	fs.rmSync(fsPath(from), { recursive: true, force: true })
}

/**
 * 删除到废纸篓（异步版）。
 *
 * 同卷 rename 是瞬时的；只有跨卷（EXDEV）才需要复制 + 删源，那条路径用异步实现，
 * 这样删除大目录时界面仍可操作、进度条也能动。
 */
export async function moveToTrashAsync(p: string, onProgress?: OpProgress): Promise<FileOpResult> {
	const abs = absPath(p)
	const blocked = guard(abs)
	if (blocked) return { path: p, ok: false, message: blocked }

	let st: fs.Stats
	try {
		st = fs.lstatSync(fsPath(abs))
	} catch (e) {
		return { path: p, ok: false, message: (e as Error).message }
	}

	const home = path.resolve(os.homedir())
	let homeDev = st.dev
	try {
		homeDev = fs.statSync(fsPath(home)).dev
	} catch {
		// 保持 st.dev
	}
	const trash =
		isMac && st.dev !== homeDev
			? path.join(findMountPoint(abs), '.Trashes', String(process.getuid?.() ?? 501))
			: trashDirFor(home)

	try {
		if (!fs.existsSync(fsPath(trash))) fs.mkdirSync(fsPath(trash), { recursive: true })
	} catch (e) {
		return { path: p, ok: false, message: `无法创建废纸篓目录 ${trash}: ${(e as Error).message}` }
	}

	const target = path.join(trash, uniqueName(trash, `${path.basename(abs)}__${Date.now()}__${safeEncode(abs)}`))
	onProgress?.(0, abs)

	try {
		// Windows 上目标若被其它句柄持有，rename 会 EPERM —— 退避重试后再放弃
		await withRetryAsync(() => fs.renameSync(fsPath(abs), fsPath(target)))
		invalidateTrashSize(target)
		return { path: abs, ok: true, target, message: '已移入废纸篓', freed: allocatedBytes(st) }
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === 'EXDEV') {
			try {
				const r = await copyThenRemoveAsync(abs, target, onProgress)
				if (r.error) throw new Error(r.error)
				invalidateTrashSize(target)
				return { path: abs, ok: true, target, message: '跨卷：已复制到废纸篓后移除原文件', freed: allocatedBytes(st) }
			} catch (e2) {
				return { path: p, ok: false, message: `跨卷移动失败: ${(e2 as Error).message}` }
			}
		}
		return { path: p, ok: false, message: `移动失败: ${(e as Error).message}` }
	}
}

export function moveToTrash(p: string): FileOpResult {
	const abs = absPath(p)
	const blocked = guard(abs)
	if (blocked) return { path: p, ok: false, message: blocked }

	let st: fs.Stats
	try {
		st = fs.lstatSync(fsPath(abs))
	} catch (e) {
		return { path: p, ok: false, message: (e as Error).message }
	}

	const home = path.resolve(os.homedir())
	let homeDev = st.dev
	try {
		homeDev = fs.statSync(fsPath(home)).dev
	} catch {
		// 保持 st.dev
	}
	let trash = trashDirFor(home)
	// 只有 macOS 有卷级废纸篓；Windows/Linux 跨盘时走下面的 EXDEV 回退
	if (isMac && st.dev !== homeDev) {
		trash = path.join(findMountPoint(abs), '.Trashes', String(process.getuid?.() ?? 501))
	}

	try {
		if (!fs.existsSync(fsPath(trash))) fs.mkdirSync(fsPath(trash), { recursive: true })
	} catch (e) {
		return { path: p, ok: false, message: `无法创建废纸篓目录 ${trash}: ${(e as Error).message}` }
	}

	const target = path.join(trash, uniqueName(trash, `${path.basename(abs)}__${Date.now()}__${safeEncode(abs)}`))

	try {
		fs.renameSync(fsPath(abs), fsPath(target))
		return { path: abs, ok: true, target, message: '已移入废纸篓' }
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === 'EXDEV') {
			try {
				copyThenRemove(abs, target)
				return { path: abs, ok: true, target, message: '跨卷：已复制到废纸篓后移除原文件' }
			} catch (e2) {
				return { path: p, ok: false, message: `跨卷移动失败: ${(e2 as Error).message}` }
			}
		}
		return { path: p, ok: false, message: `移动失败: ${(e as Error).message}` }
	}
}

/**
 * 跨卷移动（异步版）：先复制再删源。
 * `renameSync` 遇 EXDEV 时的回退路径，大目录不再阻塞事件循环。
 */
async function copyThenRemoveAsync(from: string, to: string, onProgress?: OpProgress): Promise<{ moved: number; error: string | null }> {
	const { copied, error } = await copyTree(from, to, onProgress)
	if (error) return { moved: copied, error }
	const removed = await rmTree(from)
	return { moved: copied, error: removed.error }
}

/**
 * 还原废纸篓条目（异步版）。
 *
 * 同卷时 rename 是原子且瞬时；跨卷时（Windows 上原位置在别的盘很常见）需要
 * 复制 + 删除源，这是长任务，必须走异步版本以保持界面响应。
 */
export async function restoreFromTrashAsync(trashPath: string, onProgress?: OpProgress): Promise<FileOpResult> {
	const abs = absPath(trashPath)
	const td = trashDirFor(os.homedir())
	if (!insideDir(abs, td)) return { path: trashPath, ok: false, message: '只能还原本工具移入废纸篓的条目' }

	const m = path.basename(abs).match(ENTRY_RE)
	if (!m) return { path: trashPath, ok: false, message: '条目名不含原路径信息（非本工具创建）' }
	const original = Buffer.from(m[3].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
	if (!original) return { path: trashPath, ok: false, message: '原路径解码失败' }

	onProgress?.(0, abs)

	const targetPath = fs.existsSync(fsPath(original)) ? `${original}.restored-${Date.now()}` : original
	try {
		await withRetryAsync(() => fs.mkdirSync(fsPath(path.dirname(targetPath)), { recursive: true }))
		try {
			// Windows 上目标若被其它句柄持有，rename 会 EPERM —— 交给 withRetryAsync 退避重试
			await withRetryAsync(() => fs.renameSync(fsPath(abs), fsPath(targetPath)))
		} catch (e) {
			// 原位置在别的盘（Windows 常见）→ 复制后删除条目
			if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e
			const r = await copyThenRemoveAsync(abs, targetPath, onProgress)
			if (r.error) throw new Error(r.error)
		}
		invalidateTrashSize(abs)
		return { path: trashPath, ok: true, target: targetPath, message: `已还原到 ${targetPath}` }
	} catch (e) {
		invalidateTrashSize(abs)
		return { path: trashPath, ok: false, message: `还原失败: ${(e as Error).message}` }
	}
}

const ENTRY_RE = /^(.*)__(\d+)__([A-Za-z0-9_-]+)$/

export function restoreFromTrash(trashPath: string): FileOpResult {
	const abs = absPath(trashPath)
	const td = trashDirFor(os.homedir())
	if (!insideDir(abs, td)) return { path: trashPath, ok: false, message: '只能还原本工具移入废纸篓的条目' }

	const m = path.basename(abs).match(ENTRY_RE)
	if (!m) return { path: trashPath, ok: false, message: '条目名不含原路径信息（非本工具创建）' }
	const original = Buffer.from(m[3].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
	if (!original) return { path: trashPath, ok: false, message: '原路径解码失败' }

	const targetPath = fs.existsSync(fsPath(original)) ? `${original}.restored-${Date.now()}` : original
	try {
		fs.mkdirSync(fsPath(path.dirname(targetPath)), { recursive: true })
		try {
			fs.renameSync(fsPath(abs), fsPath(targetPath))
		} catch (e) {
			// 原位置在别的盘（Windows 常见）→ 复制后删除条目
			if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e
			copyThenRemove(abs, targetPath)
		}
		return { path: trashPath, ok: true, target: targetPath, message: `已还原到 ${targetPath}` }
	} catch (e) {
		return { path: trashPath, ok: false, message: `还原失败: ${(e as Error).message}` }
	}
}

/** 让出事件循环：Node 只有 await 到真正的异步 IO / 定时器才会切走，await undefined 不会 */
const yieldTick = (): Promise<void> => new Promise((r) => setImmediate(r))

/** 每处理多少个文件让一次事件循环（也让出 SSE 心跳与 HTTP 请求的处理机会） */
const YIELD_EVERY_FILES = 64

/** 异步等待（重试退避用；setTimeout 不会阻塞事件循环） */
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * 带重试的异步操作（仅 Windows 会真正重试）。
 *
 * 注意：退避必须用 `await sleep()` 而不是同步 sleep —— Windows 上如果有一批文件
 * 被占用，每个文件重试 10 × 100ms，同步等待会把事件循环堵死 1 秒/文件，
 * 正好摧毁这次改造的目的（保持界面与 SSE 心跳存活）。
 */
const withRetryAsync = async <T>(fn: () => T | Promise<T>): Promise<T> => {
	let lastErr: unknown
	const max = isWin ? WIN_MAX_RETRIES : 0
	for (let i = 0; i <= max; i++) {
		try {
			return await fn()
		} catch (e) {
			lastErr = e
			if (!isRetryable(e) || i === max) throw e
			await sleep(WIN_RETRY_DELAY_MS)
		}
	}
	throw lastErr
}

/**
 * 异步递归复制（跨卷移动的回退路径）。
 * 与 rmTree 同理：`cpSync(recursive)` 拷大目录时会把进程占满，
 * 这里逐项复制并在每 YIELD_EVERY_FILES 个文件后让出事件循环。
 */
async function copyTree(from: string, to: string, onProgress?: OpProgress): Promise<{ copied: number; error: string | null }> {
	let total = 0
	let pending = 0
	let error: string | null = null
	let fileCount = 0

	const note = (e: unknown, what: string) => {
		const err = e as NodeJS.ErrnoException
		if (err?.code === 'ENOENT') return
		if (!error) error = `${what}: ${err?.code ?? ''} ${err?.message ?? String(e)}`.replace(/\s+/g, ' ').trim()
	}

	const flush = (current: string) => {
		if (pending > 0) {
			onProgress?.(pending, current)
			pending = 0
		}
	}

	const tick = async (current: string) => {
		if (++fileCount < YIELD_EVERY_FILES) return
		fileCount = 0
		flush(current)
		await yieldTick()
	}

	const walk = async (src: string, dst: string): Promise<void> => {
		let st: fs.Stats
		try {
			st = fs.lstatSync(fsPath(src))
		} catch (e) {
			note(e, `stat ${src}`)
			return
		}

		if (!st.isDirectory()) {
			try {
				await withRetryAsync(() => fs.copyFileSync(fsPath(src), fsPath(dst)))
				try {
					fs.utimesSync(fsPath(dst), st.atime, st.mtime)
				} catch {
					// 时间戳设不上不影响核心语义（Windows 上被占用时常见）
				}
				const size = allocatedBytes(st)
				total += size
				pending += size
			} catch (e) {
				note(e, `复制 ${src}`)
			}
			await tick(src)
			return
		}

		try {
			await withRetryAsync(() => fs.mkdirSync(fsPath(dst), { recursive: true }))
		} catch (e) {
			note(e, `创建目录 ${dst}`)
			return
		}

		let entries: fs.Dirent[]
		try {
			entries = fs.readdirSync(fsPath(src), { withFileTypes: true })
		} catch (e) {
			note(e, `读取目录 ${src}`)
			entries = []
		}
		for (const ent of entries) await walk(path.join(src, ent.name), path.join(dst, ent.name))
	}

	await walk(from, to)
	flush(to)
	return { copied: total, error }
}

/** 跨卷移动（异步版）：先复制再删源。
 * `renameSync` 遇 EXDEV 时的回退路径，大目录不再阻塞事件循环。
 */

/**
 * 异步、可分片、可报告进度的递归删除。
 *
 * 为什么不用 `fs.rmSync(recursive)`：它是同步递归，删一个几万文件的目录时
 * 整个 Node 进程被独占，HTTP 请求和 SSE 心跳全部停摆 —— 前端感知到的就是
 * 「点了没反应」。这里改成遍历 + 逐项删除，每 YIELD_EVERY_FILES 个文件让一次
 * 事件循环，顺带把字节数回报给上层画进度条。
 *
 * 权限/占用类错误按「尽力删除」处理：继续删剩下的，最后汇总失败原因。
 */
async function rmTree(p: string, onProgress?: OpProgress): Promise<{ freed: number; error: string | null }> {
	let total = 0 // 累计释放量（返回给上层对账）
	let pending = 0 // 已删但还没上报的增量
	let error: string | null = null
	let fileCount = 0

	/** 记录第一个真实错误（ENOENT 是"已经没了"，不算错） */
	const note = (e: unknown, what: string) => {
		const err = e as NodeJS.ErrnoException
		if (err?.code === 'ENOENT') return
		if (!error) error = `${what}: ${err?.code ?? ''} ${err?.message ?? String(e)}`.replace(/\s+/g, ' ').trim()
	}

	const flush = (current: string) => {
		if (pending > 0) {
			onProgress?.(pending, current)
			pending = 0
		}
	}

	/** 删完一项后推进进度；到阈值就让出事件循环 */
	const tick = async (current: string) => {
		if (++fileCount < YIELD_EVERY_FILES) return
		fileCount = 0
		flush(current)
		await yieldTick()
	}

	const walk = async (target: string): Promise<void> => {
		let st: fs.Stats
		try {
			st = fs.lstatSync(fsPath(target))
		} catch (e) {
			note(e, `stat ${target}`)
			return
		}

		if (!st.isDirectory()) {
			const size = allocatedBytes(st)
			try {
				clearReadOnly(target, st)
				await withRetryAsync(() => fs.unlinkSync(fsPath(target)))
				total += size
				pending += size
			} catch (e) {
				note(e, `删除 ${target}`)
			}
			await tick(target)
			return
		}

		let entries: fs.Dirent[]
		try {
			entries = fs.readdirSync(fsPath(target), { withFileTypes: true })
		} catch (e) {
			note(e, `读取目录 ${target}`)
			entries = []
		}
		for (const ent of entries) await walk(path.join(target, ent.name))

		// 目录自身也占空间（元数据/分配块），计入后删掉目录本体
		const selfSize = allocatedBytes(st)
		try {
			await withRetryAsync(() => fs.rmdirSync(fsPath(target)))
			total += selfSize
			pending += selfSize
		} catch (e) {
			note(e, `删除目录 ${target}`)
		}
		await tick(target)
	}

	await walk(p)
	flush(p)
	return { freed: total, error }
}

/**
 * Windows 上可直接重试的错误码。
 *
 * 为什么需要（这是 `fs.rmSync` 内置能力，我们改成手写递归后必须自己补上）：
 *  * EPERM/EBUSY  —— 杀毒软件正在扫描、文件被别的进程短暂打开、目录被索引服务持有；
 *  * ENOTEMPTY    —— unlink 与 rmdir 在 Windows 上不是原子操作，刚删完子项后
 *                    系统的目录项刷新可能还没落地，立刻 rmdir 会报「目录非空」。
 * 这些都是一过性的，重试几乎总能成功；不重试就会留下删不掉的残留，
 * 父目录随之 rmdir 失败，整个条目被判为删除失败（比原来的 rmSync 还差）。
 */
const WIN_RETRY_CODES = ['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES', 'EMFILE', 'ENFILE']

/** Windows 上的重试次数与退避（对齐 fs.rmSync 的 maxRetries/retryDelay 默认语义） */
const WIN_MAX_RETRIES = 10
const WIN_RETRY_DELAY_MS = 100

const isRetryable = (e: unknown): boolean =>
	isWin && WIN_RETRY_CODES.includes((e as NodeJS.ErrnoException)?.code ?? '')

/**
 * Windows 只读文件删除前的处理。
 *
 * Windows 的只读属性（FILE_ATTRIBUTE_READONLY）会让 unlink 直接 EPERM，而且
 * chmod 失败时重试永远不会成功。所以先尽力去掉只读位，再删。
 * 这不是"改用户文件权限"：目标文件马上要被删掉了。
 *
 * 传入 `st` 复用调用方已经做过的 lstat —— 几万文件时多一次 syscall 是实打实的开销。
 */
const clearReadOnly = (target: string, st: fs.Stats): void => {
	if (!isWin) return
	// 0o200 = 属主写权限；没有就补上（POSIX 语义映射到 Windows 的只读属性）
	if ((st.mode & 0o200) !== 0) return
	try {
		fs.chmodSync(fsPath(target), st.mode | 0o200)
	} catch {
		// chmod 失败就交给重试；重试仍失败会记入 error
	}
}

/**
 * 彻底删除一个废纸篓条目（异步版）。
 * 返回值里的 `freed` 是实际释放的字节数，用于前端把汇总数字立即扣减。
 */
export async function purgeTrashEntryAsync(trashPath: string, onProgress?: OpProgress): Promise<FileOpResult> {
	const abs = absPath(trashPath)
	const td = trashDirFor(os.homedir())
	if (!insideDir(abs, td)) return { path: trashPath, ok: false, message: '只允许彻底删除废纸篓内条目' }

	// 让前端立刻看到「开始处理这一项」，而不是等它删完才知道
	onProgress?.(0, abs)

	try {
		const { freed, error } = await rmTree(abs, onProgress)
		// 条目已经不在磁盘上了：不管中途有没有个别文件失败，都从缓存里摘掉
		invalidateTrashSize(abs)
		if (error) return { path: trashPath, ok: false, message: `删除失败: ${error}`, freed }
		return { path: abs, ok: true, message: '已彻底删除', freed }
	} catch (e) {
		invalidateTrashSize(abs)
		return { path: trashPath, ok: false, message: `删除失败: ${(e as Error).message}` }
	}
}

/** 同步版（保留给单条调用方；内部只做一次 rmSync，不要用它删大目录） */
export function purgeTrashEntry(trashPath: string): FileOpResult {
	const abs = absPath(trashPath)
	const td = trashDirFor(os.homedir())
	if (!insideDir(abs, td)) return { path: trashPath, ok: false, message: '只允许彻底删除废纸篓内条目' }
	try {
		fs.rmSync(fsPath(abs), { recursive: true, force: true })
		invalidateTrashSize(abs)
		return { path: abs, ok: true, message: '已彻底删除' }
	} catch (e) {
		return { path: trashPath, ok: false, message: `删除失败: ${(e as Error).message}` }
	}
}

/** 在系统文件管理器里定位：Finder（macOS）/ 资源管理器（Windows）/ xdg-open（Linux） */
export function revealInFinder(p: string): FileOpResult {
	const abs = absPath(p)
	if (!fs.existsSync(fsPath(abs))) return { path: p, ok: false, message: '路径不存在' }

	if (isWin) {
		// explorer 的 /select, 必须紧跟未转义的路径，且路径含空格时由我们自己加引号；
		// windowsVerbatimArguments 关掉 Node 的参数转义，避免变成 /select,""C:\a b""
		spawnDetached(['explorer.exe', `/select,"${abs}"`], { verbatim: true })
		return { path: abs, ok: true }
	}
	if (isMac) {
		spawnDetached(['open', '-R', abs])
		return { path: abs, ok: true }
	}
	spawnDetached(['xdg-open', fs.statSync(fsPath(abs)).isDirectory() ? abs : path.dirname(abs)])
	return { path: abs, ok: true }
}
