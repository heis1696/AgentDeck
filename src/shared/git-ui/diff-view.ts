// 差异对照：diff 行切分与并排（side-by-side）行模型构建。

/* ============================================================
   左右分栏 Diff 纯对齐模型（渲染层与 smoke 共用）
   ============================================================ */

export type SideBySideCellKind = 'ctx' | 'del' | 'add' | 'empty'
export interface SideBySideRow {
  kind: 'hunk' | 'pair'
  /** kind='hunk' 时的 hunk 头部原文 */
  hunkText?: string
  /** kind='hunk' 时的 0-based hunk 索引（供块级暂存/取消暂存/丢弃使用） */
  hunkIndex?: number
  /** kind='pair' 时所属的 0-based hunk 索引（供行级勾选使用） */
  lineHunkIndex?: number
  oldNo?: number
  oldText?: string
  oldKind: SideBySideCellKind
  /** kind='pair' 且 oldKind='del' 时，在当前 hunk 内的 0-based 变更行索引 */
  oldLineIndex?: number
  newNo?: number
  newText?: string
  newKind: SideBySideCellKind
  /** kind='pair' 且 newKind='add' 时，在当前 hunk 内的 0-based 变更行索引 */
  newLineIndex?: number
}
/**
 * 按 LF（`\n`）拆分 Diff 文本行，最多剥离每行末尾的一个 `\r`。
 * 严禁按裸 `\r` 切行，确保与补丁解析器（patch.ts）对 `@@` Hunk 序号的计数完全一致。
 */
export function splitDiffLines(diff: string): string[] {
  if (!diff) return []
  const lines = diff.split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  return lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
}
/**
 * 将 unified diff 转为左右分栏对齐行模型：
 * - 连续的删除段与紧随其后的新增段按索引成对并排展示，短侧补 empty 占位；
 * - 上下文行双侧同时展示；
 * - 忽略 diff --git / index / --- / +++ 元数据头，保留 @@ hunk 锚点；
 * - 为每条变更行标注与 patch.ts 严格对齐的 hunk 内 0-based 行索引。
 */
export function buildSideBySideDiff(diff: string): SideBySideRow[] {
  if (!diff) return []
  const rawLines = splitDiffLines(diff)

  const rows: SideBySideRow[] = []
  let oldNo = 0
  let newNo = 0
  let hunkIndex = 0
  let currentHunk = -1
  let hunkLineIdx = 0
  let delBuf: Array<{ no: number; text: string; lineIndex: number }> = []
  let addBuf: Array<{ no: number; text: string; lineIndex: number }> = []

  const flushChanges = () => {
    if (!delBuf.length && !addBuf.length) return
    const len = Math.max(delBuf.length, addBuf.length)
    for (let i = 0; i < len; i++) {
      const d = delBuf[i]
      const a = addBuf[i]
      rows.push({
        kind: 'pair',
        ...(currentHunk >= 0 ? { lineHunkIndex: currentHunk } : {}),
        ...(d ? { oldNo: d.no, oldText: d.text, oldKind: 'del' as const, oldLineIndex: d.lineIndex } : { oldKind: 'empty' as const }),
        ...(a ? { newNo: a.no, newText: a.text, newKind: 'add' as const, newLineIndex: a.lineIndex } : { newKind: 'empty' as const })
      })
    }
    delBuf = []
    addBuf = []
  }

  for (const raw of rawLines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
    if (hunk) {
      flushChanges()
      oldNo = Number(hunk[1])
      newNo = Number(hunk[2])
      currentHunk = hunkIndex
      hunkLineIdx = 0
      rows.push({ kind: 'hunk', hunkText: raw, hunkIndex: hunkIndex++, oldKind: 'empty', newKind: 'empty' })
      continue
    }
    if (
      raw.startsWith('diff --git ')
      || raw.startsWith('diff --cc ')
      || raw.startsWith('index ')
      || raw.startsWith('--- ')
      || raw.startsWith('+++ ')
      || raw.startsWith('new file mode')
      || raw.startsWith('deleted file mode')
      || raw.startsWith('old mode ')
      || raw.startsWith('new mode ')
      || raw.startsWith('similarity index')
      || raw.startsWith('rename from ')
      || raw.startsWith('rename to ')
      || raw.startsWith('Binary files')
      || raw.startsWith('\\ No newline')
    ) {
      if (raw.startsWith('diff --')) currentHunk = -1
      continue
    }
    if (currentHunk < 0) continue
    if (raw.startsWith('-')) {
      delBuf.push({ no: oldNo++, text: raw.slice(1), lineIndex: hunkLineIdx++ })
      continue
    }
    if (raw.startsWith('+')) {
      addBuf.push({ no: newNo++, text: raw.slice(1), lineIndex: hunkLineIdx++ })
      continue
    }
    flushChanges()
    hunkLineIdx++
    const text = raw.startsWith(' ') ? raw.slice(1) : raw
    rows.push({
      kind: 'pair',
      ...(currentHunk >= 0 ? { lineHunkIndex: currentHunk } : {}),
      oldNo: oldNo++,
      oldText: text,
      oldKind: 'ctx',
      newNo: newNo++,
      newText: text,
      newKind: 'ctx'
    })
  }
  flushChanges()
  return rows
}
