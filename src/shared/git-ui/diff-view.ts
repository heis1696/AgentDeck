// 差异对照：diff 行切分、词级差异与并排（side-by-side）行模型构建。

/* ============================================================
   词级差异（渲染层与 smoke 共用，零依赖）
   ============================================================ */

/** 词级变化片段：相对对应侧文本的 [start, end) 字符区间 */
export interface WordDiffSegment {
  start: number
  end: number
}
export interface WordDiffResult {
  /** 旧文本中的变化片段（偏移相对 oldText） */
  old: WordDiffSegment[]
  /** 新文本中的变化片段（偏移相对 newText） */
  new: WordDiffSegment[]
}
/** 差异查看器的展示选项（对应 GitUiDiffRequest 的三个可选字段；默认值与补丁引擎的固定选项一致） */
export interface GitDiffViewOptions {
  contextLines: number
  ignoreWhitespace: boolean
  detectRenames: boolean
}

/** 中段超过该长度（字符数）时不再做词级差异，退化为只标公共前后缀 */
const WORD_DIFF_MAX_CHARS = 2000
/** 词级 token 数上限，超出同样退化（LCS 的 O(n·m) 保护） */
const WORD_DIFF_MAX_TOKENS = 400

/** 词级 token 边界：标识符/数字串（下划线独立成界，120_000 的 120 与 000 视为两个词）、空白串、其余单字符 */
function tokenizeWordBounds(text: string): Array<{ start: number; end: number }> {
  const bounds: Array<{ start: number; end: number }> = []
  const pattern = /[A-Za-z0-9]+|_|\s+|[^A-Za-z0-9_\s]/g
  for (const match of text.matchAll(pattern)) bounds.push({ start: match.index, end: match.index + match[0].length })
  return bounds
}

/** 把变化区间吸附到 token 边界：起端向外扩到所在 token 起点，末端扩到所在 token 终点（视觉基准原型按词标注） */
function snapToWordBounds(text: string, bounds: Array<{ start: number; end: number }>, start: number, end: number): { start: number; end: number } {
  if (start >= end) return { start, end }
  for (const bound of bounds) {
    if (start >= bound.start && start < bound.end && bound.start < start) start = bound.start
    if (end > bound.start && end <= bound.end && bound.end > end) end = bound.end
  }
  return { start, end }
}

/** 把文本切成词级 token：标识符/数字串、下划线、空白串、其余按单字符（CJK 等落到字符粒度） */
function tokenizeForWordDiff(text: string): string[] {
  return text.match(/[A-Za-z0-9]+|_|\s+|[^A-Za-z0-9_\s]/g) ?? []
}

/** token 序列 LCS：返回两侧每个 token 是否属于变化片段 */
function diffTokenFlags(a: string[], b: string[]): { aChanged: boolean[]; bChanged: boolean[] } {
  const n = a.length
  const m = b.length
  const width = m + 1
  // 后缀式 LCS：dp[i][j] = a[i..] 与 b[j..] 的 LCS 长度
  const dp = new Uint16Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] = a[i] === b[j]
        ? dp[(i + 1) * width + j + 1] + 1
        : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1])
    }
  }
  const aChanged = new Array<boolean>(n).fill(true)
  const bChanged = new Array<boolean>(m).fill(true)
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      aChanged[i] = false
      bChanged[j] = false
      i++
      j++
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) i++
    else j++
  }
  return { aChanged, bChanged }
}

function changedSegments(tokens: string[], changed: boolean[], offset: number): WordDiffSegment[] {
  const segments: WordDiffSegment[] = []
  let pos = 0
  let start = -1
  for (let index = 0; index < tokens.length; index++) {
    const next = pos + tokens[index].length
    if (changed[index]) {
      if (start < 0) start = pos
    } else if (start >= 0) {
      segments.push({ start: start + offset, end: pos + offset })
      start = -1
    }
    pos = next
  }
  if (start >= 0) segments.push({ start: start + offset, end: pos + offset })
  return segments
}

/**
 * 词级差异：先剥离公共前后缀，再把两侧中段吸附到词（token）边界后做词级 LCS；
 * 中段过长或 token 过多时退化为只标公共前后缀（中段整体视为变化）。
 * 验收例：'…120_000'→'…180_000' 只标出 120 / 180；'{ timeoutMs })'→'{ timeoutMs, signal })' 只标出新侧的 ', signal'。
 */
export function computeWordDiff(oldText: string, newText: string): WordDiffResult {
  const minLen = Math.min(oldText.length, newText.length)
  let prefix = 0
  while (prefix < minLen && oldText[prefix] === newText[prefix]) prefix++
  let suffix = 0
  while (suffix < minLen - prefix && oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]) suffix++
  const oldBounds = tokenizeWordBounds(oldText)
  const newBounds = tokenizeWordBounds(newText)
  const oldMid = snapToWordBounds(oldText, oldBounds, prefix, oldText.length - suffix)
  const newMid = snapToWordBounds(newText, newBounds, prefix, newText.length - suffix)
  const oldBody = oldText.slice(oldMid.start, oldMid.end)
  const newBody = newText.slice(newMid.start, newMid.end)
  const whole = (): WordDiffResult => ({
    old: oldBody.length ? [oldMid] : [],
    new: newBody.length ? [newMid] : []
  })
  if (!oldBody.length && !newBody.length) return { old: [], new: [] }
  if (oldBody.length > WORD_DIFF_MAX_CHARS || newBody.length > WORD_DIFF_MAX_CHARS) return whole()
  const oldTokens = tokenizeForWordDiff(oldBody)
  const newTokens = tokenizeForWordDiff(newBody)
  if (oldTokens.length > WORD_DIFF_MAX_TOKENS || newTokens.length > WORD_DIFF_MAX_TOKENS) return whole()
  const { aChanged, bChanged } = diffTokenFlags(oldTokens, newTokens)
  return { old: changedSegments(oldTokens, aChanged, oldMid.start), new: changedSegments(newTokens, bChanged, newMid.start) }
}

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
  /** 词级变化片段（偏移相对 oldText/newText）；仅相似度配对成功的行有值 */
  oldWords?: WordDiffSegment[]
  newWords?: WordDiffSegment[]
}

/** 配对用的变更行缓冲项 */
interface ChangeLine {
  no: number
  text: string
  lineIndex: number
  /** raw 行号仅 computeUnifiedWordDiff 使用（定位统一视图中的原始行） */
  raw?: number
}

/**
 * 相似度配对阈值：字符二元组 Dice ≥ 0.5 视为同一处修改的新旧行。
 * 0.5 与常见文本比对库（difflib ratio 等）的“半数相似”经验值一致：
 * 改名/改字面量的代码行普遍在 0.6 以上，整行重写普遍低于 0.3。
 */
const PAIR_SIMILARITY_THRESHOLD = 0.5
/** 相似度矩阵规模上限（单元格数），超出退回按序配对，保护巨型改动块 */
const PAIR_MATRIX_MAX_CELLS = 100_000

/** 字符二元组 Dice 相似度（先归并空白，缩进差异不影响配对） */
function diceBigramSimilarity(a: string, b: string): number {
  const na = a.trim().replace(/\s+/g, ' ')
  const nb = b.trim().replace(/\s+/g, ' ')
  if (na === nb) return 1
  if (na.length < 2 || nb.length < 2) return 0
  const grams = new Map<string, number>()
  for (let index = 0; index < na.length - 1; index++) {
    const gram = na.slice(index, index + 2)
    grams.set(gram, (grams.get(gram) ?? 0) + 1)
  }
  let common = 0
  for (let index = 0; index < nb.length - 1; index++) {
    const gram = nb.slice(index, index + 2)
    const count = grams.get(gram) ?? 0
    if (count > 0) {
      common++
      grams.set(gram, count - 1)
    }
  }
  return (2 * common) / (na.length - 1 + nb.length - 1)
}

/**
 * 连续删除段与新增段的配对：单调（不交叉）对齐 DP，最大化总相似度，
 * 只允许相似度达阈值的行配对；一个候选都没有时返回空（调用方退回按序配对）。
 */
function matchChangedPairs(del: ChangeLine[], add: ChangeLine[]): Array<[number, number]> {
  const n = del.length
  const m = add.length
  if (!n || !m || n * m > PAIR_MATRIX_MAX_CELLS) return []
  const score = new Float64Array(n * m)
  let anyPair = false
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      const value = diceBigramSimilarity(del[i].text, add[j].text)
      score[i * m + j] = value
      if (value >= PAIR_SIMILARITY_THRESHOLD) anyPair = true
    }
  }
  if (!anyPair) return []
  const width = m + 1
  const best = new Float64Array((n + 1) * width)
  const move = new Uint8Array((n + 1) * width) // 0=跳过删除行 1=跳过新增行 2=配对
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const skipDel = best[(i - 1) * width + j]
      const skipAdd = best[i * width + j - 1]
      const value = score[(i - 1) * m + j - 1]
      const pair = value >= PAIR_SIMILARITY_THRESHOLD ? best[(i - 1) * width + j - 1] + value : -1
      let chosen = skipDel
      let step = 0
      if (skipAdd > chosen) {
        chosen = skipAdd
        step = 1
      }
      if (pair > chosen) {
        chosen = pair
        step = 2
      }
      best[i * width + j] = chosen
      move[i * width + j] = step
    }
  }
  const pairs: Array<[number, number]> = []
  let i = n
  let j = m
  while (i > 0 && j > 0) {
    const step = move[i * width + j]
    if (step === 2) {
      pairs.push([i - 1, j - 1])
      i--
      j--
    } else if (step === 1) j--
    else i--
  }
  return pairs.reverse()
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
 * - 连续的删除段与紧随其后的新增段按内容相似度配对并排展示（不交叉的单调对齐，
 *   阈值见 PAIR_SIMILARITY_THRESHOLD）；相似度全部低于阈值时退回按索引成对，
 *   未配对的行独占一行，另一侧留 empty 占位；
 * - 配对成功的行附带词级变化片段（oldWords / newWords）；
 * - 上下文行双侧同时展示；
 * - 忽略 diff --git / index / --- / +++ 元数据头，保留 @@ hunk 锚点；
 * - 为每条变更行标注与 patch.ts 严格对齐的 hunk 内 0-based 行索引
 *   （配对只影响呈现，不改编号：oldLineIndex / newLineIndex / lineHunkIndex 与旧实现完全一致）。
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
  let delBuf: ChangeLine[] = []
  let addBuf: ChangeLine[] = []

  const emitPair = (d: ChangeLine | undefined, a: ChangeLine | undefined) => {
    rows.push({
      kind: 'pair',
      ...(currentHunk >= 0 ? { lineHunkIndex: currentHunk } : {}),
      ...(d ? { oldNo: d.no, oldText: d.text, oldKind: 'del' as const, oldLineIndex: d.lineIndex } : { oldKind: 'empty' as const }),
      ...(a ? { newNo: a.no, newText: a.text, newKind: 'add' as const, newLineIndex: a.lineIndex } : { newKind: 'empty' as const })
    })
  }

  const flushChanges = () => {
    if (!delBuf.length && !addBuf.length) return
    const pairs = matchChangedPairs(delBuf, addBuf)
    if (!pairs.length) {
      // 无任何相似配对（整块重写 / 单侧为空）：退回按索引成对，保持历史行为
      const len = Math.max(delBuf.length, addBuf.length)
      for (let i = 0; i < len; i++) emitPair(delBuf[i], addBuf[i])
    } else {
      let delPos = 0
      let addPos = 0
      for (const [i, j] of pairs) {
        while (delPos < i) emitPair(delBuf[delPos++], undefined)
        while (addPos < j) emitPair(undefined, addBuf[addPos++])
        const d = delBuf[i]
        const a = addBuf[j]
        const words = computeWordDiff(d.text, a.text)
        rows.push({
          kind: 'pair',
          ...(currentHunk >= 0 ? { lineHunkIndex: currentHunk } : {}),
          oldNo: d.no,
          oldText: d.text,
          oldKind: 'del',
          oldLineIndex: d.lineIndex,
          ...(words.old.length ? { oldWords: words.old } : {}),
          newNo: a.no,
          newText: a.text,
          newKind: 'add',
          newLineIndex: a.lineIndex,
          ...(words.new.length ? { newWords: words.new } : {})
        })
        delPos = i + 1
        addPos = j + 1
      }
      while (delPos < delBuf.length) emitPair(delBuf[delPos++], undefined)
      while (addPos < addBuf.length) emitPair(undefined, addBuf[addPos++])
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

/**
 * 统一（内联）视图的词级高亮：按与 buildSideBySideDiff 相同的相似度配对规则
 * 把相邻的删除段与新增段配对，返回 原始行索引 → 该行的词级变化片段。
 * 片段偏移相对去掉 +/- 前缀后的行内容。
 */
export function computeUnifiedWordDiff(diff: string): Map<number, WordDiffSegment[]> {
  const result = new Map<number, WordDiffSegment[]>()
  if (!diff) return result
  const rawLines = splitDiffLines(diff)
  let currentHunk = -1
  let delBuf: ChangeLine[] = []
  let addBuf: ChangeLine[] = []
  const flush = () => {
    if (!delBuf.length && !addBuf.length) return
    for (const [i, j] of matchChangedPairs(delBuf, addBuf)) {
      const words = computeWordDiff(delBuf[i].text, addBuf[j].text)
      if (words.old.length) result.set(delBuf[i].raw!, words.old)
      if (words.new.length) result.set(addBuf[j].raw!, words.new)
    }
    delBuf = []
    addBuf = []
  }
  for (let index = 0; index < rawLines.length; index++) {
    const raw = rawLines[index]
    if (/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.test(raw)) {
      flush()
      currentHunk = 0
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
      delBuf.push({ no: 0, text: raw.slice(1), lineIndex: 0, raw: index })
      continue
    }
    if (raw.startsWith('+')) {
      addBuf.push({ no: 0, text: raw.slice(1), lineIndex: 0, raw: index })
      continue
    }
    flush()
  }
  flush()
  return result
}
