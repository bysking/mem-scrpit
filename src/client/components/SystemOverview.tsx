import React from 'react'
import { Card, Col, Progress, Row, Space, Statistic, Table, Tag, Tooltip, Typography, Button } from 'antd'
import { ReloadOutlined, DesktopOutlined, DatabaseOutlined } from '@ant-design/icons'
import type { SysInfo } from '../../shared/types'
import { compactSize, humanSize } from '../lib/format'

type Props = {
	info: SysInfo | null
	loading: boolean
	onRefresh: () => void
}

const MemCard: React.FC<{ info: SysInfo }> = ({ info }) => {
	const m = info.memory
	const pct = m.total > 0 ? (m.used / m.total) * 100 : 0
	// Windows 没有 wired / compressed 口径，换成分页文件与可用内存，避免显示两行 0
	const isWin = info.platform.startsWith('win32')
	return (
		<Card
			size="small"
			title={
				<Space>
					<DesktopOutlined style={{ color: '#4c9aff' }} />
					<span>内存</span>
				</Space>
			}
			extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>{humanSize(m.total)}</Typography.Text>}
			styles={{ body: { padding: 14 } }}
		>
			<Progress
				percent={Math.min(100, pct)}
				showInfo={false}
				strokeColor={pct > 85 ? '#ff7875' : pct > 65 ? '#ffc53d' : '#52c41a'}
				style={{ marginBottom: 6 }}
			/>
			<Row gutter={[8, 8]}>
				<Col span={8}>
					<Statistic title="已用" value={humanSize(m.used)} valueStyle={{ fontSize: 15 }} />
				</Col>
				<Col span={8}>
					<Statistic title={isWin ? '进程内存' : 'App 内存'} value={humanSize(m.appMemory)} valueStyle={{ fontSize: 15 }} />
				</Col>
				<Col span={8}>
					<Statistic title={isWin ? '可用' : '压缩'} value={humanSize(isWin ? m.free : m.compressed)} valueStyle={{ fontSize: 15 }} />
				</Col>
				{!isWin && (
					<Col span={8}>
						<Statistic title="物理连线" value={humanSize(m.wired)} valueStyle={{ fontSize: 15 }} />
					</Col>
				)}
				<Col span={8}>
					<Statistic title={isWin ? '分页/交换' : '交换区'} value={humanSize(m.swapUsed)} valueStyle={{ fontSize: 15 }} />
				</Col>
				{!isWin && (
					<Col span={8}>
						<Statistic title="空闲" value={humanSize(m.free)} valueStyle={{ fontSize: 15 }} />
					</Col>
				)}
			</Row>
		</Card>
	)
}

const DiskCard: React.FC<{ info: SysInfo }> = ({ info }) => (
	<Card
		size="small"
		title={
			<Space>
				<DatabaseOutlined style={{ color: '#ffc53d' }} />
				<span>磁盘</span>
			</Space>
		}
		styles={{ body: { padding: 14 } }}
	>
		<Space direction="vertical" size={10} style={{ width: '100%' }}>
			{info.volumes.map((v) => {
				const pct = v.total > 0 ? (v.used / v.total) * 100 : 0
				return (
					<div key={v.mount}>
						<div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 2 }}>
							<Typography.Text style={{ fontFamily: 'SF Mono, Menlo, monospace' }} ellipsis={{ tooltip: v.mount }}>
								{v.mount}
							</Typography.Text>
							<Typography.Text type="secondary">
								{compactSize(v.used)} / {compactSize(v.total)}
							</Typography.Text>
						</div>
						<Progress
							percent={Math.min(100, pct)}
							showInfo={false}
							size="small"
							strokeColor={pct > 90 ? '#ff7875' : pct > 75 ? '#ffc53d' : '#4c9aff'}
						/>
					</div>
				)
			})}
		</Space>
	</Card>
)

const ProcCard: React.FC<{ info: SysInfo }> = ({ info }) => (
	<Card
		size="small"
		title={<span>内存占用最高的进程</span>}
		styles={{ body: { padding: 0 } }}
		extra={<Typography.Text type="secondary" style={{ fontSize: 11 }}>按 RES 排序</Typography.Text>}
	>
		<Table
			size="small"
			pagination={false}
			rowKey="pid"
			dataSource={info.topProcesses.slice(0, 8)}
			scroll={{ y: 240 }}
			columns={[
				{
					title: '进程',
					dataIndex: 'name',
					ellipsis: true,
					render: (n: string, r) => (
						<Tooltip title={`pid ${r.pid}`}>
							<Typography.Text style={{ fontSize: 12 }} ellipsis>
								{n}
							</Typography.Text>
						</Tooltip>
					),
				},
				{
					title: '内存',
					dataIndex: 'rss',
					width: 84,
					align: 'right' as const,
					render: (n: number) => (
						<Typography.Text style={{ fontSize: 12, fontVariantNumeric: 'tabular-nums' }}>{compactSize(n)}</Typography.Text>
					),
				},
			]}
		/>
	</Card>
)

const SystemOverview: React.FC<Props> = ({ info, loading, onRefresh }) => {
	if (!info) {
		return (
			<Card size="small" loading={loading} title="系统概览">
				<div style={{ height: 180 }} />
			</Card>
		)
	}
	return (
		<div>
			<div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
				<Space>
					<Typography.Text type="secondary" style={{ fontSize: 12 }}>
						{info.hostname} · {info.platform} · {info.cpuCount} 核
					</Typography.Text>
					{/* APFS 快照是 macOS 独有概念，其它平台不显示 */}
					{info.platform.startsWith('darwin') && (
						<Tag variant="filled" color={info.snapshots.length > 0 ? 'gold' : 'default'}>
							{`APFS 快照 ${info.snapshots.length}`}
						</Tag>
					)}
				</Space>
				<Button size="small" type="text" icon={<ReloadOutlined />} loading={loading} onClick={onRefresh}>
					刷新
				</Button>
			</div>
			<Row gutter={[10, 10]}>
				<Col xs={24} lg={9}>
					<MemCard info={info} />
				</Col>
				<Col xs={24} lg={7}>
					<DiskCard info={info} />
				</Col>
				<Col xs={24} lg={8}>
					<ProcCard info={info} />
				</Col>
			</Row>
			{info.platform.startsWith('darwin') && info.snapshots.length > 0 && (
				<div style={{ marginTop: 8 }}>
					<Typography.Text type="secondary" style={{ fontSize: 11 }}>
						提示：{info.snapshots.length} 个 APFS 本地快照会计入"系统数据"，可用{" "}
						<Typography.Text code style={{ fontSize: 11 }}>
							sudo tmutil thinlocalsnapshots / 20 4
						</Typography.Text>{" "}
						回收
					</Typography.Text>
				</div>
			)}
		</div>
	)
}

export default SystemOverview
