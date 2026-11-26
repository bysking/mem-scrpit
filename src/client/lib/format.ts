export const humanSize = (b: number, digits = 2): string => {
	if (!Number.isFinite(b) || b <= 0) return '0 B'
	const units = ['B', 'KB', 'MB', 'GB', 'TB']
	let i = 0
	let v = b
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024
		i++
	}
	return `${v.toFixed(i === 0 ? 0 : digits)} ${units[i]}`
}

/** 表格里用的紧凑写法 */
export const compactSize = (b: number): string => humanSize(b, 1)

export const humanCount = (n: number): string => (n ?? 0).toLocaleString('zh-CN')

export const humanDuration = (ms: number): string => {
	if (ms < 1000) return `${Math.round(ms)} ms`
	const s = ms / 1000
	if (s < 60) return `${s.toFixed(1)} s`
	const m = Math.floor(s / 60)
	return `${m} 分 ${Math.round(s - m * 60)} 秒`
}

export const shortPath = (p: string, max = 72): string => {
	if (p.length <= max) return p
	return `…${p.slice(-(max - 1))}`
}

/**
 * 去掉路径末尾的分隔符，但保留盘根（"C:\" 不能变成 "C:"，那是相对路径）。
 * 同时兼容 / 与 \ 两种分隔符。
 */
export const trimPath = (p: string): string => {
	const v = p.trim()
	if (/^[A-Za-z]:[\\/]?$/.test(v)) return `${v.slice(0, 2)}\\`
	const trimmed = v.replace(/[\\/]+$/, '')
	return trimmed || v
}

/** 把绝对路径压成 ~ 开头，表格更清爽（Windows 下大小写不敏感） */
export const tildify = (p: string, home: string): string => {
	if (!home) return p
	const ci = /^[A-Za-z]:/.test(home) || home.includes('\\')
	const [a, b] = ci ? [p.toLowerCase(), home.toLowerCase()] : [p, home]
	if (a === b) return '~'
	if (a.startsWith(b + '/') || a.startsWith(`${b}\\`)) return `~${p.slice(home.length)}`
	return p
}

/**
 * 表格滚动区高度。
 * 普通模式：扣掉上方系统概览/扫描控制/进度卡的高度；全屏模式：只扣卡片标题栏。
 */
export const tableBodyHeight = (maximized: boolean | undefined, extraOffset = 0): string => {
	const base = maximized ? 150 : 520
	return `max(220px, calc(100vh - ${base + extraOffset}px))`
}

