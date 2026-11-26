import React from 'react'
import { Button, Card, Empty, Popconfirm, Space, Table, Tag, Tooltip, Typography } from 'antd'
import { DeleteOutlined, ReloadOutlined, UndoOutlined } from '@ant-design/icons'
import type { TrashEntry } from '../../shared/types'
import { compactSize, shortPath } from '../lib/format'

type Props = {
	items: TrashEntry[]
	/** 服务端使用的废纸篓目录（macOS 为 ~/.Trash，Windows 为 %LOCALAPPDATA%\DiskSweeper\Trash） */
	trashDir?: string
	platform?: string
	onRefresh: () => void
	onRestore: (paths: string[]) => void
	onPurge: (paths: string[]) => void
	busy: boolean
}

/** 废纸篓面板：本工具删除的内容都进这里，可还原或彻底删除 */
const TrashPanel: React.FC<Props> = ({ items, trashDir, platform, onRefresh, onRestore, onPurge, busy }) => {
	const [selected, setSelected] = React.useState<string[]>([])
	const [showAll, setShowAll] = React.useState(false)

	const ours = items.filter((i) => i.originalPath)
	const shown = showAll ? items : ours
	const isWin = platform === 'win32'
	const title = isWin ? '废纸篓（本工具管理）' : '废纸篓'

	return (
		<Card
			size="small"
			title={
				<Space>
					<span>{title}</span>
					<Tag variant="filled" color="default">
						{items.length}
					</Tag>
					<Tag variant="filled" color="gold">
						{compactSize(items.reduce((s, i) => s + i.size, 0))}
					</Tag>
					{isWin && trashDir && (
						<Tooltip title={trashDir}>
							<Tag variant="filled" color="blue" style={{ fontSize: 10 }}>
								%LOCALAPPDATA%
							</Tag>
						</Tooltip>
					)}
				</Space>
			}
			extra={
				<Space>
					<Button size="small" type="text" icon={<ReloadOutlined />} onClick={onRefresh}>
						刷新
					</Button>
				</Space>
			}
			styles={{ body: { padding: 0 } }}
		>
			{items.length === 0 ? (
				<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="废纸篓是空的" style={{ padding: 24 }} />
			) : (
				<>
					{isWin && (
						<div style={{ padding: '8px 12px', borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
							<Typography.Text type="secondary" style={{ fontSize: 11 }}>
								Windows 上使用本工具自管理的废纸篓（不进系统回收站），因此这里的条目全部可列出与还原。
							</Typography.Text>
						</div>
					)}
					{ours.length !== items.length && (
						<div style={{ padding: '8px 12px' }}>
							<Typography.Text type="secondary" style={{ fontSize: 12 }}>
								其中 {ours.length} 项来自本工具（可还原），
								<a onClick={() => setShowAll((v) => !v)}>{showAll ? '只看本工具的' : `显示全部 ${items.length} 项`}</a>
							</Typography.Text>
						</div>
					)}
					<Table
						size="small"
						rowKey="id"
						dataSource={shown}
						pagination={shown.length > 10 ? { pageSize: 10, size: 'small' } : false}
						rowSelection={{
							selectedRowKeys: selected,
							onChange: (keys) => setSelected(keys as string[]),
						}}
						columns={[
							{
								title: '原位置',
								dataIndex: 'originalPath',
								ellipsis: true,
								render: (p: string, row) =>
									p ? (
										<Tooltip title={p}>
											<Typography.Text style={{ fontSize: 12 }} ellipsis>
												{shortPath(p, 62)}
											</Typography.Text>
										</Tooltip>
									) : (
										<Typography.Text type="secondary" style={{ fontSize: 12 }}>
											{row.id}
										</Typography.Text>
									),
							},
							{
								title: '大小',
								dataIndex: 'size',
								width: 92,
								align: 'right' as const,
								render: (s: number) => compactSize(s),
							},
							{
								title: '',
								width: 100,
								render: (_: unknown, row: TrashEntry) =>
									row.originalPath ? (
										<Button size="small" type="link" icon={<UndoOutlined />} onClick={() => onRestore([row.trashPath])}>
											还原
										</Button>
									) : null,
							},
						]}
					/>
				</>
			)}
			{selected.length > 0 && (
				<div style={{ padding: 10, borderTop: '1px solid rgba(255,255,255,0.08)' }}>
					<Space>
						<Popconfirm
							title={`彻底删除 ${selected.length} 项？`}
							description="不可恢复，请确认"
							onConfirm={() => {
								const paths = shown.filter((i) => selected.includes(i.id)).map((i) => i.trashPath)
								onPurge(paths)
								setSelected([])
							}}
							okText="彻底删除"
							okButtonProps={{ danger: true }}
							cancelText="取消"
						>
							<Button size="small" danger icon={<DeleteOutlined />} loading={busy}>
								彻底删除选中（{selected.length}）
							</Button>
						</Popconfirm>
						<Button
							size="small"
							type="link"
							icon={<UndoOutlined />}
							onClick={() => {
								const paths = shown.filter((i) => selected.includes(i.id) && i.originalPath).map((i) => i.trashPath)
								onRestore(paths)
								setSelected([])
							}}
						>
							还原选中
						</Button>
					</Space>
				</div>
			)}
		</Card>
	)
}

export default TrashPanel
