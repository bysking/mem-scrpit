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

/**
 * Windows MAX_PATH（260）规避：超长的绝对路径补 \\?\ 前缀（只用于 fs 调用）。
 * 与 fsops.ts 里的 fsPath 同义；这里独立定义，避免两个模块互相 import 造成环。
 */
const winPath = (p: string): string => {
	if (!isWin || p.startsWith('\\\\?\\') || p.length < 240) return p
	return p.startsWith('\\\\') ? `\\\\?\\UNC\\${p.slice(2)}` : `\\\\?\\${p}`
}

/** 分配大小（du 口径）；Windows 拿不到可信分配块时退化为文件逻辑大小，见 shared/fs-size.ts */
export function duSize(p: string, depth = 0): number {
	if (depth > 64) return 0
	let st: fs.Stats
	try {
		st = fs.lstatSync(winPath(p))
	} catch {
		return 0
	}
	const self = allocatedBytes(st)
	if (!st.isDirectory()) return self
	let entries: fs.Dirent[]
	try {
		entries = fs.readdirSync(winPath(p), { withFileTypes: true })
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

/**
 * 废纸篓条目大小的缓存。
 *
 * 为什么需要：`listTrash` 之前对每个条目做一次递归 duSize，几百个条目里有几个
 * 大目录就是几秒到几十秒的同步阻塞 —— 页面刷新一次废纸篓要卡很久，
 * 用户看到的现象就是「数字没更新 / 更新太慢」。
 * 现在：命中缓存立即返回；未命中先给 -1（前端显示「计算中」），
 * 后台用 setImmediate 逐条补算，算完通过回调通知上层重新推送。
 *
 * key = 条目绝对路径，value 里带 ino+size+blocks 指纹，文件被改过就自动失效。
 */
type SizeCacheItem = { size: number; mtimeMs: number; ino: number; size_: number; blocks: number; isDir: boolean }
const sizeCache = new Map<string, SizeCacheItem>()
/** 正在后台补算的条目，避免重复排队 */
const sizePending = new Map<string, { onSize?: (entry: TrashEntry) => void }>()
/** 后台补算每轮最多处理多少条，避免一次把主线程占满 */
const SIZE_WARM_BATCH = 4

/** 一条路径的 stat 指纹；拿不到就返回 null */
const statKey = (full: string): SizeCacheItem | null => {
	try {
		const st = fs.lstatSync(winPath(full))
		return {
			size: -1,
			mtimeMs: st.mtimeMs,
			ino: st.ino,
			size_: st.size,
			blocks: Number(st.blocks ?? 0),
			isDir: st.isDirectory(),
		}
	} catch {
		return null
	}
}

const sameStat = (a: SizeCacheItem, b: SizeCacheItem): boolean =>
	a.mtimeMs === b.mtimeMs && a.ino === b.ino && a.size_ === b.size_ && a.blocks === b.blocks

/** 清掉某个条目的大小缓存（删除/还原后调用，避免下次读到旧值） */
export const invalidateTrashSize = (trashPath: string): void => {
	sizeCache.delete(trashPath)
}

/**
 * 只读内存缓存里的条目大小，命中且非占位值才返回，否则 0。
 * 给批量操作的进度条分母用：绝不能为了拿分母再去 readdir / du。
 */
export const getCachedTrashSize = (trashPath: string): number => {
	const hit = sizeCache.get(trashPath)
	return hit && hit.size > 0 ? hit.size : 0
}

/**
 * 列废纸篓条目。
 *
 * `size` 语义：>=0 是缓存命中或极小条目当场算出的真实值；-1 表示「已知未算完」，
 * 调用方（前端）据此显示「计算中」。 `onSize` 在后台补算完成后回调，
 * 上层可以据此推送 `trashChanged` 让列表刷新。
 *
 * @param limit    最多列出多少条
 * @param opts.warm 是否允许后台补算大小（API 首次请求时传 true）
 * @param opts.onSize 单条大小算完时回调
 */
export function listTrash(
	trashDir: string,
	limit = 200,
	opts: { warm?: boolean; onSize?: (entry: TrashEntry) => void } = {},
): TrashEntry[] {
	let entries: fs.Dirent[]
	try {
		entries = fs.readdirSync(winPath(trashDir), { withFileTypes: true })
	} catch {
		return []
	}
	const out: TrashEntry[] = []
	const needWarm: string[] = []

	for (const ent of entries) {
		if (ent.name === '.DS_Store' || ent.name === 'desktop.ini') continue
		if (out.length >= limit) break
		const full = path.join(trashDir, ent.name)
		const m = ent.name.match(ENTRY_RE)

		// 缓存命中判定：stat 指纹一致才认，否则视为脏值
		const fingerprint = statKey(full)
		const cached = sizeCache.get(full)
		let size = -1
		let sizeKnown = false
		if (fingerprint && cached && sameStat(cached, fingerprint)) {
			size = cached.size
			// cached.size 为 -1 说明上次也是排队中的占位，仍需补算
			sizeKnown = size >= 0
		}

		const entry: TrashEntry = {
			id: ent.name,
			originalPath: m ? decodePath(m[3]) : '',
			trashPath: full,
			size,
			sizeKnown,
			isDir: ent.isDirectory(),
			trashedAt: m ? Number(m[2]) : 0,
		}
		out.push(entry)
		if (!sizeKnown) needWarm.push(full)
	}

	if (opts.warm && needWarm.length > 0) scheduleWarm(needWarm, opts.onSize)

	return out.sort((a, b) => b.trashedAt - a.trashedAt)
}

/** 后台补算条目大小：每批 SIZE_WARM_BATCH 条，用 setImmediate 让出主线程 */
function scheduleWarm(paths: string[], onSize?: (entry: TrashEntry) => void): void {
	for (const p of paths) {
		// 已在队列里的条目沿用最新的回调（同一批请求的回调通常是同一个）
		sizePending.set(p, { onSize: onSize ?? sizePending.get(p)?.onSize })
	}
	if (sizePending.size === 0) return

	const tick = (): void => {
		const batch: Array<[string, { onSize?: (entry: TrashEntry) => void }]> = []
		for (const kv of sizePending) {
			batch.push(kv)
			if (batch.length >= SIZE_WARM_BATCH) break
		}
		if (batch.length === 0) return

		for (const [p, task] of batch) {
			sizePending.delete(p)
		 // 条目可能已被删除：算不到就跳过，不要写脏缓存
			let fp = statKey(p)
			if (!fp) {
				sizeCache.delete(p)
				continue
			}
			let size = 0
			try {
				size = duSize(p)
			} catch {
				size = 0
			}
			// 目录可能边删边算，算完再取一次指纹；两次不一致就按最新的一次入缓存但仍回调
			fp = { ...fp, size }
			sizeCache.set(p, fp)

			const m = path.basename(p).match(ENTRY_RE)
			task.onSize?.({
				id: path.basename(p),
				originalPath: m ? decodePath(m[3]) : '',
				trashPath: p,
				size,
				sizeKnown: true,
				isDir: fp.isDir,
				trashedAt: m ? Number(m[2]) : 0,
			})
		}

		if (sizePending.size > 0) setImmediate(tick)
	}
	setImmediate(tick)
}

export function collectSysInfo(): SysInfo {
	const home = os.homedir()
	const td = trashDirFor(home)
	// 注意：这里不传 warm，避免「打开页面/点刷新系统信息」时顺手触发全量 du；
	// 大小由 /api/trash 那条路径异步补算。trashSize 只累加已知值。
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
		trashSize: trash.reduce((s, e) => s + Math.max(0, e.size), 0),
		trashCount: trash.length,
	}
}
