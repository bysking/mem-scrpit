// 大小可信度校验：把 stat 的脏值挡在统计之外
//
// 背景（Windows 实测）：libuv 返回的 `st.blocks` 偶尔是未初始化的脏值，
// 例如一个真实 77 字节的文件返回 blocks=11736405003774394，
// `blocks * 512 = 6.0e18` 字节 —— 汇总后界面会显示「5466725 TB」。
// 该值仍是安全整数，所以只校验 Number.isSafeInteger 拦不住，必须再和逻辑大小比对。
//
// 判定规则（对文件与目录都成立）：
//  1. blocks / size 必须是有限的非负安全整数；
//  2. 分配量 blocks*512 不可能比逻辑大小大出一个簇以上，
//     超出 64 MB 余量即认定 blocks 不可信，退回 st.size。
// 目录自身分配量很小（几十 KB 量级），64 MB 余量对它同样适用。

const MAX_SAFE = Number.MAX_SAFE_INTEGER

/** 分配量允许超出逻辑大小的余量（块/簇对齐 + 元数据），超出即认为 blocks 是脏值 */
const ALLOC_SLACK_BYTES = 64 * 1024 * 1024

/** 是否是一个可信的字节数：有限、非负、且不超出安全整数范围 */
export const isTrustworthySize = (n: unknown): n is number =>
	typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= MAX_SAFE

/**
 * 取一个 stat 的「磁盘占用大小」，并挡住脏值。
 * blocks 不可信时退回 st.size；size 也不可信时按 0 计（该文件随后会被计入读取失败）。
 */
export function allocatedBytes(st: { size?: number | bigint; blocks?: number | bigint }): number {
	const size = Number(st.size ?? 0)
	const safeSize = isTrustworthySize(size) ? size : 0

	const blocks = Number(st.blocks ?? 0)
	if (!isTrustworthySize(blocks) || blocks === 0) return safeSize

	const alloc = blocks * 512
	if (!isTrustworthySize(alloc)) return safeSize
	// 关键校验：分配量不可能远大于逻辑大小（脏值往往大到离谱）
	if (alloc > safeSize + ALLOC_SLACK_BYTES) return safeSize
	return alloc
}

/**
 * 汇总兜底：把「不可信」的尺寸折算回 0。
 * worker 侧已经校验过单个文件，这里防的是累加溢出 / 意外的大数污染整棵树。
 */
export const sanitizeSize = (n: number): number => (isTrustworthySize(n) ? n : 0)
