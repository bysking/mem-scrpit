import React from 'react'
import { Button, Card, Empty, Popconfirm, Space, Table, Tag, Tooltip, Typography } from 'antd'
import { DeleteOutlined, LoadingOutlined, ReloadOutlined, UndoOutlined } from '@ant-design/icons'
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

	// 有些条目的大小还在后台统计（size = -1），此时总计只能给出「已知部分」，
	// 不能显示成 0 B 让人以为废纸篓是空的
	const unknownCount = items.filter((i) => !i.sizeKnown).length
	const knownSize = items.reduce((s, i) => s + Math.max(0, i.size), 0)
	const totalLabel = unknownCount > 0 ? `${compactSize(knownSize)}…` : compactSize(knownSize)

	// 已选中的条目里有多少还没算完大小（彻底删除确认框据此提示）
	const selectedRows = shown.filter((i) => selected.includes(i.id))
	const selectedUnknown = selectedRows.filter((i) => !i.sizeKnown).length
	const selectedSize = selectedRows.reduce((s, i) => s + Math.max(0, i.size), 0)

	return (
		<Card
			size="small"
			title={
				<Space>
					<span>{title}</span>
					<Tag variant="filled" color="default">
						{items.length}
					</Tag>
					<Tooltip title={unknownCount > 0 ? `还有 ${unknownCount} 项大小在统计中` : undefined}>
						<Tag variant="filled" color="gold">
							{totalLabel}
							{unknownCount > 0 && <LoadingOutlined spin style={{ marginLeft: 4 }} />}
						</Tag>
					</Tooltip>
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
					<Button size="small" type="text" icon={<ReloadOutlined />} onClick={onRefresh} loading={busy}>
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
								render: (s: number, row: TrashEntry) =>
									row.sizeKnown && s >= 0 ? (
										compactSize(s)
									) : (
										<Tooltip title="大小在后台统计中（大目录递归较慢）">
											<Typography.Text type="secondary" style={{ fontSize: 11 }}>
												<LoadingOutlined spin style={{ marginRight: 4 }} />
												计算中
											</Typography.Text>
										</Tooltip>
									),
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
				<div
					style={{
						padding: 10,
						borderTop: '1px solid rgba(255,255,255,0.08)',
						display: 'flex',
						justifyContent: 'space-between',
						alignItems: 'center',
					}}
				>
					<Typography.Text style={{ fontSize: 12 }} type="secondary">
						已选 {selected.length} 项 · 已知大小 {compactSize(selectedSize)}
						{selectedUnknown > 0 && ` · ${selectedUnknown} 项仍在统计中`}
					</Typography.Text>
					<Space>
						<Popconfirm
							title={`彻底删除 ${selected.length} 项？`}
							description={
								<Space direction="vertical" size={2} style={{ fontSize: 12 }}>
									<Typography.Text style={{ fontSize: 12 }}>不可恢复，请确认</Typography.Text>
									{unknownCount > 0 && selectedUnknown > 0 && (
										<Typography.Text type="secondary" style={{ fontSize: 12 }}>
											其中 {selectedUnknown} 项大小仍在统计中，实际释放量可能更多
										</Typography.Text>
									)}
								</Space>
							}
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
