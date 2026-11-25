import React from 'react'
import { Button, Card, Popconfirm, Space, Table, Tag, Tooltip, Typography } from 'antd'
import { ClearOutlined, DeleteOutlined, ExportOutlined } from '@ant-design/icons'
import type { TopFileItem } from '../../shared/types'
import { compactSize, shortPath, tildify } from '../lib/format'

type Props = {
	files: TopFileItem[]
	home: string
	selected: string[]
	onSelect: (paths: string[]) => void
	onTrash: (paths: string[]) => void
	onReveal: (path: string) => void
	busy: boolean
}

/** 最大的单个文件列表（超过阈值的大文件最值得处理） */
const TopFilesTable: React.FC<Props> = ({ files, home, selected, onSelect, onTrash, onReveal, busy }) => {
	const rows = files.map((f) => ({ ...f, key: f.path }))

	return (
		<Card
			size="small"
			title={
				<Space>
					<span>最大的文件</span>
					<Tag variant="filled" color="volcano">
						{files.length}
					</Tag>
				</Space>
			}
			extra={
				selected.length > 0 && (
					<Popconfirm
						title={`将 ${selected.length} 个文件移入废纸篓？`}
						description="可在废纸篓面板还原"
						onConfirm={() => onTrash(selected)}
						okText="移入废纸篓"
						cancelText="取消"
					>
						<Button size="small" danger icon={<ClearOutlined />} loading={busy}>
							清理选中（{selected.length}）
						</Button>
					</Popconfirm>
				)
			}
			styles={{ body: { padding: 0 } }}
		>
			<Table
				size="small"
				pagination={files.length > 20 ? { pageSize: 20, size: 'small' } : false}
				rowKey="path"
				dataSource={rows}
				rowSelection={{
					selectedRowKeys: selected,
					onChange: (keys) => onSelect(keys as string[]),
				}}
				columns={[
					{
						title: '大小',
						dataIndex: 'size',
						width: 100,
						sorter: (a, b) => a.size - b.size,
						defaultSortOrder: 'descend' as const,
						render: (s: number) => (
							<Typography.Text strong style={{ fontVariantNumeric: 'tabular-nums' }}>
								{compactSize(s)}
							</Typography.Text>
						),
					},
					{
						title: '路径',
						dataIndex: 'path',
						ellipsis: true,
						render: (p: string) => (
							<Tooltip title={p} mouseEnterDelay={0.4}>
								<Typography.Text style={{ fontSize: 12, fontFamily: 'SF Mono, Menlo, monospace' }} ellipsis>
									{tildify(p, home)}
								</Typography.Text>
							</Tooltip>
						),
					},
					{
						title: '',
						width: 110,
						render: (_: unknown, row: TopFileItem) => (
							<Space size={2}>
								<Tooltip title="在 Finder 中显示">
									<Button type="text" size="small" icon={<ExportOutlined />} onClick={() => onReveal(row.path)} />
								</Tooltip>
								<Popconfirm
									title="移入废纸篓？"
									description={shortPath(row.path, 60)}
									onConfirm={() => onTrash([row.path])}
									okText="确认"
									cancelText="取消"
								>
									<Button type="text" size="small" danger icon={<DeleteOutlined />} />
								</Popconfirm>
							</Space>
						),
					},
				]}
			/>
		</Card>
	)
}

export default TopFilesTable
