import React from 'react'

/**
 * 记住并恢复 antd Table 内部滚动容器（.ant-table-body）的位置。
 *
 * 删除条目后数据变短，浏览器会把 scrollTop 夹到新的最大值，位置就"跳"了；
 * 切换全屏、改分页尺寸时 antd 自己也会重置滚动。这里在数据/布局变化后手动回填。
 *
 * 注意：滚动监听要挂在当前容器上，容器在数据变化后可能被 antd 重建，
 * 所以每次 deps 变化都重新绑定。
 *
 * @param wrapRef   包住 Table 的元素
 * @param dataKey   数据标识（如行数）：变化后恢复位置
 * @param layoutKey 布局标识（全屏开关、每页条数）：变化后重新绑定并恢复
 */
export function useTableScrollMemory(
	wrapRef: React.RefObject<HTMLElement | null>,
	dataKey: unknown,
	layoutKey?: unknown,
) {
	const saved = React.useRef(0)
	const mounted = React.useRef(false)

	const getEl = React.useCallback(
		(): HTMLElement | null => wrapRef.current?.querySelector<HTMLElement>('.ant-table-body') ?? null,
		[wrapRef],
	)

	// 监听滚动，记录最新位置
	React.useEffect(() => {
		const el = getEl()
		if (!el) return
		const onScroll = () => {
			saved.current = el.scrollTop
		}
		el.addEventListener('scroll', onScroll, { passive: true })
		return () => el.removeEventListener('scroll', onScroll)
	}, [getEl, layoutKey, dataKey])

	// 布局或数据变化后回填：commit 阶段一次 + 下一帧一次（避免被 antd 重排覆盖）
	React.useLayoutEffect(() => {
		if (!mounted.current) {
			mounted.current = true
			return
		}
		const restore = () => {
			const el = getEl()
			if (el && saved.current > 0) el.scrollTop = saved.current
		}
		restore()
		const raf = requestAnimationFrame(restore)
		const t = setTimeout(restore, 120)
		return () => {
			cancelAnimationFrame(raf)
			clearTimeout(t)
		}
	}, [getEl, dataKey, layoutKey])
}
