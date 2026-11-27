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
import type { ProgressPayload, ScanResult, SysInfo, TrashEntry, TrashProgressPayload, TreeNodeData } from '../shared/types'
import { api, openEvents, type WsMessage, type WsStatus } from './lib/api'
import { humanCount, humanDuration, humanSize, tildify, trimPath } from './lib/format'
import SystemOverview from './components/SystemOverview'
import LiveScan from './components/LiveScan'
import DirectoryTreeTable, { type TreeRow } from './components/DirectoryTreeTable'
import TopFilesTable from './components/TopFilesTable'
import Disclaimer, { type ProtectionRules } from './components/Disclaimer'
import TrashPanel from './components/TrashPanel'
import TrashProgressBar from './components/TrashProgressBar'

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
	/** 服务端返回的废纸篓目录（/api/trash 直接给，不再顺带跑一次 collectSysInfo） */
	const [trashDir, setTrashDir] = React.useState<string | undefined>(undefined)
	// 服务端返回的受保护路径清单（用于页面底部免责声明展示）
	const [protection, setProtection] = React.useState<ProtectionRules | null>(null)
	/** 是否有废纸篓批量操作正在进行（本地乐观态，点下去立刻生效） */
	const [busy, setBusy] = React.useState(false)
	/** 批量操作的实时进度（服务端 SSE 推来，字节级） */
	const [trashProgress, setTrashProgress] = React.useState<TrashProgressPayload | null>(null)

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

	/**
	 * 拉取废纸篓列表。
	 *
	 * 竞态守卫：删除/还原过程中会有多次 trashChanged 触发刷新，而 /api/trash 的
	 * 响应顺序不保证 —— 慢的旧请求如果后到，就会把新结果覆盖回去，用户看到的现象
	 * 正是「删完了数字又变回来 / 更新很慢」。用递增序号只接受最后一次请求的结果。
	 */
	const trashReqSeq = React.useRef(0)
	const loadTrash = React.useCallback(async () => {
		const seq = ++trashReqSeq.current
		try {
			const r = await api.trash()
			if (seq !== trashReqSeq.current) return // 有更新的请求在飞，丢弃这次结果
			setTrash(r.items)
			if (r.trashDir) setTrashDir(r.trashDir)
		} catch {
			/* 静默 */
		}
	}, [])

	/**
	 * 本地即时剪枝：SSE 告知某条目已经处理完，直接从列表里摘掉。
	 * 这样用户点「彻底删除」后能立刻看到那一行消失，而不是等下一次全量刷新。
	 */
	const pruneTrashEntry = React.useCallback((id: string) => {
		setTrash((prev) => (prev.some((i) => i.id === id) ? prev.filter((i) => i.id !== id) : prev))
	}, [])

	/** 单条大小后台算完：按 id 增量更新，不重拉整表 */
	const patchTrashSize = React.useCallback((id: string, size: number, sizeKnown: boolean) => {
		setTrash((prev) =>
			prev.some((i) => i.id === id) ? prev.map((i) => (i.id === id ? { ...i, size, sizeKnown } : i)) : prev,
		)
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
				} else if (msg.type === 'trashProgress') {
					setTrashProgress(msg.payload)
					// 完成后保留结果条一小会儿再自动淡出，让用户能看见「删完了，共释放多少」
					if (msg.payload.phase === 'done') {
						setBusy(false)
						window.setTimeout(() => setTrashProgress((cur) => (cur?.jobId === msg.payload.jobId ? null : cur)), 4000)
					}
				} else if (msg.type === 'trashChanged') {
					// 带 path 的是「单条已处理完」：先本地剪枝，立刻可见；
					// 再拉一次全量（由 loadTrash 的序号守卫保证不会被旧响应覆盖）。
					if (msg.path) {
						// 条目 id 就是废纸篓目录下的文件名，前端用它做 rowKey
						const name = msg.path.split(/[\\/]/).pop() ?? ''
						if (name) pruneTrashEntry(name)
					}
					loadTrash()
				} else if (msg.type === 'trashEntrySize') {
					patchTrashSize(msg.id, msg.size, msg.sizeKnown)
				}
			},
			setWsStatus,
		)
		wsRef.current = ws
		return () => ws.close()
	}, [message, loadTrash, loadSys, pruneTrashEntry, patchTrashSize])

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
	/**
	 * 废纸篓批量操作开始时的本地乐观态。
	 *
	 * 作用：让「点击 → 第一条 SSE 到达」这段空窗期也有进度条在显示。
	 * 这是「以为没反应」的核心修复点之一 —— 服务端第一条事件可能要等
	 * 上百毫秒甚至更久（尤其第一条是目录递归）。
	 */
	const beginTrashOp = React.useCallback((op: TrashProgressPayload['op'], paths: string[]) => {
		setBusy(true)
		setTrashProgress({
			jobId: 'local',
			op,
			phase: 'start',
			total: paths.length,
			done: 0,
			ok: 0,
			failed: 0,
			bytesDone: 0,
			bytesTotal: 0,
			current: paths[0],
			elapsedMs: 0,
		})
	}, [])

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
				// 先把乐观态打开：确认框关掉的瞬间就能看到进度条在动，
				// 不用等服务端第一条 SSE 到达（之前那段空白期正是「以为没反应」的来源）
				beginTrashOp('trash', targets)
				try {
					const r = await api.trashPaths(targets)
					const ok = r.results.filter((x) => x.ok).length
					const fail = r.results.filter((x) => !x.ok)
					if (ok > 0) message.success(`已移入废纸篓 ${ok} 项${r.bytesDone ? `（${humanSize(r.bytesDone)}）` : ''}`)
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
					// 服务端会推 phase='done' 让进度条自然收尾；这里兜底清掉本地占位态
					setTrashProgress((cur) => (cur?.jobId === 'local' ? null : cur))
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

			{/*
				废纸篓批量操作进度。放在结果卡片之外、且位于所有 tab 之上：
				彻底删除大目录时用户可能已经切到别的 tab，进度仍必须可见。
			*/}
			<TrashProgressBar progress={trashProgress} pending={busy} />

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
							trashDir={trashDir ?? sys?.trashDir}
							platform={plat}
							onRefresh={loadTrash}
							onRestore={async (list) => {
								beginTrashOp('restore', list)
								try {
									const r = await api.restore(list)
									const ok = r.results.filter((x) => x.ok).length
									const fail = r.results.filter((x) => !x.ok)
									if (ok > 0) message.success(`已还原 ${ok} 项`)
									if (fail.length) message.warning(`${fail.length} 项还原失败：${fail[0].message ?? ''}`)
									loadTrash()
								} catch (e) {
									message.error((e as Error).message)
								} finally {
									setBusy(false)
								}
							}}
							onPurge={async (list) => {
								beginTrashOp('purge', list)
								try {
									const r = await api.purge(list)
									const ok = r.results.filter((x) => x.ok).length
									const fail = r.results.filter((x) => !x.ok)
									const freed = r.bytesDone ?? 0
									if (ok > 0) {
										message.success(`已彻底删除 ${ok} 项${freed > 0 ? `，释放 ${humanSize(freed)}` : ''}`)
									}
									if (fail.length) message.warning(`${fail.length} 项未能删除：${fail[0].message ?? ''}`)
									// 已经删掉了，先剪本地列表，不必等全量刷新回来
									// （setTrash 是函数式更新，不会与 loadTrash 的结果打架）
									setTrash((prev) => prev.filter((i) => !list.includes(i.trashPath)))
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
