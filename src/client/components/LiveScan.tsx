import React from 'react'
import { Card, Progress, Space, Statistic, Tag, Typography, Tooltip } from 'antd'
import { ThunderboltFilled, ReloadOutlined, CheckCircleFilled } from '@ant-design/icons'
import type { ProgressPayload, ScanResult } from '../../shared/types'
import { humanCount, humanDuration, humanSize, shortPath } from '../lib/format'

type Props = {
	progress: ProgressPayload | null
	result: ScanResult | null
	running: boolean
	workers: number
	onCancel: () => void
}

/** 扫描进度：运行中显示实时进度，结束后保留一行结果摘要（不立刻消失） */
const LiveScan: React.FC<Props> = ({ progress, result, running, workers, onCancel }) => {
	if (!progress && !running && !result) return null

	const pct = progress && progress.totalTasks > 0 ? Math.round((progress.doneTasks / progress.totalTasks) * 100) : running ? 0 : 100

	// 已结束：只留一行摘要，避免占地方
	if (!running && result) {
		return (
			<Card size="small" style={{ marginBottom: 12 }} styles={{ body: { padding: '8px 14px' } }}>
				<Space size={16} wrap>
					<Space size={6}>
						<CheckCircleFilled style={{ color: '#52c41a' }} />
						<Typography.Text strong>扫描完成</Typography.Text>
					</Space>
					<Typography.Text type="secondary" style={{ fontSize: 12 }}>
						用时 {humanDuration(result.elapsedMs)} · {result.taskCount} 个任务 / {workers} 线程
					</Typography.Text>
					{result.errors > 0 && (
						<Tooltip title={result.errorSamples.join('\n')}>
							<Tag variant="filled" color="red" style={{ fontSize: 11 }}>
								{result.errors} 项读取失败
							</Tag>
						</Tooltip>
					)}
				</Space>
			</Card>
		)
	}

	return (
		<Card
			size="small"
			style={{ marginBottom: 12 }}
			styles={{ body: { padding: 14 } }}
			title={
				<Space>
					<ReloadOutlined spin={running} style={{ color: '#4c9aff' }} />
					<span>扫描中</span>
					{progress && (
						<Tag variant="filled" color="blue">
							{`${progress.doneTasks}/${progress.totalTasks} 任务`}
						</Tag>
					)}
					<Tag variant="filled">{`${workers} 线程`}</Tag>
				</Space>
			}
			extra={
				running && (
					<a onClick={onCancel} style={{ fontSize: 12 }}>
						取消扫描
					</a>
				)
			}
		>
			<Progress
				percent={pct}
				status="active"
				strokeColor={{ '0%': '#4c9aff', '100%': '#52c41a' }}
				style={{ marginBottom: 10 }}
			/>
			<Space size={40} wrap>
				<Statistic title="已扫描大小" value={humanSize(progress?.bytes ?? 0)} styles={{ content: { fontSize: 18, color: '#9ecbff' } }} />
				<Statistic title="文件" value={humanCount(progress?.files ?? 0)} styles={{ content: { fontSize: 18 } }} />
				<Statistic title="目录" value={humanCount(progress?.dirs ?? 0)} styles={{ content: { fontSize: 18 } }} />
				<Statistic title="耗时" value={humanDuration(progress?.elapsedMs ?? 0)} styles={{ content: { fontSize: 18 } }} />
				{(progress?.errors ?? 0) > 0 && (
					<Statistic title="读取失败" value={progress?.errors ?? 0} styles={{ content: { fontSize: 18, color: '#ff7875' } }} />
				)}
			</Space>
			{progress && progress.currentPaths.length > 0 && (
				<div style={{ marginTop: 10 }}>
					<Typography.Text type="secondary" style={{ fontSize: 12 }}>
						<ThunderboltFilled style={{ color: '#ffc53d' }} /> 正在扫描：
					</Typography.Text>
					<Space direction="vertical" size={0} style={{ marginTop: 4, width: '100%' }}>
						{progress.currentPaths.map((p, i) => (
							<Tooltip key={i} title={p}>
								<Typography.Text
									type="secondary"
									style={{ fontSize: 11, fontFamily: 'SF Mono, Menlo, monospace', display: 'block' }}
									ellipsis
								>
									{shortPath(p, 110)}
								</Typography.Text>
							</Tooltip>
						))}
					</Space>
				</div>
			)}
		</Card>
	)
}

export default LiveScan
