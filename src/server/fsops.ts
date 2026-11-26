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
import { checkProtected } from './protect'
import { runFull, spawnDetached } from './runtime'
import { safeEncode, trashDirFor } from './system'

const isWin = process.platform === 'win32'
const isMac = process.platform === 'darwin'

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

export function purgeTrashEntry(trashPath: string): FileOpResult {
	const abs = absPath(trashPath)
	const td = trashDirFor(os.homedir())
	if (!insideDir(abs, td)) return { path: trashPath, ok: false, message: '只允许彻底删除废纸篓内条目' }
	try {
		fs.rmSync(fsPath(abs), { recursive: true, force: true })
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
