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

/** 把绝对路径压成 ~ 开头，表格更清爽 */
export const tildify = (p: string, home: string): string => {
	if (!home) return p
	if (p === home) return '~'
	if (p.startsWith(home + '/')) return `~${p.slice(home.length)}`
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

