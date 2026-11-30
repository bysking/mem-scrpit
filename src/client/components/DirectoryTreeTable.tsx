import React from 'react'
import { Table, Tag, Tooltip, Progress, Typography, Space } from 'antd'
import { FolderFilled, FileFilled, SafetyCertificateFilled } from '@ant-design/icons'
import type { TreeNodeData } from '../../shared/types'
import { compactSize, humanCount, tildify } from '../lib/format'
import { useTableScrollMemory } from '../lib/useTableScroll'

type Row = TreeNodeData & { key: string; isFile: boolean }

type Props = {
	roots: TreeNodeData[]
	home: string
	/** 每次新扫描变化一次；只有它变了才重置展开状态，删除单项不重置 */
	scanId: string
	selectedKeys: React.Key[]
	onSelect: (keys: React.Key[], rows: Row[]) => void
	rootTotal: number
	maximized?: boolean
}

/**
 * 列宽必须是数字。
 * antd 虚拟表格（`virtual`）按 columnsOffset 累加宽高计算每格 flex-basis，
 * 百分比/未设置宽度的列会被算成 0px 直接塌掉（@rc-component/table/es/VirtualTable/VirtualCell.js）。
 *
 * 选择列宽必须显式给：不给的话 useWidthColumns 会把它当成弹性列，
 * 把「容器宽 - 其余列宽」的剩余空间全部分给它 —— 实测 1246px 宽的容器里
 * 选择列被拉成 256px，复选框和展开箭头之间空出一大块。
 */
const SELECTION_W = 32
const COL = { name: 360, size: 210, files: 100, path: 320 } as const
const SCROLL_X = SELECTION_W + COL.name + COL.size + COL.files + COL.path

/** 按路径生成稳定 key；叶子文件节点没有 children 且 dirs=0 */
const toRows = (nodes: TreeNodeData[], parentKey = ''): Row[] =>
	nodes.map((n) => {
		const key = parentKey ? `${parentKey}/${n.name}` : n.name
		const isFile = (n.children?.length ?? 0) === 0 && (n.dirs ?? 0) === 0
		const row: Row = { ...n, key, isFile }
		if (n.children?.length) row.children = toRows(n.children, key)
		else delete (row as { children?: unknown }).children
		return row
	})

/** 收集前 n 层的 key，用于新扫描自动展开 */
const collectTopKeys = (rows: Row[], depth: number, out: string[] = []): string[] => {
	if (depth <= 0) return out
	for (const r of rows) {
		if (r.isFile) continue
		out.push(r.key)
		if (r.children?.length) collectTopKeys(r.children as Row[], depth - 1, out)
	}
	return out
}

/** 大小条：相对根总量画一个迷你占比条 */
const SizeBar: React.FC<{ size: number; total: number }> = ({ size, total }) => {
	const pct = total > 0 ? (size / total) * 100 : 0
	return (
		<div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'flex-end' }}>
			<div style={{ width: 84, flex: 'none' }}>
				<Progress
					percent={Math.min(100, pct)}
					size="small"
					showInfo={false}
					strokeColor={pct > 50 ? '#ff7875' : pct > 20 ? '#ffc53d' : '#4c9aff'}
					railColor="rgba(255,255,255,0.06)"
				/>
			</div>
			<Typography.Text strong style={{ minWidth: 78, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
				{compactSize(size)}
			</Typography.Text>
		</div>
	)
}


/**
 * 客户端保护判定（仅用于 UI 提示，真正的拦截在服务端）。
 * 与服务端 protect.ts 保持同源思路：归一化 + 边界匹配，但只覆盖最常见的几类。
 */
const isLikelyProtected = (p: string, home: string): string | null => {
	const s = p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
	const root = s.length <= 1 || /^[a-z]:$/.test(s)
	if (root) return '卷根目录'
	const sysPrefix = [
		'/system', '/usr/bin', '/usr/sbin', '/usr/lib', '/usr/libexec', '/usr/share',
		'/bin', '/sbin', '/private/etc', '/private/var/db', '/private/var/vm',
		'/library/extensions', '/library/apple',
		'/windows', '/program files', '/program files (x86)', '/programdata',
		'/recovery', '/boot', '/efi', '/system volume information', '/$recycle.bin',
	]
	const bare = s.replace(/^[a-z]:/, '')
	for (const pre of sysPrefix) {
		if (bare === pre || bare.startsWith(pre + '/')) return '系统目录'
	}
	const exact = ['/system', '/library', '/applications', '/users', '/private', '/usr', '/volumes', '/windows']
	if (exact.includes(bare)) return '系统级目录'
	if (home) {
		const h = home.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
		if (s === h) return '家目录'
		if (s === h + '/library') return '整个 ~/Library'
		for (const f of ['library/keychains', 'library/containers', 'library/mobile documents', '.ssh', 'appdata', 'appdata/local', 'appdata/roaming']) {
			if (s === h + '/' + f) return '用户关键目录'
		}
	}
	return null
}

/**
 * 列定义工厂。只在 home / rootTotal 变化时重建，避免每次 render 换新 render 函数引用
 * （@rc-component/table 的 useCellRender 靠 deps 引用做 memo，函数一换所有可见行全量重渲）。
 * 内部带一份 path → 保护原因 的缓存，避免同一个 path 每次渲染都重新归一化字符串并遍历前缀表。
 */
const columns = (home: string, total: number) => {
	const protectCache = new Map<string, string | null>()

	return [
		{
			title: '名称',
			dataIndex: 'name',
			width: COL.name,
			render: (_: unknown, row: Row) => (
				/*
				 * 名称单元格里，antd 会先把「缩进 span + 展开箭头」塞进来（appendNode），
				 * 再追加这里渲染的内容。三者原来靠 float:left + inline-flex 混排，
				 * 一旦缩进 + 箭头 + 名字超出内宽，名字就被挤到箭头下面（换行）。
				 * styles/tree-table.css 把这一格改成 flex，这里给出的 .dir-tree-name
				 * 是占满剩余宽度的容器（flex: 1 1 auto; min-width: 0），
				 * 文字靠 Typography 的 ellipsis 在同一行内省略。
				 */
				<div className="dir-tree-name">
					<Space size={6} style={{ maxWidth: '100%' }} wrap={false}>
						{row.isFile ? (
							<FileFilled style={{ color: '#6b7785', fontSize: 12 }} />
						) : (
							<FolderFilled style={{ color: '#4c9aff', fontSize: 12 }} />
						)}
						<Tooltip title={row.path} mouseEnterDelay={0.8}>
							<Typography.Text ellipsis style={{ maxWidth: 260 }}>
								{row.name}
							</Typography.Text>
						</Tooltip>
						{row.isFile && (
							<Tag variant="filled" style={{ fontSize: 10, lineHeight: '16px', margin: 0, flex: 'none' }}>
								文件
							</Tag>
						)}
						{(() => {
							let why = protectCache.get(row.path)
							if (why === undefined) {
								why = isLikelyProtected(row.path, home)
								protectCache.set(row.path, why)
							}
							if (!why) return null
							return (
								<Tooltip title={`${why}：系统级保护，删除会被拒绝`}>
									<Tag variant="filled" color="gold" icon={<SafetyCertificateFilled />} style={{ fontSize: 10, lineHeight: '16px', margin: 0, flex: 'none' }}>
										受保护
									</Tag>
								</Tooltip>
							)
						})()}
					</Space>
				</div>
			),
		},
		{
			title: '占用（相对根目录）',
			dataIndex: 'size',
			width: COL.size,
			sorter: (a: Row, b: Row) => a.size - b.size,
			render: (size: number) => <SizeBar size={size} total={total} />,
		},
		{
			title: '文件数',
			dataIndex: 'files',
			width: COL.files,
			sorter: (a: Row, b: Row) => a.files - b.files,
			render: (n: number, row: Row) =>
				row.isFile ? (
					<Typography.Text type="secondary">—</Typography.Text>
				) : (
					<Typography.Text style={{ fontVariantNumeric: 'tabular-nums' }}>{humanCount(n)}</Typography.Text>
				),
		},
		{
			title: '路径',
			dataIndex: 'path',
			ellipsis: true,
			width: COL.path,
			render: (p: string) => (
				<Tooltip title={p} mouseEnterDelay={0.5}>
					<Typography.Text type="secondary" style={{ fontSize: 12 }}>
						{tildify(p, home)}
					</Typography.Text>
				</Tooltip>
			),
		},
	]
}

/**
 * 表格可视区高度（数字）。
 * 虚拟滚动要求 `scroll.y` 是 number（antd 把它直接作为 rc-virtual-list 的 height，
 * 传字符串会 warn 并退化），所以这里用 window.innerHeight 现算，
 * 基准值与 format.ts 的 tableBodyHeight 保持一致（普通 520 / 全屏 150）。
 */
function useBodyHeight(maximized: boolean | undefined, extraOffset: number): number {
	const [vh, setVh] = React.useState(() => window.innerHeight)
	React.useEffect(() => {
		const onResize = () => setVh(window.innerHeight)
		window.addEventListener('resize', onResize)
		return () => window.removeEventListener('resize', onResize)
	}, [])
	return Math.max(220, vh - (maximized ? 150 : 520) - extraOffset)
}

const DirectoryTreeTable: React.FC<Props> = ({ roots, home, scanId, selectedKeys, onSelect, rootTotal, maximized }) => {
	const rows = React.useMemo(() => toRows(roots), [roots])
	const cols = React.useMemo(() => columns(home, rootTotal), [home, rootTotal])
	const [expanded, setExpanded] = React.useState<React.Key[]>([])

	// 只在「新一次扫描」时重置展开状态。
	// 之前依赖 rows 的话，删掉一个条目就会把展开收起，滚动位置也跟着跳。
	// 用 ref 读最新的 rows，这样删除后不必为一个只在新扫描时用到的值重跑整棵树。
	const rowsRef = React.useRef(rows)
	rowsRef.current = rows
	React.useEffect(() => {
		setExpanded(collectTopKeys(rowsRef.current, 2))
	}, [scanId])

	const wrapRef = React.useRef<HTMLDivElement>(null)
	// 删除后行数变化 + 全屏切换 + 视口高度变化，三种情况下都要把滚动位置接回去
	const bodyHeight = useBodyHeight(maximized, selectedKeys.length > 0 ? 40 : 0)
	useTableScrollMemory(wrapRef, rows.length, `${maximized}-${bodyHeight}`)

	return (
		<div ref={wrapRef}>
			<Table<Row>
				size="small"
				bordered={false}
				rowKey="key"
				columns={cols}
				dataSource={rows}
				className="dir-tree-table"
				/*
				 * virtual：只渲染可视区的十几行。
				 * 之前默认「maxChildren 200 + 自动展开 2 层」≈ 4 万行全部变成真 DOM，
				 * 每次展开/收起都是一次 4 万行的 commit，这就是卡的根因。
				 * 树形展开 + 虚拟滚动是官方支持的组合：BodyGrid 用
				 * useFlattenRecords(data, childrenColumnName, expandedKeys, getRowKey) 展平，
				 * VirtualCell 再按 indent 补齐缩进和展开箭头。
				 */
				virtual
				scroll={{ x: SCROLL_X, y: bodyHeight }}
				expandable={{
					expandedRowKeys: expanded,
					onExpandedRowsChange: (keys) => setExpanded([...keys]),
					indentSize: 16,
					rowExpandable: (row) => !row.isFile && (row.children?.length ?? 0) > 0,
				}}
				pagination={false}
				rowSelection={{
					selectedRowKeys: selectedKeys,
					onChange: (keys, selectedRows) => onSelect(keys, selectedRows as Row[]),
					checkStrictly: true,
					// 必须显式给列宽，否则虚拟模式下剩余空间会全部灌进这一列（见 SELECTION_W 注释）
					columnWidth: SELECTION_W,
				}}
				onRow={(row) => ({ title: row.path })}
			/>
		</div>
	)
}

export const rowIsFile = (r: Row): boolean => r.isFile
export type { Row as TreeRow }
export default DirectoryTreeTable
