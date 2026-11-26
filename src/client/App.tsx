import React from 'react'
import { App as AntApp, Button, Card, Empty, Input, Segmented, Space, Tag, Tooltip, Typography } from 'antd'
import {
	CompressOutlined,
	DeleteOutlined,
	ExpandOutlined,
	ExportOutlined,
	FolderOpenOutlined,
	ScanOutlined,
	StopOutlined,
} from '@ant-design/icons'
import type { ProgressPayload, ScanResult, SysInfo, TrashEntry, TreeNodeData } from '../shared/types'
import { api, openEvents, type WsMessage, type WsStatus } from './lib/api'
import { humanCount, humanDuration, humanSize, tildify, trimPath } from './lib/format'
import SystemOverview from './components/SystemOverview'
import LiveScan from './components/LiveScan'
import DirectoryTreeTable, { type TreeRow } from './components/DirectoryTreeTable'
import TopFilesTable from './components/TopFilesTable'
import Disclaimer, { type ProtectionRules } from './components/Disclaimer'
import TrashPanel from './components/TrashPanel'

/**
 * 从扫描结果里剔除已删除的路径，并把父节点、总计同步扣减。
 * 这样删完不用重扫就能看到体积变化。
 */
function dropPaths(result: ScanResult, removed: string[]): ScanResult {
	if (removed.length === 0) return result
	const removedSet = new Set(removed)
	const topRemoved = new Set(result.topFiles.filter((f) => removedSet.has(f.path)).map((f) => f.path))

	// 返回 { node, delta }，node 为 null 表示该子树整体被删
	const walk = (n: TreeNodeData): { node: TreeNodeData | null; dSize: number; dFiles: number; dDirs: number } => {
		if (removedSet.has(n.path)) return { node: null, dSize: n.size, dFiles: n.files, dDirs: n.dirs }
		let dSize = 0
		let dFiles = 0
		let dDirs = 0
		const kids: TreeNodeData[] = []
		for (const c of n.children ?? []) {
			const r = walk(c)
			dSize += r.dSize
			dFiles += r.dFiles
			dDirs += r.dDirs
			if (r.node) kids.push(r.node)
		}
		if (dSize === 0 && dFiles === 0 && kids.length === (n.children?.length ?? 0)) return { node: n, dSize, dFiles, dDirs }
		return {
			node: { ...n, size: Math.max(0, n.size - dSize), files: Math.max(0, n.files - dFiles), dirs: Math.max(0, n.dirs - dDirs), children: kids },
			dSize,
			dFiles,
			dDirs,
		}
	}

	let dSize = 0
	let dFiles = 0
	let dDirs = 0
	const roots: TreeNodeData[] = []
	for (const r of result.roots) {
		const w = walk(r)
		dSize += w.dSize
		dFiles += w.dFiles
		dDirs += w.dDirs
		if (w.node) roots.push(w.node)
	}

	const topFiles = result.topFiles.filter((f) => !topRemoved.has(f.path))

	return {
		...result,
		roots,
		topFiles,
		totalSize: Math.max(0, result.totalSize - dSize),
		totalFiles: Math.max(0, result.totalFiles - dFiles),
		totalDirs: Math.max(0, result.totalDirs - dDirs),
	}
}

const App: React.FC = () => {
	const { message, modal } = AntApp.useApp()

	const [sys, setSys] = React.useState<SysInfo | null>(null)
	const [sysLoading, setSysLoading] = React.useState(true)

	const [paths, setPaths] = React.useState<string[]>([])
	const [pathInput, setPathInput] = React.useState('')
	const [maxDepth, setMaxDepth] = React.useState(8)
	const [workers, setWorkers] = React.useState(Math.min(8, navigator.hardwareConcurrency || 4))
	const [sameDevice, setSameDevice] = React.useState(true)

	const [running, setRunning] = React.useState(false)
	const [progress, setProgress] = React.useState<ProgressPayload | null>(null)
	const [result, setResult] = React.useState<ScanResult | null>(null)
	// 每次扫描递增，用于区分「新结果」与「删除后原地更新」（后者不能重置展开/滚动）
	const [scanId, setScanId] = React.useState(0)

	const [treeSel, setTreeSel] = React.useState<React.Key[]>([])
	const [treeRows, setTreeRows] = React.useState<TreeRow[]>([])
	const [fileSel, setFileSel] = React.useState<string[]>([])

	const [trash, setTrash] = React.useState<TrashEntry[]>([])
	// 服务端返回的受保护路径清单（用于页面底部免责声明展示）
	const [protection, setProtection] = React.useState<ProtectionRules | null>(null)
	const [busy, setBusy] = React.useState(false)

	const [wsStatus, setWsStatus] = React.useState<WsStatus>('connecting')
	const [tab, setTab] = React.useState<'tree' | 'files' | 'trash'>('tree')
	// 结果区全屏（只留结果表格，隐藏其它控制区）
	const [maximized, setMaximized] = React.useState(false)
	// 大文件表每页条数，0 = 全部（虚拟滚动）
	const [filePageSize, setFilePageSize] = React.useState(50)

	const wsRef = React.useRef<ReturnType<typeof openEvents> | null>(null)
	const jobRef = React.useRef<string | null>(null)

	// ---------- 数据加载 ----------
	const loadSys = React.useCallback(async () => {
		setSysLoading(true)
		try {
			const [info, prot] = await Promise.all([api.sysinfo(), api.protection().catch(() => null)])
			setSys(info)
			if (prot) setProtection({ platform: prot.platform, ...prot.rules })
		} catch (e) {
			message.error(`读取系统信息失败: ${(e as Error).message}`)
		} finally {
			setSysLoading(false)
		}
	}, [message])

	const loadTrash = React.useCallback(async () => {
		try {
			const r = await api.trash()
			setTrash(r.items)
		} catch {
			/* 静默 */
		}
	}, [])

	React.useEffect(() => {
		loadSys()
		loadTrash()
	}, [loadSys, loadTrash])

	// Esc 退出全屏
	React.useEffect(() => {
		if (!maximized) return
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') setMaximized(false)
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [maximized])

	// ---------- WebSocket ----------
	React.useEffect(() => {
		const ws = openEvents(
			(msg: WsMessage) => {
				if (msg.type === 'progress') {
					if (jobRef.current && msg.jobId === jobRef.current) setProgress(msg.payload)
				} else if (msg.type === 'done') {
					if (jobRef.current && msg.jobId !== jobRef.current) return
					jobRef.current = null
					setProgress(null)
					setRunning(false)
					setResult(msg.payload)
					setScanId((n) => n + 1)
					setTreeSel([])
					setFileSel([])
					setTab('tree')
					loadTrash()
					loadSys()
					const s = msg.payload
					if (s.aborted) {
						message.warning(
							`扫描已取消：仍保留已完成的部分（${humanSize(s.totalSize)} / ${humanCount(s.totalFiles)} 个文件）`,
						)
					} else {
						message.success(
							`扫描完成：${humanSize(s.totalSize)} / ${humanCount(s.totalFiles)} 个文件，用时 ${humanDuration(s.elapsedMs)}`,
						)
					}
				} else if (msg.type === 'trashChanged') {
					loadTrash()
				}
			},
			setWsStatus,
		)
		wsRef.current = ws
		return () => ws.close()
	}, [message, loadTrash, loadSys])

	// ---------- 路径选择 ----------
	const addPath = (p: string) => {
		const v = trimPath(p)
		if (!v) return
		setPaths((prev) => (prev.includes(v) ? prev : [...prev, v]))
	}

	const pickDir = async () => {
		const r = await api.pickDirectory('选择要分析的目录')
		if (r.error) message.error(r.error)
		if (r.path && !r.cancelled) {
			addPath(r.path)
			message.success(`已选择: ${r.path}`)
		}
	}

	const pickFile = async () => {
		const r = await api.pickFiles('选择要分析的文件')
		if (r.error) message.error(r.error)
		if (r.paths.length) {
			for (const p of r.paths) addPath(p)
			message.success(`已选择 ${r.paths.length} 个文件`)
		}
	}

	// ---------- 扫描 ----------
	const startScan = async () => {
		const roots = paths.length ? paths : pathInput.trim() ? [pathInput.trim()] : []
		if (roots.length === 0) {
			message.warning('请先选择或输入要扫描的目录/文件')
			return
		}
		setRunning(true)
		setResult(null)
		setProgress(null)
		try {
			const r = await api.scan({
				roots,
				maxDepth,
				maxChildren: 200,
				topFiles: 500,
				sameDevice,
				workers,
			})
			jobRef.current = r.jobId
			message.info('扫描已启动')
		} catch (e) {
			setRunning(false)
			message.error(`启动扫描失败: ${(e as Error).message}`)
		}
	}

	const cancelScan = async () => {
		const id = jobRef.current
		if (!id) return
		wsRef.current?.cancel(id)
		try {
			await api.cancel(id)
		} catch {
			/* server 端可能已经结束 */
		}
		setRunning(false)
		setProgress(null)
		message.info('已请求取消，结果会保留已完成部分')
	}

	// ---------- 删除 ----------
	const confirmTrash = (targets: string[]) => {
		if (targets.length === 0) return
		modal.confirm({
			title: `移入废纸篓（${targets.length} 项）`,
			content: (
				<div style={{ maxHeight: 220, overflow: 'auto', fontSize: 12 }}>
					{targets.slice(0, 8).map((t) => (
						<div key={t} style={{ fontFamily: 'SF Mono, Menlo, monospace' }}>
							{tildify(t, sys?.home ?? '')}
						</div>
					))}
					{targets.length > 8 && <div>…另有 {targets.length - 8} 项</div>}
				</div>
			),
			okText: '移入废纸篓',
			okButtonProps: { danger: true },
			cancelText: '取消',
			onOk: async () => {
				setBusy(true)
				try {
					const r = await api.trashPaths(targets)
					const ok = r.results.filter((x) => x.ok).length
					const fail = r.results.filter((x) => !x.ok)
					if (ok > 0) message.success(`已移入废纸篓 ${ok} 项`)
					if (fail.length) {
						modal.warning({
							title: `${fail.length} 项未能处理`,
							content: (
								<div style={{ maxHeight: 200, overflow: 'auto', fontSize: 12 }}>
									{fail.map((f) => (
										<div key={f.path}>
											{f.path} — {f.message}
										</div>
									))}
								</div>
							),
						})
					}
					loadTrash()
					loadSys()
					// 把已成功移走的路径从当前结果里剔除，避免表里留着已经不存在的项
					const removed = r.results.filter((x) => x.ok).map((x) => x.path)
					if (result && removed.length > 0) {
						setResult(dropPaths(result, removed))
						setTreeSel([])
						setTreeRows([])
						setFileSel([])
					}
				} catch (e) {
					message.error(`删除失败: ${(e as Error).message}`)
				} finally {
					setBusy(false)
				}
			},
		})
	}

	const trashSelectedTree = () => {
		const list = treeRows.map((r) => r.path)
		if (list.length === 0) return
		confirmTrash(list)
	}

	const reveal = async (p: string) => {
		try {
			const r = await api.reveal(p)
			if (!r.ok) message.warning(r.message ?? '打开失败')
		} catch (e) {
			message.error((e as Error).message)
		}
	}

	const quickPaths = React.useMemo(() => {
		const home = sys?.home ?? ''
		if (!home) return []
		const sep = sys?.platform?.startsWith('win32') ? '\\' : '/'
		const at = (...parts: string[]): string => `${home}${sep}${parts.join(sep)}`

		// Windows 的目录结构与 macOS 完全不同：用户级缓存基本都在 AppData 下
		if (sep === '\\') {
			return [
				{ label: 'AppData\\Local', path: at('AppData', 'Local'), hint: '用户级缓存/程序数据（大头）' },
				{ label: 'Temp', path: at('AppData', 'Local', 'Temp'), hint: '临时文件，可安全清理' },
				{ label: 'Local\\npm-cache', path: at('AppData', 'Local', 'npm-cache'), hint: 'npm 缓存' },
				{ label: 'Local\\pip', path: at('AppData', 'Local', 'pip'), hint: 'pip 缓存' },
				{ label: '.cache', path: at('.cache'), hint: 'uv/huggingface/modelscope 模型缓存' },
				{ label: 'Downloads', path: at('Downloads'), hint: '下载目录' },
				{ label: 'Program Files', path: 'C:\\Program Files', hint: '已安装程序（删除受保护）' },
				{ label: 'Windows\\Temp', path: 'C:\\Windows\\Temp', hint: '系统临时目录（需管理员）' },
			]
		}

		return [
			{ label: 'Library', path: at('Library'), hint: '用户级缓存/容器/开发产物' },
			{ label: 'Caches', path: at('Library', 'Caches'), hint: '各类 App 缓存' },
			{ label: '.cache', path: at('.cache'), hint: 'uv/huggingface/modelscope 模型缓存' },
			{ label: '.npm', path: at('.npm'), hint: 'npm 缓存' },
			{ label: 'Downloads', path: at('Downloads'), hint: '下载目录' },
			{ label: '/Applications', path: '/Applications', hint: '已安装 App' },
			{ label: '/private/var', path: '/private/var', hint: '日志/数据库/swap（需权限）' },
			{ label: '/Library', path: '/Library', hint: '系统级支持文件' },
		]
	}, [sys?.home, sys?.platform])

	// ---------- 渲染 ----------
	const roots: TreeNodeData[] = result?.roots ?? []
	const total = result?.totalSize ?? 0
	// 平台相关文案：文件管理器名称 / 回收站名称
	const plat = sys?.platform?.split(' ')[0] ?? (navigator.userAgent.includes('Win') ? 'win32' : 'darwin')
	const fileManagerName = plat === 'win32' ? '资源管理器' : plat === 'darwin' ? 'Finder' : '文件管理器'

	return (
		<div style={{ padding: 16, minHeight: '100vh', background: '#0f1115' }}>
			{/* 顶部标题 */}
			<div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
				<Space size={10}>
					<Typography.Title level={4} style={{ margin: 0 }}>
						Disk Sweeper
					</Typography.Title>
					<Tag variant="filled" color="blue">
						本地磁盘扫描 / 清理
					</Tag>
					<Tag variant="filled" color={wsStatus === 'open' ? 'green' : wsStatus === 'connecting' ? 'gold' : 'red'}>
						{wsStatus === 'open' ? '实时通道已连接' : wsStatus === 'connecting' ? '连接中…' : '通道断开（自动重连）'}
					</Tag>
				</Space>
				<Space>
					<Typography.Text type="secondary" style={{ fontSize: 12 }}>
						{sys?.home}
					</Typography.Text>
				</Space>
			</div>

			{/* 系统概览 */}
			<div style={{ marginBottom: 12 }}>
				<SystemOverview info={sys} loading={sysLoading} onRefresh={loadSys} />
			</div>

			{/* 扫描控制区 */}
			<Card size="small" style={{ marginBottom: 12 }} title={<span>扫描目标</span>} styles={{ body: { padding: 14 } }}>
				<Space direction="vertical" size={10} style={{ width: '100%' }}>
					<Space wrap>
						<Button icon={<FolderOpenOutlined />} onClick={pickDir} disabled={running}>
							选择目录
						</Button>
						<Button icon={<FolderOpenOutlined />} onClick={pickFile} disabled={running}>
							选择文件
						</Button>
						<Input
							style={{ width: 380 }}
							placeholder={
								plat === 'win32'
									? '或直接输入路径，如 C:\\Users\\me\\AppData\\Local（支持多个，回车添加）'
									: '或直接输入路径，如 ~/Library（支持多个，回车添加）'
							}
							value={pathInput}
							onChange={(e) => setPathInput(e.target.value)}
							onPressEnter={() => {
								addPath(pathInput)
								setPathInput('')
							}}
							disabled={running}
						/>
						<Button
							type="primary"
							icon={<ScanOutlined />}
							onClick={startScan}
							loading={running}
							disabled={paths.length === 0 && !pathInput.trim()}
						>
							开始扫描
						</Button>
						{running && (
							<Button danger icon={<StopOutlined />} onClick={cancelScan}>
								取消
							</Button>
						)}
					</Space>

					{/* 已选路径 */}
					{paths.length > 0 && (
						<Space wrap size={6}>
							{paths.map((p) => (
								<Tag
									key={p}
									closable={!running}
									onClose={() => setPaths((prev) => prev.filter((x) => x !== p))}
									color="geekblue"
									variant="filled"
									style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11 }}
								>
									{tildify(p, sys?.home ?? '')}
								</Tag>
							))}
							<a onClick={() => setPaths([])} style={{ fontSize: 12 }}>
								清空
							</a>
						</Space>
					)}

					{/* 快捷入口 */}
					<Space wrap size={6}>
						<Typography.Text type="secondary" style={{ fontSize: 12 }}>
							常用位置：
						</Typography.Text>
						{quickPaths.map((q) => (
							<Tooltip key={q.path} title={q.hint}>
								<Tag
									variant="filled"
									style={{ cursor: 'pointer', fontSize: 11 }}
									onClick={() => !running && addPath(q.path)}
									color={paths.includes(q.path) ? 'blue' : undefined}
								>
									{q.label}
								</Tag>
							</Tooltip>
						))}
					</Space>

					<Space wrap size={16}>
						<Space size={6}>
							<Typography.Text type="secondary" style={{ fontSize: 12 }}>
								树深度
							</Typography.Text>
							<Segmented
								size="small"
								value={maxDepth}
								onChange={(v) => setMaxDepth(v as number)}
								options={[3, 5, 8, 12].map((n) => ({ label: `${n}`, value: n }))}
								disabled={running}
							/>
						</Space>
						<Space size={6}>
							<Typography.Text type="secondary" style={{ fontSize: 12 }}>
								线程
							</Typography.Text>
							<Segmented
								size="small"
								value={workers}
								onChange={(v) => setWorkers(v as number)}
								options={[2, 4, 8, 12, 16]
									.filter((n) => n <= (navigator.hardwareConcurrency || 8))
									.map((n) => ({ label: `${n}`, value: n }))
									.concat(navigator.hardwareConcurrency > 16 ? [{ label: '16', value: 16 }] : [])}
								disabled={running}
							/>
						</Space>
						<Space size={6}>
							<Typography.Text type="secondary" style={{ fontSize: 12 }}>
								限同卷
							</Typography.Text>
							<Segmented
								size="small"
								value={sameDevice ? 'on' : 'off'}
								onChange={(v) => setSameDevice(v === 'on')}
								options={[
									{ label: '开', value: 'on' },
									{ label: '关', value: 'off' },
								]}
								disabled={running}
							/>
						</Space>
						<Typography.Text type="secondary" style={{ fontSize: 11 }}>
							提示：扫描{plat === 'win32' ? ' C:\\Users 或整盘 C:\\' : ' /Users、/'} 这类大目录建议线程 8+
							并耐心等待；权限不足的目录会被跳过并计入"读取失败"
						</Typography.Text>
					</Space>
				</Space>
			</Card>

			{/* 进度 */}
			<LiveScan progress={progress} result={result} running={running} workers={workers} onCancel={cancelScan} />

			{/* 结果 */}
			{result ? (
				<Card
					size="small"
					style={maximized ? { position: 'fixed', inset: 0, zIndex: 100, overflow: 'auto', borderRadius: 0 } : undefined}
					title={
						<Space>
							<span>扫描结果</span>
							<Tag variant="filled" color="green">
								{humanSize(result.totalSize)}
							</Tag>
							<Tag variant="filled">{`${humanCount(result.totalFiles)} 文件`}</Tag>
							<Tag variant="filled">{`${humanCount(result.totalDirs)} 目录`}</Tag>
							<Tag variant="filled">{`${humanDuration(result.elapsedMs)}`}</Tag>
							{result.errors > 0 && (
								<Tooltip title={result.errorSamples.join('\n')}>
									<Tag variant="filled" color="red">{`${result.errors} 项读取失败`}</Tag>
								</Tooltip>
							)}
							{result.aborted && (
								<Tag variant="filled" color="orange">
									已取消（结果不完整）
								</Tag>
							)}
						</Space>
					}
					extra={
						<Space size={8}>
							<Segmented
								size="small"
								value={tab}
								onChange={(v) => setTab(v as typeof tab)}
								options={[
									{ label: '目录树', value: 'tree' },
									{ label: `大文件 ${result.topFiles.length}`, value: 'files' },
									{ label: `废纸篓 ${trash.length}`, value: 'trash' },
								]}
							/>
							<Tooltip title={maximized ? '退出全屏（Esc）' : '全屏查看'}>
								<Button
									size="small"
									type="text"
									icon={maximized ? <CompressOutlined /> : <ExpandOutlined />}
									onClick={() => setMaximized((v) => !v)}
								/>
							</Tooltip>
						</Space>
					}
					styles={{ body: { padding: 0 } }}
				>
					{tab === 'tree' && (
						<div>
							{treeSel.length > 0 && (
								<div
									style={{
										padding: '8px 14px',
										borderBottom: '1px solid rgba(255,255,255,0.08)',
										display: 'flex',
										justifyContent: 'space-between',
										alignItems: 'center',
									}}
								>
									<Typography.Text style={{ fontSize: 12 }}>
										已选 {treeSel.length} 项，共{' '}
										<Typography.Text strong style={{ color: '#ff9c6e' }}>
											{humanSize(treeRows.reduce((s, r) => s + r.size, 0))}
										</Typography.Text>
									</Typography.Text>
									<Space size={8}>
										<Button size="small" icon={<ExportOutlined />} onClick={() => treeRows[0] && reveal(treeRows[0].path)}>
											在{fileManagerName}显示
										</Button>
										<Button
											size="small"
											danger
											icon={<DeleteOutlined />}
											loading={busy}
											onClick={trashSelectedTree}
										>
											移入废纸篓（{treeSel.length}）
										</Button>
									</Space>
								</div>
							)}
							<DirectoryTreeTable
								roots={roots}
								home={sys?.home ?? ''}
								scanId={`${scanId}`}
								maximized={maximized}
								selectedKeys={treeSel}
								onSelect={(keys, rows) => {
									setTreeSel(keys)
									setTreeRows(rows)
								}}
								rootTotal={total}
							/>
						</div>
					)}

					{tab === 'files' && (
						<TopFilesTable
							files={result.topFiles}
							home={sys?.home ?? ''}
							selected={fileSel}
							onSelect={setFileSel}
							onTrash={confirmTrash}
							onReveal={reveal}
							busy={busy}
							fileManager={fileManagerName}
							maximized={maximized}
							onToggleMaximize={() => setMaximized((v) => !v)}
							pageSize={filePageSize}
							onPageSizeChange={setFilePageSize}
						/>
					)}

					{tab === 'trash' && (
						<TrashPanel
							items={trash}
							busy={busy}
							trashDir={sys?.trashDir}
							platform={plat}
							onRefresh={loadTrash}
							onRestore={async (list) => {
								setBusy(true)
								try {
									const r = await api.restore(list)
									const ok = r.results.filter((x) => x.ok).length
									message.success(`已还原 ${ok} 项`)
									loadTrash()
								} catch (e) {
									message.error((e as Error).message)
								} finally {
									setBusy(false)
								}
							}}
							onPurge={async (list) => {
								setBusy(true)
								try {
									const r = await api.purge(list)
									const ok = r.results.filter((x) => x.ok).length
									message.success(`已彻底删除 ${ok} 项`)
									loadTrash()
									loadSys()
								} catch (e) {
									message.error((e as Error).message)
								} finally {
									setBusy(false)
								}
							}}
						/>
					)}
				</Card>
			) : (
				!running && (
					<Card size="small" styles={{ body: { padding: 40 } }}>
						<Empty
							image={Empty.PRESENTED_IMAGE_SIMPLE}
							description={
								<Space direction="vertical" size={4}>
									<Typography.Text type="secondary">选择目录或文件后点击「开始扫描」</Typography.Text>
									<Typography.Text type="secondary" style={{ fontSize: 12 }}>
										大目录请把线程调到接近 CPU 核数（本机 {sys?.cpuCount ?? '?'} 核）
									</Typography.Text>
								</Space>
							}
						/>
					</Card>
				)
			)}

			{/* 免责声明 + 系统级保护清单（页面最下方） */}
			<Disclaimer rules={protection} platform={plat} />
		</div>
	)
}

export default App
