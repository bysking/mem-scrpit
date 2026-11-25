// 文件操作：原生选择器、删除到废纸篓、还原、彻底删除、Finder 显示
//
// 安全策略：
//  * 删除一律先进废纸篓（可还原），不直接 rm；条目名里编码原路径与时间戳。
//  * 一组"绝对不允许删除"的路径，命中直接拒绝（系统目录、家目录本身、卷根）。
//  * 跨卷时 ~/.Trash 不可用（EXDEV），回退到该卷的 .Trashes/<uid>。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { FileOpResult } from '../shared/types'
import { safeEncode, trashDirFor } from './system'

const FORBIDDEN_EXACT = new Set([
	'/',
	'/System',
	'/Library',
	'/Users',
	'/private',
	'/Applications',
	'/bin',
	'/sbin',
	'/usr',
	'/etc',
	'/var',
	'/tmp',
	'/opt',
	'/cores',
	'/System/Volumes/Data',
	'/System/Volumes/Data/Users',
	'/System/Volumes/Data/Library',
	'/System/Volumes/Data/Applications',
	'/System/Volumes/Data/private',
	'/System/Volumes/Data/System',
])

const SYS_ROOT_PREFIX = ['/System/', '/bin/', '/sbin/', '/usr/', '/etc/', '/var/db/', '/private/var/db/', '/private/var/vm/']

const absPath = (p: string): string => {
	const abs = path.resolve(p)
	return abs.length > 1 ? abs.replace(/\/+$/, '') : abs
}

/** 返回拒绝原因，null 表示允许删除 */
export function guard(p: string): string | null {
	const abs = absPath(p)
	let st: fs.Stats
	try {
		st = fs.lstatSync(abs)
	} catch {
		return `路径不存在: ${abs}`
	}
	if (abs === '/') return '不能删除卷根目录'
	if (FORBIDDEN_EXACT.has(abs)) return `系统级关键目录，拒绝删除: ${abs}`
	for (const pre of SYS_ROOT_PREFIX) {
		if (abs.startsWith(pre)) return `系统目录受保护: ${abs}`
	}
	const home = path.resolve(os.homedir())
	if (abs === home) return '不能删除整个家目录'
	const homeForbidden = ['.ssh', 'Library/Keychains', 'Library/Mobile Documents', 'Library/Containers', '.Trash', 'Library/CloudStorage']
	for (const f of homeForbidden) {
		if (abs === path.join(home, f)) return `受保护的家目录项: ${abs}`
	}
	if (!st) return 'lstat 失败'
	return null
}

const runOsa = (script: string): { out: string; err: string; code: number } => {
	try {
		const r = Bun.spawnSync(['osascript', '-e', script], { stdout: 'pipe', stderr: 'pipe' })
		return { out: r.stdout?.toString() ?? '', err: r.stderr?.toString() ?? '', code: r.exitCode ?? 0 }
	} catch (e) {
		return { out: '', err: (e as Error).message, code: 1 }
	}
}

export function pickDirectory(prompt = '选择要分析的目录'): { path: string | null; cancelled: boolean; error?: string } {
	if (process.platform !== 'darwin') return { path: null, cancelled: true, error: '当前平台不支持原生选择器，请手动输入路径' }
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

export function pickFiles(prompt = '选择要分析的文件'): { paths: string[]; cancelled: boolean; error?: string } {
	if (process.platform !== 'darwin') return { paths: [], cancelled: true, error: '当前平台不支持原生选择器' }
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

const uniqueName = (dir: string, base: string): string => {
	if (!fs.existsSync(path.join(dir, base))) return base
	for (let i = 2; i < 2000; i++) {
		const c = `${base}-${i}`
		if (!fs.existsSync(path.join(dir, c))) return c
	}
	return `${base}-${Date.now()}`
}

const findMountPoint = (p: string): string => {
	let cur = p
	for (let i = 0; i < 64 && cur !== '/'; i++) {
		const parent = path.dirname(cur)
		try {
			if (fs.statSync(parent).dev !== fs.statSync(cur).dev) return cur
		} catch {
			return cur
		}
		cur = parent
	}
	return '/'
}

export function moveToTrash(p: string): FileOpResult {
	const abs = absPath(p)
	const blocked = guard(abs)
	if (blocked) return { path: p, ok: false, message: blocked }

	let st: fs.Stats
	try {
		st = fs.lstatSync(abs)
	} catch (e) {
		return { path: p, ok: false, message: (e as Error).message }
	}

	const home = path.resolve(os.homedir())
	let homeDev = st.dev
	try {
		homeDev = fs.statSync(home).dev
	} catch {
		// 保持 st.dev
	}
	let trash = trashDirFor(home)
	if (st.dev !== homeDev) {
		trash = path.join(findMountPoint(abs), '.Trashes', String(process.getuid?.() ?? 501))
	}

	try {
		if (!fs.existsSync(trash)) fs.mkdirSync(trash, { recursive: true })
	} catch (e) {
		return { path: p, ok: false, message: `无法创建废纸篓目录 ${trash}: ${(e as Error).message}` }
	}

	const target = path.join(trash, uniqueName(trash, `${path.basename(abs)}__${Date.now()}__${safeEncode(abs)}`))

	try {
		fs.renameSync(abs, target)
		return { path: abs, ok: true, target, message: '已移入废纸篓' }
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === 'EXDEV') {
			try {
				fs.cpSync(abs, target, { recursive: true, preserveTimestamps: true, force: false, errorOnExist: false })
				fs.rmSync(abs, { recursive: true, force: true })
				return { path: abs, ok: true, target, message: '跨卷：已复制到废纸篓后移除原文件' }
			} catch (e2) {
				return { path: p, ok: false, message: `跨卷移动失败: ${(e2 as Error).message}` }
			}
		}
		return { path: p, ok: false, message: `移动失败: ${(e as Error).message}` }
	}
}

const ENTRY_RE = /^(.*)__(\d+)__([A-Za-z0-9_-]+)$/

export function restoreFromTrash(trashPath: string): FileOpResult {
	const abs = absPath(trashPath)
	const td = trashDirFor(os.homedir())
	if (!abs.startsWith(td + path.sep)) return { path: trashPath, ok: false, message: '只能还原本工具移入废纸篓的条目' }

	const m = path.basename(abs).match(ENTRY_RE)
	if (!m) return { path: trashPath, ok: false, message: '条目名不含原路径信息（非本工具创建）' }
	const original = Buffer.from(m[3].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
	if (!original) return { path: trashPath, ok: false, message: '原路径解码失败' }

	try {
		fs.mkdirSync(path.dirname(original), { recursive: true })
		const target = fs.existsSync(original) ? `${original}.restored-${Date.now()}` : original
		fs.renameSync(abs, target)
		return { path: trashPath, ok: true, target, message: `已还原到 ${target}` }
	} catch (e) {
		return { path: trashPath, ok: false, message: `还原失败: ${(e as Error).message}` }
	}
}

export function purgeTrashEntry(trashPath: string): FileOpResult {
	const abs = absPath(trashPath)
	const td = trashDirFor(os.homedir())
	if (!abs.startsWith(td + path.sep)) return { path: trashPath, ok: false, message: '只允许彻底删除废纸篓内条目' }
	try {
		fs.rmSync(abs, { recursive: true, force: true })
		return { path: abs, ok: true, message: '已彻底删除' }
	} catch (e) {
		return { path: trashPath, ok: false, message: `删除失败: ${(e as Error).message}` }
	}
}

export function revealInFinder(p: string): FileOpResult {
	const abs = absPath(p)
	try {
		if (!fs.existsSync(abs)) return { path: p, ok: false, message: '路径不存在' }
		Bun.spawnSync(['open', '-R', abs], { stdout: 'pipe', stderr: 'pipe' })
		return { path: abs, ok: true }
	} catch (e) {
		return { path: p, ok: false, message: (e as Error).message }
	}
}
