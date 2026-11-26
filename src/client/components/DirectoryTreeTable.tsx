import React from 'react'
import { Table, Tag, Tooltip, Progress, Typography, Space } from 'antd'
import { FolderFilled, FileFilled, SafetyCertificateFilled } from '@ant-design/icons'
import type { TreeNodeData } from '../../shared/types'
import { compactSize, humanCount, tableBodyHeight, tildify } from '../lib/format'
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

const columns = (home: string, total: number) => [
	{
		title: '名称',
		dataIndex: 'name',
		render: (_: unknown, row: Row) => (
			<Space size={6} style={{ maxWidth: '100%' }}>
				{row.isFile ? (
					<FileFilled style={{ color: '#6b7785', fontSize: 12 }} />
				) : (
					<FolderFilled style={{ color: '#4c9aff', fontSize: 12 }} />
				)}
				<Tooltip title={row.path} mouseEnterDelay={0.8}>
					<Typography.Text ellipsis style={{ maxWidth: 460 }}>
						{row.name}
					</Typography.Text>
				</Tooltip>
				{row.isFile && (
					<Tag variant="filled" style={{ fontSize: 10, lineHeight: '16px', margin: 0 }}>
						文件
					</Tag>
				)}
				{(() => {
					const why = isLikelyProtected(row.path, home)
					if (!why) return null
					return (
						<Tooltip title={`${why}：系统级保护，删除会被拒绝`}>
							<Tag variant="filled" color="gold" icon={<SafetyCertificateFilled />} style={{ fontSize: 10, lineHeight: '16px', margin: 0 }}>
								受保护
							</Tag>
						</Tooltip>
					)
				})()}
			</Space>
		),
	},
	{
		title: '占用（相对根目录）',
		dataIndex: 'size',
		width: 210,
		sorter: (a: Row, b: Row) => a.size - b.size,
		render: (size: number) => <SizeBar size={size} total={total} />,
	},
	{
		title: '文件数',
		dataIndex: 'files',
		width: 100,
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
		width: '34%',
		render: (p: string) => (
			<Tooltip title={p} mouseEnterDelay={0.5}>
				<Typography.Text type="secondary" style={{ fontSize: 12 }}>
					{tildify(p, home)}
				</Typography.Text>
			</Tooltip>
		),
	},
]

const DirectoryTreeTable: React.FC<Props> = ({ roots, home, scanId, selectedKeys, onSelect, rootTotal, maximized }) => {
	const rows = React.useMemo(() => toRows(roots), [roots])
	const [expanded, setExpanded] = React.useState<React.Key[]>([])

	// 只在「新一次扫描」时重置展开状态。
	// 之前依赖 rows 的话，删掉一个条目就会把展开收起，滚动位置也跟着跳。
	React.useEffect(() => {
		setExpanded(collectTopKeys(toRows(roots), 2))
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [scanId])

	const wrapRef = React.useRef<HTMLDivElement>(null)
	// 删除后行数变化 + 全屏切换，两种情况下都要把滚动位置接回去
	useTableScrollMemory(wrapRef, rows.length, maximized)

	return (
		<div ref={wrapRef}>
			<Table<Row>
				size="small"
				bordered={false}
				rowKey="key"
				columns={columns(home, rootTotal)}
				dataSource={rows}
				expandable={{
					expandedRowKeys: expanded,
					onExpandedRowsChange: (keys) => setExpanded([...keys]),
					indentSize: 16,
					rowExpandable: (row) => !row.isFile && (row.children?.length ?? 0) > 0,
				}}
				pagination={false}
				scroll={{ y: tableBodyHeight(maximized, selectedKeys.length > 0 ? 40 : 0) }}
				rowSelection={{
					selectedRowKeys: selectedKeys,
					onChange: (keys, selectedRows) => onSelect(keys, selectedRows as Row[]),
					checkStrictly: true,
				}}
				onRow={(row) => ({ title: row.path })}
			/>
		</div>
	)
}

export const rowIsFile = (r: Row): boolean => r.isFile
export type { Row as TreeRow }
export default DirectoryTreeTable
