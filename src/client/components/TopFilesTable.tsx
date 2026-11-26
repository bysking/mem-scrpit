import React from 'react'
import { Button, Card, Popconfirm, Segmented, Space, Table, Tag, Tooltip, Typography } from 'antd'
import {
	ClearOutlined,
	CompressOutlined,
	DeleteOutlined,
	ExpandOutlined,
	ExportOutlined,
} from '@ant-design/icons'
import type { TopFileItem } from '../../shared/types'
import { compactSize, shortPath, tableBodyHeight, tildify } from '../lib/format'
import { useTableScrollMemory } from '../lib/useTableScroll'

type Props = {
	files: TopFileItem[]
	home: string
	selected: string[]
	onSelect: (paths: string[]) => void
	onTrash: (paths: string[]) => void
	onReveal: (path: string) => void
	busy: boolean
	/** 文件名管理器名称（Finder / 资源管理器），用于文案 */
	fileManager?: string
	/** 全屏（以全视口高度渲染） */
	maximized: boolean
	onToggleMaximize: () => void
	/** 视图密度：紧凑更接近全屏浏览大列表 */
	pageSize: number
	onPageSizeChange: (n: number) => void
}

const PAGE_OPTIONS = [20, 50, 100, 0] // 0 = 全部（不分页，一次性渲染）

/** 最大的单个文件列表（超过阈值的大文件最值得处理） */
const TopFilesTable: React.FC<Props> = ({
	files,
	home,
	selected,
	onSelect,
	onTrash,
	onReveal,
	busy,
	fileManager = '文件管理器',
	maximized,
	onToggleMaximize,
	pageSize,
	onPageSizeChange,
}) => {
	const rows = files.map((f) => ({ ...f, key: f.path }))
	const wrapRef = React.useRef<HTMLDivElement>(null)
	// 受控当前页：删除后行数变少时，让页码尽量留在原位而不是跳回第 1 页
	const [page, setPage] = React.useState(1)

	const pageCount = pageSize > 0 ? Math.max(1, Math.ceil(files.length / pageSize)) : 1
	React.useEffect(() => {
		setPage((p) => Math.min(p, pageCount))
	}, [pageCount])

	// 删除后（行数变）和全屏切换后都把滚动位置接回去
	useTableScrollMemory(wrapRef, rows.length, `${maximized}-${pageSize}`)

	// pageSize=0 时不分页，一次性渲染全部
	const pagination =
		pageSize > 0 && files.length > pageSize
			? {
					pageSize,
					size: 'small' as const,
					showSizeChanger: false,
					current: page,
					onChange: (p: number) => setPage(p),
				}
			: false

	const tableHeight = tableBodyHeight(maximized, pagination ? 50 : 0)

	return (
		<Card
			size="small"
			title={
				<Space>
					<span>最大的文件</span>
					<Tag variant="filled" color="volcano">
						{files.length}
					</Tag>
					{selected.length > 0 && (
						<Tag variant="filled" color="red">
							已选 {selected.length} · {compactSize(files.filter((f) => selected.includes(f.path)).reduce((s, f) => s + f.size, 0))}
						</Tag>
					)}
				</Space>
			}
			extra={
				<Space size={8}>
					<Segmented
						size="small"
						value={pageSize}
						onChange={(v) => onPageSizeChange(v as number)}
						options={PAGE_OPTIONS.map((n) => ({ label: n === 0 ? '全部' : `${n}`, value: n }))}
						title="每页条数（选「全部」时为虚拟滚动）"
					/>
					{selected.length > 0 && (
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
					)}
					<Tooltip title={maximized ? '退出全屏' : '全屏查看'}>
						<Button
							size="small"
							type="text"
							icon={maximized ? <CompressOutlined /> : <ExpandOutlined />}
							onClick={onToggleMaximize}
						/>
					</Tooltip>
				</Space>
			}
			styles={{ body: { padding: 0 } }}
		>
			<div ref={wrapRef}>
				<Table
					size="small"
					pagination={pagination}
					rowKey="path"
					dataSource={rows}
					scroll={{ y: tableHeight, x: undefined }}
					rowSelection={{
						selectedRowKeys: selected,
						onChange: (keys) => onSelect(keys as string[]),
						preserveSelectedRowKeys: true,
					}}
					columns={[
						{
							title: '大小',
							dataIndex: 'size',
							width: 110,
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
									<Tooltip title={`在 ${fileManager} 中显示`}>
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
			</div>
		</Card>
	)
}

export default TopFilesTable
