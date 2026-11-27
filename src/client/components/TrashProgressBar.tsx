import React from 'react'
import { Card, Progress, Space, Tag, Tooltip, Typography } from 'antd'
import { DeleteOutlined, LoadingOutlined, UndoOutlined, CheckCircleFilled, CloseCircleFilled } from '@ant-design/icons'
import type { TrashProgressPayload } from '../../shared/types'
import { compactSize, humanDuration, shortPath } from '../lib/format'

type Props = {
	progress: TrashProgressPayload | null
	/** 本地乐观态：点击后立即置 true，避免「点了半天没反应」的错觉 */
	pending: boolean
}

const OP_LABEL: Record<TrashProgressPayload['op'], string> = {
	trash: '移入废纸篓',
	restore: '还原',
	purge: '彻底删除',
}

const OP_ICON: Record<TrashProgressPayload['op'], React.ReactNode> = {
	trash: <DeleteOutlined />,
	restore: <UndoOutlined />,
	purge: <DeleteOutlined />,
}

/**
 * 废纸篓批量操作进度。
 *
 * 为什么需要：彻底删除几万文件的目录时会跑几秒到几十秒，之前的实现是
 * 「整批做完才刷新一次」，用户完全感知不到在动。这里把服务端推来的
 * 条目级 + 字节级进度画出来，并明确显示当前在处理哪个路径。
 */
const TrashProgressBar: React.FC<Props> = ({ progress, pending }) => {
	// pending（刚点击、还没收到第一条事件）也要显示，否则按下到第一条事件之间仍是空白
	if (!progress && !pending) return null

	const op = progress?.op ?? 'purge'
	const phase = progress?.phase ?? 'start'
	const doneCount = progress?.done ?? 0
	const totalCount = progress?.total ?? 0

	// 有两个进度口径：字节（更平滑）优先，拿不到分母时退化为条目数
	const hasBytes = (progress?.bytesTotal ?? 0) > 0
	const pct = phase === 'done'
		? 100
		: hasBytes
			? Math.min(99, Math.round((progress!.bytesDone / progress!.bytesTotal) * 100))
			: totalCount > 0
				? Math.min(99, Math.round((doneCount / totalCount) * 100))
				: 0

	const isDone = phase === 'done'
	const currentPath = progress?.current

	return (
		<Card
			size="small"
			style={{

				marginBottom: 12,
				borderColor: isDone ? 'rgba(82,196,26,0.45)' : 'rgba(255,120,120,0.45)',
			}}
			styles={{ body: { padding: '10px 14px' } }}
		>
			<div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
				<Space size={8}>
					{isDone ? (
						<CheckCircleFilled style={{ color: '#52c41a' }} />
					) : (
						<LoadingOutlined style={{ color: '#ff7875' }} />
					)}
					<Typography.Text strong>
						{isDone ? `${OP_LABEL[op]}完成` : `${OP_LABEL[op]}中…`}
					</Typography.Text>
					<Tag variant="filled" color={isDone ? 'green' : 'red'}>
						{`${doneCount}/${totalCount} 项`}
					</Tag>
					{progress && progress.bytesDone > 0 && (
						<Tag variant="filled" color="volcano">
							{`已释放 ${compactSize(progress.bytesDone)}`}
						</Tag>
					)}
					{progress && isDone && progress.elapsedMs > 0 && (
						<Typography.Text type="secondary" style={{ fontSize: 11 }}>
							用时 {humanDuration(progress.elapsedMs)}
						</Typography.Text>
					)}
				</Space>
				{progress && progress.failed > 0 && (
					<Tag variant="filled" color="red" icon={<CloseCircleFilled />}>
						{`${progress.failed} 项失败`}
					</Tag>
				)}
			</div>

			<Progress
				percent={pct}
				status={isDone ? 'success' : 'active'}
				strokeColor={isDone ? undefined : { '0%': '#ff7875', '100%': '#ffc53d' }}
				showInfo
				format={(p) => `${p}%`}
			/>

			{!isDone && (
				<div style={{ marginTop: 4, display: 'flex', justifyContent: 'space-between', gap: 12 }}>
					{currentPath ? (
						<Tooltip title={currentPath}>
							<Typography.Text
								type="secondary"
								style={{ fontSize: 11, fontFamily: 'SF Mono, Menlo, monospace' }}
								ellipsis
							>
								{OP_ICON[op]} {shortPath(currentPath, 90)}
							</Typography.Text>
						</Tooltip>
					) : (
						<Typography.Text type="secondary" style={{ fontSize: 11 }}>
							正在准备…
						</Typography.Text>
					)}
					{hasBytes && (
						<Typography.Text type="secondary" style={{ fontSize: 11, whiteSpace: 'nowrap' }}>
							{compactSize(progress!.bytesDone)} / {compactSize(progress!.bytesTotal)}
						</Typography.Text>
					)}
				</div>
			)}

			{isDone && progress?.lastError && (
				<Tooltip title={progress.lastError}>
					<Typography.Text type="secondary" style={{ fontSize: 11 }} ellipsis>
						失败原因：{progress.lastError}
					</Typography.Text>
				</Tooltip>
			)}
		</Card>
	)
}

export default TrashProgressBar
