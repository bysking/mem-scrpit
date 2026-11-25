import React from 'react'
import { Table, Tag, Tooltip, Progress, Typography, Space } from 'antd'
import { FolderFilled, FileFilled } from '@ant-design/icons'
import type { TreeNodeData } from '../../shared/types'
import { compactSize, humanCount, tildify } from '../lib/format'

type Row = TreeNodeData & { key: string; isFile: boolean }

type Props = {
	roots: TreeNodeData[]
	home: string
	selectedKeys: React.Key[]
	onSelect: (keys: React.Key[], rows: Row[]) => void
	rootTotal: number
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

/** 收集前 n 层的 key，用于新结果自动展开 */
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

const DirectoryTreeTable: React.FC<Props> = ({ roots, home, selectedKeys, onSelect, rootTotal }) => {
	const rows = React.useMemo(() => toRows(roots), [roots])
	const [expanded, setExpanded] = React.useState<React.Key[]>([])

	// 结果变化时重置展开状态（根 + 第一层），否则新扫描不会自动展开
	React.useEffect(() => {
		setExpanded(collectTopKeys(rows, 2))
	}, [rows])

	return (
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
			scroll={{ y: 'max(220px, calc(100vh - 520px))' }}
			rowSelection={{
				selectedRowKeys: selectedKeys,
				onChange: (keys, selectedRows) => onSelect(keys, selectedRows as Row[]),
				checkStrictly: true,
			}}
			onRow={(row) => ({ title: row.path })}
		/>
	)
}

export const rowIsFile = (r: Row): boolean => r.isFile
export type { Row as TreeRow }
export default DirectoryTreeTable
