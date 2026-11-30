import React from 'react'

/**
 * antd Table 的滚动容器有**两种**，选错就静默失效：
 *
 *  - 普通表格：`scroll.y` 存在时 body 被包在 `.ant-table-body`（overflow: auto）里。
 *  - 虚拟表格（`virtual`）：antd 走 `components.body` 渲染函数分支
 *    （@rc-component/table/es/Table.js:484），**不会生成 `.ant-table-body`**；
 *    真正的滚动容器是 rc-virtual-list 的 `.ant-table-tbody-virtual-holder`。
 *    它 `overflow: hidden`，但仍可编程设置 scrollTop —— rc-virtual-list 的
 *    onFallbackScroll 会把位置同步回自己的 offsetTop，顺序不会错乱。
 *
 * 所以这里按优先级找容器，两个都试一遍。
 */
const SCROLLER_SELECTORS = ['.ant-table-tbody-virtual-holder', '.ant-table-body'] as const

/**
 * 记住并恢复 antd Table 滚动容器的位置。
 *
 * 删除条目后数据变短，浏览器会把 scrollTop 夹到新的最大值，位置就"跳"了；
 * 切换全屏、改分页尺寸、视口高度变化时 antd 自己也会重置滚动。这里在数据/布局变化后手动回填。
 *
 * 注意：滚动监听要挂在当前容器上，容器在数据变化后可能被 antd 重建（虚拟滚动尤其如此），
 * 所以每次 deps 变化都重新绑定。
 *
 * @param wrapRef   包住 Table 的元素
 * @param dataKey   数据标识（如行数）：变化后恢复位置
 * @param layoutKey 布局标识（全屏开关、可视高度）：变化后重新绑定并恢复
 */
export function useTableScrollMemory(
	wrapRef: React.RefObject<HTMLElement | null>,
	dataKey: unknown,
	layoutKey?: unknown,
) {
	const saved = React.useRef(0)
	const mounted = React.useRef(false)

	const getEl = React.useCallback(
		(): HTMLElement | null => {
			const root = wrapRef.current
			if (!root) return null
			for (const sel of SCROLLER_SELECTORS) {
				const el = root.querySelector<HTMLElement>(sel)
				if (el) return el
			}
			return null
		},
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

	// 布局或数据变化后回填：commit 阶段一次 + 下一帧一次 + 120ms 一次
	// （虚拟滚动的容器可能在后续帧才完成高度测量，只回填一次会被它自己的测量覆盖掉）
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
