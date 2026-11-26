// 系统信息：卷容量、内存、占用最高的进程、APFS 本地快照(macOS)、废纸篓/回收站
//
// 平台差异：
//  * macOS：df / sysctl / vm_stat / ps / tmutil，废纸篓在 ~/.Trash
//  * Windows：PowerShell + CIM（wmic 在 Win11 24H2 已被移除，不能用），
//    废纸篓为本工具自管理目录 %LOCALAPPDATA%\DiskSweeper\Trash
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ProcessInfo, SysInfo, TrashEntry, VolumeInfo } from '../shared/types'
import { allocatedBytes } from '../shared/fs-size'
import { run } from './runtime'

const isWin = process.platform === 'win32'
const isMac = process.platform === 'darwin'

const sh = (cmd: string[]): string => run(cmd)

/** PowerShell 命令（Windows 专用；不可用时返回空串，由调用方兜底） */
const ps = (script: string): string =>
	sh(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script])

/** macOS 上 "系统数据" 基本都落在数据卷，统计以它为准 */
export const dataRoot = (): string => (fs.existsSync('/System/Volumes/Data') ? '/System/Volumes/Data' : '/')

export function readVolumes(): VolumeInfo[] {
	if (isWin) return readWindowsVolumes()

	const out: VolumeInfo[] = []
	const raw = sh(['df', '-k', '-P', '/', dataRoot()])
	for (const line of raw.split('\n').slice(1)) {
		const cols = line.trim().split(/\s+/)
		if (cols.length < 6) continue
		const total = Number(cols[1]) * 1024
		if (!total) continue
		out.push({
			mount: cols[5],
			total,
			used: Number(cols[2]) * 1024,
			free: Number(cols[3]) * 1024,
		})
	}
	return out
}

/** Windows：只列本地固定磁盘（DriveType=3），网络盘/光驱不参与统计 */
function readWindowsVolumes(): VolumeInfo[] {
	const out: VolumeInfo[] = []
	const raw = ps(
		'Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | ForEach-Object { "$($_.DeviceID)|$($_.Size)|$($_.FreeSpace)" }',
	)
	for (const line of raw.split(/\r?\n/)) {
		const m = line.trim().match(/^([A-Za-z]:)\|(\d+)\|(\d+)$/)
		if (!m) continue
		const total = Number(m[2])
		const free = Number(m[3])
		if (!total) continue
		out.push({ mount: `${m[1]}\\`, total, used: total - free, free })
	}
	if (out.length > 0) return out

	// PowerShell 不可用时的兜底：至少给出系统盘（statfs 是 Node 18.15+ 原生能力）
	try {
		const drive = `${process.env.SystemDrive ?? 'C:'}\\`
		const st = fs.statfsSync(drive)
		const bsize = Number(st.bsize)
		const total = Number(st.blocks) * bsize
		const free = Number(st.bavail) * bsize
		if (total > 0) out.push({ mount: drive, total, used: total - free, free })
	} catch {
		// 忽略：拿不到就返回空列表
	}
	return out
}

export function readMemory(): SysInfo['memory'] {
	if (isWin) return readWindowsMemory()

	const total = Number(sh(['sysctl', '-n', 'hw.memsize']).trim() || 0)
	const vm = sh(['vm_stat'])
	const pageSize = Number(vm.match(/page size of (\d+)/)?.[1] ?? 4096)
	const num = (label: string): number => {
		const m = vm.match(new RegExp(`${label}:\\s+(\\d+)\\.`))
		return m ? Number(m[1]) * pageSize : 0
	}
	const free = num('Pages free')
	const wired = num('Pages wired down')
	const compressed = num('Pages occupied by compressor')
	const active = num('Pages active')
	const inactive = num('Pages inactive')
	const speculative = num('Pages speculative')

	const swapUsed = Number(sh(['sysctl', '-n', 'vm.swapusage']).match(/used = ([\d.]+)M/)?.[1] ?? 0) * 1024 * 1024
	const appMemory = active + speculative + wired + compressed

	return { total, used: total - free - inactive, free, appMemory, wired, compressed, swapUsed }
}

/**
 * Windows 内存口径：
 *  * 物理内存用 os.totalmem / os.freemem（等价于任务管理器里的"可用"）
 *  * Windows 没有 macOS 的 wired / compressed 概念，置 0（前端按平台隐藏这两项）
 *  * 交换区 = 虚拟内存占用超出物理占用的部分（即分页文件实际用量）
 */
function readWindowsMemory(): SysInfo['memory'] {
	const total = os.totalmem()
	const free = os.freemem()
	const used = Math.max(0, total - free)

	let swapUsed = 0
	const raw = ps(
		'$o = Get-CimInstance Win32_OperatingSystem; "$($o.TotalVisibleMemorySize)|$($o.FreePhysicalMemory)|$($o.TotalVirtualMemorySize)|$($o.FreeVirtualMemory)"',
	)
	const m = raw.trim().match(/^(\d+)\|(\d+)\|(\d+)\|(\d+)$/)
	if (m) {
		const totalVirt = Number(m[3]) * 1024
		const freeVirt = Number(m[4]) * 1024
		swapUsed = Math.max(0, totalVirt - freeVirt - used)
	}

	return { total, used, free, appMemory: used, wired: 0, compressed: 0, swapUsed }
}

export function readTopProcesses(limit = 12): ProcessInfo[] {
	const items: ProcessInfo[] = []

	if (isWin) {
		// WorkingSet64 即任务管理器里的"内存（专用工作集）"，与 macOS 的 RSS 口径接近
		const raw = ps(
			`Get-Process | Sort-Object -Property WorkingSet64 -Descending | Select-Object -First ${limit * 2} | ForEach-Object { "$($_.Id)|$($_.WorkingSet64)|$($_.ProcessName)" }`,
		)
		for (const line of raw.split(/\r?\n/)) {
			const m = line.trim().match(/^(\d+)\|(\d+)\|(.+)$/)
			if (!m) continue
			const rss = Number(m[2])
			if (!rss) continue
			items.push({ pid: Number(m[1]), rss, name: m[3].trim() })
		}
		items.sort((a, b) => b.rss - a.rss)
		return items.slice(0, limit)
	}

	const raw = sh(['ps', '-axo', 'pid=,rss=,comm='])
	for (const line of raw.split('\n')) {
		const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)
		if (!m) continue
		const rss = Number(m[2]) * 1024
		if (!rss) continue
		items.push({ pid: Number(m[1]), rss, name: path.basename(m[3].trim()) })
	}
	items.sort((a, b) => b.rss - a.rss)
	return items.slice(0, limit)
}

export function readSnapshots(): string[] {
	// APFS 本地快照是 macOS 独有的概念，其它平台返回空
	if (!isMac) return []
	const raw = sh(['tmutil', 'listlocalsnapshots', '/'])
	return raw
		.split('\n')
		.map((l) => l.trim())
		.filter((l) => l.startsWith('com.apple.'))
}

/** 分配大小（du 口径）；Windows 拿不到可信分配块时退化为文件逻辑大小，见 shared/fs-size.ts */
export function duSize(p: string, depth = 0): number {
	if (depth > 64) return 0
	let st: fs.Stats
	try {
		st = fs.lstatSync(p)
	} catch {
		return 0
	}
	const self = allocatedBytes(st)
	if (!st.isDirectory()) return self
	let entries: fs.Dirent[]
	try {
		entries = fs.readdirSync(p, { withFileTypes: true })
	} catch {
		return self
	}
	let total = 0
	for (const ent of entries) total += duSize(path.join(p, ent.name), depth + 1)
	return total
}

/**
 * 本工具自管理的废纸篓目录。
 *  * macOS：~/.Trash（系统废纸篓，条目名编码了原路径，可在 Finder 里看到）
 *  * Windows：%LOCALAPPDATA%\DiskSweeper\Trash（不进系统回收站，面板里可列出/还原）
 */
export const trashDirFor = (home: string): string =>
	isWin
		? path.join(process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'), 'DiskSweeper', 'Trash')
		: path.join(home, '.Trash')

export const safeEncode = (s: string): string =>
	Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

const ENTRY_RE = /^(.*)__(\d+)__([A-Za-z0-9_-]+)$/

const decodePath = (s: string): string => {
	try {
		return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
	} catch {
		return ''
	}
}

export function listTrash(trashDir: string, limit = 200): TrashEntry[] {
	let entries: fs.Dirent[]
	try {
		entries = fs.readdirSync(trashDir, { withFileTypes: true })
	} catch {
		return []
	}
	const out: TrashEntry[] = []
	for (const ent of entries) {
		if (ent.name === '.DS_Store' || ent.name === 'desktop.ini') continue
		if (out.length >= limit) break
		const full = path.join(trashDir, ent.name)
		const m = ent.name.match(ENTRY_RE)
		out.push({
			id: ent.name,
			originalPath: m ? decodePath(m[3]) : '',
			trashPath: full,
			size: duSize(full),
			isDir: ent.isDirectory(),
			trashedAt: m ? Number(m[2]) : 0,
		})
	}
	return out.sort((a, b) => b.trashedAt - a.trashedAt)
}

export function collectSysInfo(): SysInfo {
	const home = os.homedir()
	const td = trashDirFor(home)
	const trash = listTrash(td)

	return {
		home,
		hostname: os.hostname(),
		platform: `${os.platform()} ${os.release()} ${os.arch()}`,
		cpuCount: os.cpus().length,
		volumes: readVolumes(),
		memory: readMemory(),
		topProcesses: readTopProcesses(12),
		snapshots: readSnapshots(),
		trashDir: td,
		trashSize: trash.reduce((s, e) => s + e.size, 0),
		trashCount: trash.length,
	}
}
