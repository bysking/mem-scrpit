import React from 'react'
import { Alert, Card, Col, Collapse, Row, Space, Tag, Typography } from 'antd'
import { SafetyCertificateOutlined, WarningOutlined } from '@ant-design/icons'

export type ProtectionRules = {
	platform: string
	system: string[]
	volume: string[]
	userCritical: string[]
	recycle: string[]
}

type Props = {
	rules: ProtectionRules | null
	/** 当前运行平台，用于文案 */
	platform: string
}

const RuleGroup: React.FC<{ title: string; color: string; items: string[] }> = ({ title, color, items }) => (
	<Col xs={24} md={12}>
		<Space direction="vertical" size={4} style={{ width: '100%' }}>
			<Tag variant="filled" color={color} style={{ fontSize: 11 }}>
				{title}
			</Tag>
			<ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, lineHeight: 1.9, color: '#8b93a7' }}>
				{items.map((it) => (
					<li key={it} style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11.5 }}>
						{it}
					</li>
				))}
			</ul>
		</Space>
	</Col>
)

/**
 * 免责声明 + 受保护路径清单。
 * 放在页面最下方：既告知法律免责，也让用户明确知道工具会拒绝删除哪些系统目录。
 */
const Disclaimer: React.FC<Props> = ({ rules, platform }) => {
	const isWin = platform === 'win32'

	return (
		<div style={{ marginTop: 20 }} id="disclaimer">
			<Alert
				type="warning"
				showIcon
				icon={<WarningOutlined />}
				style={{ marginBottom: 12, borderRadius: 8 }}
				message={<span style={{ fontSize: 13, fontWeight: 600 }}>免责声明 / Disclaimer</span>}
				description={
					<div style={{ fontSize: 12, lineHeight: 1.9, color: '#c8cdd6' }}>
						<p style={{ margin: '0 0 6px' }}>
							本工具仅提供磁盘占用分析与文件整理能力，<b>不保证任何清理建议的正确性、完整性或安全性</b>。
							使用本工具即表示你理解并同意：所有删除操作均由你本人主动选择与确认，由此产生的数据丢失、
							系统损坏、软件异常、业务中断或其他任何直接或间接损失，<b>全部由使用者自行承担</b>，
							本工具作者与贡献者不承担任何责任。
						</p>
						<p style={{ margin: '0 0 6px' }}>
							删除的文件一律先移入{isWin ? '本工具自管理的废纸篓（%LOCALAPPDATA%\\DiskSweeper\\Trash）' : '系统废纸篓'}
							，但"彻底删除"以及清空废纸篓后<b>无法恢复</b>。请务必在删除前确认目标路径，并在重要操作前完成备份。
							不建议在<b>非系统盘以外的关键业务目录</b>上批量删除，也不建议在生产环境中使用。
						</p>
						<p style={{ margin: 0 }}>
							本软件按 <b>MIT License</b> 分发，<b>不附带任何明示或暗示的担保</b>，包括但不限于适销性、
							特定用途适用性与非侵权保证。若你不接受上述条款，请立即停止使用并删除本工具。
						</p>
					</div>
				}
			/>

			<Card
				size="small"
				title={
					<Space>
						<SafetyCertificateOutlined style={{ color: '#52c41a' }} />
						<span>系统级保护机制</span>
						<Tag variant="filled" color="green" style={{ fontSize: 11 }}>
							{isWin ? 'Windows' : platform === 'darwin' ? 'macOS' : platform}
						</Tag>
						<Tag variant="filled" style={{ fontSize: 11 }}>
							服务端强制拦截
						</Tag>
					</Space>
				}
				styles={{ body: { padding: '12px 14px' } }}
			>
				<Typography.Text type="secondary" style={{ fontSize: 12 }}>
					下列路径在<b>服务端</b>做规则校验（前端无法绕过），命中时直接拒绝删除并返回原因。规则按路径归一化
					（大小写不敏感、忽略尾斜杠、Windows 忽略盘符）匹配，因此任意盘符下同样生效。
				</Typography.Text>

				<div style={{ marginTop: 10 }}>
					{rules ? (
						<Row gutter={[16, 10]}>
							<RuleGroup title="系统目录（含全部子目录）" color="red" items={rules.system} />
							<RuleGroup title="卷 / 盘根目录" color="volcano" items={rules.volume} />
							<RuleGroup title="用户关键目录" color="gold" items={rules.userCritical} />
							<RuleGroup title="回收站目录本身" color="blue" items={rules.recycle} />
						</Row>
					) : (
						<Typography.Text type="secondary" style={{ fontSize: 12 }}>
							正在读取保护规则…
						</Typography.Text>
					)}
				</div>

				<Collapse
					size="small"
					ghost
					style={{ marginTop: 8 }}
					items={[
						{
							key: 'detail',
							label: <span style={{ fontSize: 12, color: '#8b93a7' }}>补充说明与豁免项</span>,
							children: (
								<div style={{ fontSize: 12, lineHeight: 1.9, color: '#8b93a7' }}>
									<div>
										· 回收站目录本身禁止删除，但其<b>内部条目</b>可以清空（这正是清理的正常用法）。
									</div>
									<div>
										· 部分位于受保护子树下、但确认可安全清理的位置有白名单豁免，
										例如{' '}
										<Typography.Text code style={{ fontSize: 11 }}>
											{isWin ? '%TEMP% 下级条目' : '/private/var/db/diagnostics'}
										</Typography.Text>
										、
										<Typography.Text code style={{ fontSize: 11 }}>
											{isWin ? 'AppData\\Local\\Temp' : '/usr/local（Homebrew）'}
										</Typography.Text>
										。
									</div>
									<div>
										· {isWin ? 'C:\\Windows.old 这类相似名' : '/usr/libfoo 这类相似名'}
										不会被前缀规则误伤，规则按路径分段边界匹配。
									</div>
									<div>· 删除父目录会连带子目录，因此请先确认父级路径本身不在保护清单内。</div>
									<div>
										·
										{isWin
											? '需要管理员权限的系统路径（如 C:\\Windows\\Temp）即使未在清单内，普通用户也通常无权删除，操作会失败但不会造成损坏；如需清理请以管理员身份启动。'
											: '需要更高权限的系统路径（如 /private/var/db）即使未在清单内，普通用户也通常无权删除，操作会失败但不会造成损坏。'}
									</div>
								</div>
							),
						},
					]}
				/>
			</Card>

			<div style={{ marginTop: 10, color: '#5c6370', fontSize: 11, lineHeight: 1.9 }}>
				<div>
					· 大小按磁盘实际占用块统计（{isWin ? 'Windows 无分配块信息时退化为文件逻辑大小' : 'macOS 用 st_blocks × 512，与 du 一致'}
					），不是文件逻辑大小；稀疏文件、压缩文件、{isWin ? 'NTFS 压缩' : 'APFS 克隆'}的数值会与"文件大小"不同。
				</div>
				<div>
					· 权限不足的目录会被跳过并计入"读取失败"
					{isWin ? '，扫 C:\\Windows 等目录请以管理员身份启动。' : '，需要时请用 sudo 启动服务。'}
				</div>
				<div>
					· Disk Sweeper 完全在本地运行，不联网、不上传任何文件路径或内容；扫描结果仅存在于你自己的浏览器与进程内存中。
				</div>
			</div>
		</div>
	)
}

export default Disclaimer
