// 系统信息：卷容量、内存、占用最高的进程、APFS 本地快照、废纸篓
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ProcessInfo, SysInfo, TrashEntry, VolumeInfo } from '../shared/types'

const sh = (cmd: string[]): string => {
	try {
		const r = Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe' })
		return r.stdout?.toString() ?? ''
	} catch {
		return ''
	}
}

/** macOS 上 "系统数据" 基本都落在数据卷，统计以它为准 */
export const dataRoot = (): string => (fs.existsSync('/System/Volumes/Data') ? '/System/Volumes/Data' : '/')

export function readVolumes(): VolumeInfo[] {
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

export function readMemory(): SysInfo['memory'] {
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

export function readTopProcesses(limit = 12): ProcessInfo[] {
	const raw = sh(['ps', '-axo', 'pid=,rss=,comm='])
	const items: ProcessInfo[] = []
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
	const raw = sh(['tmutil', 'listlocalsnapshots', '/'])
	return raw
		.split('\n')
		.map((l) => l.trim())
		.filter((l) => l.startsWith('com.apple.'))
}

/** 分配大小（du 口径） */
export function duSize(p: string, depth = 0): number {
	if (depth > 64) return 0
	let st: fs.Stats
	try {
		st = fs.lstatSync(p)
	} catch {
		return 0
	}
	const blocks = Number(st.blocks ?? 0)
	const self = blocks > 0 ? blocks * 512 : Number(st.size ?? 0)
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

export const trashDirFor = (home: string): string => path.join(home, '.Trash')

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
		if (ent.name === '.DS_Store') continue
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
