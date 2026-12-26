// CommonMark 代码跨度（行内反引号）与围栏代码块（``` / ~~~）区间收集：
// 供 Markdown 协议标签扫描与 turnModel 派单去重共用，防止正文代码里的 `<continue>` / `<delegate>`
// 被误当真实协议标签卡片化或删改。零外部依赖，smoke-turn-model 可直接消费。
//
// 块级结构按 CommonMark 语义扫描（与 remark-parse 对齐过的行为面）：
//  - 围栏代码块：围栏前最多 3 个空格（相对容器内容列），引用块（含嵌套）与列表项内的围栏同样识别；
//  - 未闭合围栏：代码一直延伸到容器（引用块 / 列表项 / 文档）末尾，不越过容器边界；
//  - 缩进代码块：内容相对容器内容列缩进 ≥4 空格或 Tab；不能打断段落——紧跟段落或列表续行
//    （惰性续行）的缩进行保持段落身份，真实协议标签仍会被识别（这是比漏判更严重的误判，优先避免）；
//  - 列表续行、段落缩进续行不判为代码；空列表项隔一个空行后首个 ≥4 缩进的内容行按缩进代码块处理；
//  - CRLF 行尾：\r 视为行尾空白（CommonMark 行尾定义），空行/缩进判定与 LF 一致。
//
// 说明：评估过用 remark-parse（react-markdown 已依赖，renderer 可打包、无需新增依赖）解析出
// code 节点位置：51KB 文本上 parse 一次约 42ms，而本手写扫描约 0.57ms（旧实现 0.11ms），
// 流式高频调用（每帧全量重扫）不可接受，故保持手写 O(n) 扫描。

export interface CodeRange {
  start: number
  end: number
}

interface ItemCtx {
  qd: number
  contentCol: number
  empty: boolean
  blankSeen: boolean
}

interface LineInfo {
  start: number
  end: number
  nlEnd: number
  qd: number
  col: number
  firstQuoteCol: number
  firstNonWs: number
  firstNonWsCol: number
  contentStart: number
  blank: boolean
  fence: { char: string; count: number; col: number; offset: number } | null
  marker: { col: number; contentCol: number; empty: boolean } | null
}

function splitLines(text: string): LineInfo[] {
  const lines: LineInfo[] = []
  const n = text.length
  let i = 0
  while (i < n) {
    let nl = text.indexOf('\n', i)
    if (nl === -1) nl = n
    lines.push({ start: i, end: nl, nlEnd: nl < n ? nl + 1 : n } as LineInfo)
    i = nl < n ? nl + 1 : n
  }
  return lines
}

// 解析行结构：引用标记前缀、内容列（Tab 按 4 列制表位展开）、列表标记、围栏候选
function analyzeLine(text: string, line: LineInfo): void {
  const { start, end } = line
  let p = start
  let qd = 0
  let col = 0
  let firstQuoteCol = -1
  // 引用标记：最多 3 个前置空格 + '>' + 可选一个空格，可嵌套
  while (p < end) {
    let q = p
    let lead = 0
    while (q < end && lead < 3 && text[q] === ' ') { q++; lead++ }
    if (q >= end || text[q] !== '>') break
    if (qd === 0) firstQuoteCol = col + lead
    qd++
    q++
    col += lead + 1
    if (q < end && text[q] === ' ') { q++; col++ }
    p = q
  }
  line.qd = qd
  line.col = col
  line.firstQuoteCol = firstQuoteCol
  // 列表标记：≤3 空格后跟 -+* 或 1-9 位数字 + .)，之后必须是空白或行尾。
  // 嵌套列表的容器判定在扫描阶段做（相对父项内容列 ≤3）。
  line.marker = null
  {
    let m = p
    let sp = 0
    while (m < end && sp < 3 && text[m] === ' ') { m++; sp++ }
    const mc = text[m]
    let markerLen = 0
    if (mc === '-' || mc === '+' || mc === '*') {
      markerLen = 1
    } else if (mc >= '0' && mc <= '9') {
      let d = m
      while (d < end && d - m < 9 && text[d] >= '0' && text[d] <= '9') d++
      const dc = text[d]
      if (d > m && (dc === '.' || dc === ')')) markerLen = d - m + 1
    }
    if (markerLen > 0) {
      const after = m + markerLen
      let e = after
      let ws = 0
      while (e < end && (text[e] === ' ' || text[e] === '\t')) { e++; ws++ }
      // CRLF 行尾的 \r 不算内容缩进，仅越过
      if (e < end && text[e] === '\r') e++
      if (e >= end || ws > 0) {
        // 1-4 个空格计入内容缩进；超过 4 个只算 1 个（其余并入内容）；行尾按 1 个计
        const extra = ws > 0 ? (ws > 4 ? 1 : ws) : 1
        line.marker = { col: col + sp, contentCol: col + sp + markerLen + extra, empty: e >= end }
        p = after + extra
        col = line.marker.contentCol
      }
    }
  }
  line.contentStart = p
  // 内容缩进：空格 / Tab，Tab 前进到下一个 4 的倍数列；CRLF 行尾 \r 视为行尾空白
  let c = p
  let col2 = col
  while (c < end) {
    const ch = text[c]
    if (ch === ' ') { c++; col2++ }
    else if (ch === '\t') { c++; col2 += 4 - (col2 % 4) }
    else if (ch === '\r') { c++ }
    else break
  }
  line.firstNonWs = c
  line.firstNonWsCol = col2
  line.blank = c >= end && !line.marker
  line.fence = null
  if (c >= end) return
  // 围栏候选：只允许空格缩进（Tab 前导不是围栏），≥3 个同类字符，
  // 反引号围栏的 info string 不能再含反引号（否则是行内代码）。
  let f = c
  let fsp = 0
  while (f < end && text[f] === ' ') { f++; fsp++ }
  const fch = text[f]
  if (f < end && (fch === '`' || fch === '~')) {
    let count = 0
    while (f + count < end && text[f + count] === fch) count++
    if (count >= 3) {
      const info = text.slice(f + count, end)
      if (fch === '~' || !info.includes('`')) {
        line.fence = { char: fch, count, col: col2 + fsp, offset: f }
      }
    }
  }
}

function isHeadingLike(text: string, line: LineInfo): boolean {
  let p = line.contentStart
  let lead = 0
  while (p < line.end && lead < 3 && text[p] === ' ') { p++; lead++ }
  if (p >= line.end || text[p] !== '#') return false
  let h = 0
  while (p < line.end && h < 6 && text[p] === '#') { p++; h++ }
  return p >= line.end || text[p] === ' ' || text[p] === '\t' || text[p] === '\r'
}

// 主题分割线：只含空白与同一符号（-、*、_ 需 ≥3）。会打断段落，绝不是段落行。
// 注意 === 不在其中：等号线是 Setext 标题下划线（打断段落）还是普通段落续行，取决于上下文。
function isThematicLike(text: string, line: LineInfo): boolean {
  let p = line.contentStart
  let ch = ''
  let count = 0
  while (p < line.end) {
    const c = text[p]
    if (c === ' ' || c === '\t' || c === '\r') { p++; continue }
    if (!ch) ch = c
    else if (c !== ch) return false
    count++
    p++
  }
  return (ch === '-' || ch === '*' || ch === '_') && count >= 3
}

// 等号线是否构成 Setext 标题下划线：必须紧跟同容器（同引用深度、同列表嵌套）的段落、
// 中间无空行，且缩进到位（不是惰性续行）。否则等号线只是段落文本，后续缩进行仍是惰性续行。
function isSetextUnderline(text: string, line: LineInfo, lastPara: boolean, lastParaQd: number, blankSince: boolean, lastParaItemCount: number, lastParaMinCol: number, itemCount: number): boolean {
  let p = line.contentStart
  let count = 0
  while (p < line.end) {
    const c = text[p]
    if (c === ' ' || c === '\t' || c === '\r') { p++; continue }
    if (c !== '=') return false
    count++
    p++
  }
  if (count < 1) return false
  return lastPara && !blankSince && line.qd === lastParaQd && itemCount === lastParaItemCount && line.firstNonWsCol >= lastParaMinCol
}

export function collectCodeRanges(text: string): CodeRange[] {
  const n = text.length
  if (!n) return []
  const lines = splitLines(text)
  for (const line of lines) analyzeLine(text, line)
  const ranges: CodeRange[] = []
  const blockLine = new Array(lines.length).fill(false)
  const items: ItemCtx[] = []
  let lastPara = false
  let lastParaQd = 0
  let lastParaItemCount = 0
  let lastParaMinCol = 0
  let blankSince = false

  let idx = 0
  while (idx < lines.length) {
    const L = lines[idx]
    if (blockLine[idx]) { idx++; continue }
    // 主题分割线 / Setext 下划线（等号线的下划线身份依赖上下文）
    const thematic = isThematicLike(text, L)
    const setextHeading = isSetextUnderline(text, L, lastPara, lastParaQd, blankSince, lastParaItemCount, lastParaMinCol, items.length)
    // 惰性续行：上一个非空行是段落、中间无空行，且本行不开新块
    // （列表标记/标题/分割线/Setext 下划线/更深的引用标记都会打断段落）
    const lazy = lastPara && !blankSince && !L.marker && L.qd <= lastParaQd && !isHeadingLike(text, L) && !thematic && !setextHeading

    // 引用深度变浅：关闭更深引用里的列表项（惰性续行不关闭）
    while (items.length && items[items.length - 1].qd > L.qd && !(lazy && !L.fence)) items.pop()

    // 列表标记：先于空行判定（标记行即使只剩空白也是结构性行）
    let marker = L.marker
    if (marker) {
      const top = items[items.length - 1]
      if (top && top.qd === L.qd && marker.col > top.contentCol + 3) marker = null
    }
    if (marker) {
      while (items.length && items[items.length - 1].qd === L.qd && marker.col < items[items.length - 1].contentCol) items.pop()
      while (items.length && items[items.length - 1].qd < L.qd && L.firstQuoteCol < items[items.length - 1].contentCol) items.pop()
      const p0 = items[items.length - 1]
      if (p0 && p0.qd === L.qd && marker.col === p0.contentCol) items.pop()
      const parent = items[items.length - 1]
      if (parent && parent.qd === L.qd && marker.col > parent.contentCol) parent.empty = false
      items.push({ qd: L.qd, contentCol: marker.contentCol, empty: marker.empty, blankSeen: false })
    } else if (!L.blank) {
      // 非标记行：惰性续行留在列表项内，否则出栈
      while (items.length) {
        const topItem = items[items.length - 1]
        if (topItem.qd === L.qd) {
          if (L.firstNonWsCol >= topItem.contentCol) break
        } else if (topItem.qd > L.qd) {
          break
        } else if (L.firstQuoteCol >= topItem.contentCol) {
          break
        }
        if (lazy && !L.fence) break
        items.pop()
      }
    }

    // 围栏代码块
    const top0 = items[items.length - 1]
    const containerCol = top0 && top0.qd === L.qd ? top0.contentCol : L.col
    if (!L.blank && L.fence && L.fence.col - containerCol <= 3) {
      const itemCol = top0 && top0.qd === L.qd ? top0.contentCol : undefined
      let j = idx + 1
      let lastIn = idx
      let closed = -1
      while (j < lines.length) {
        const M = lines[j]
        if (M.qd < L.qd) break
        if (M.qd === L.qd) {
          if (itemCol !== undefined && !M.blank) {
            if (M.marker && M.marker.col <= itemCol) break
            if (!M.marker && M.firstNonWsCol < itemCol) break
          }
          if (M.fence && M.fence.char === L.fence.char && M.fence.count >= L.fence.count) {
            const rel = M.fence.col - (itemCol ?? M.col)
            if (rel >= 0 && rel <= 3) {
              let rest = M.fence.offset + M.fence.count
              while (rest < M.end && (text[rest] === ' ' || text[rest] === '\t' || text[rest] === '\r')) rest++
              if (rest >= M.end) { closed = j; break }
            }
          }
        } else if (itemCol !== undefined && !M.blank && M.firstQuoteCol < itemCol) {
          // 更深的引用从项内容列之前开引：列表项随之结束，未闭合围栏止于项尾
          break
        }
        lastIn = j
        j++
      }
      const endOffset = closed >= 0 ? lines[closed].nlEnd : lines[lastIn].end
      ranges.push({ start: L.start, end: endOffset })
      for (let k = idx; k <= (closed >= 0 ? closed : lastIn); k++) blockLine[k] = true
      idx = (closed >= 0 ? closed : lastIn) + 1
      lastPara = false
      continue
    }

    if (L.blank) {
      blankSince = true
      for (const it of items) it.blankSeen = true
      idx++
      continue
    }

    // 缩进代码块：相对容器内容列 ≥4（引用内相对引用内容列；列表项内相对项内容列）
    const top = items[items.length - 1]
    const inItem = top && top.qd === L.qd
    const contentCol = inItem ? top.contentCol : 0
    const relIndent = L.firstNonWsCol - (inItem ? top.contentCol : L.col)
    // 空列表项：隔一个空行后首个内容行缩进 ≥4（行缩进，相对引用内容列）即缩进代码块；
    // 标记行溢出（如 "-     x"）的缩进代码同样可以开始（标记行本身不是惰性续行）
    const emptyItemStart = inItem && top.empty && top.blankSeen && L.firstNonWsCol - L.col >= 4
    if ((!lazy || !!marker) && (relIndent >= 4 || emptyItemStart)) {
      if (inItem && top.empty) top.empty = false
      let j = idx + 1
      let end = L.end
      while (j < lines.length) {
        const M = lines[j]
        if (M.blank) { j++; continue }
        if (M.qd !== L.qd) break
        // 续行：空项起始的块按行缩进 ≥4 续；其余按相对容器内容列 ≥4 续。
        // 列表标记行按标记列（而非标记后内容列）计，避免 "  - x" 的标记内容列误续入代码块
        const relM = (M.marker ? M.marker.col : M.firstNonWsCol) - (emptyItemStart ? M.col : (inItem ? contentCol : M.col))
        if (relM < 4) break
        end = M.end
        j++
      }
      ranges.push({ start: L.start, end })
      for (let k = idx; k < j; k++) blockLine[k] = true
      idx = j
      lastPara = false
      continue
    }

    // 段落行判定（供惰性续行用）：围栏行/标题/分割线/Setext 下划线/缩进代码行/空列表标记都不是段落
    const paraLike = !(marker && marker.empty) && !isHeadingLike(text, L) && !thematic && !setextHeading
    if (paraLike) {
      // 惰性续行延续既有段落的容器身份（引用深度/列表嵌套），不开新段
      if (!lazy) {
        lastParaQd = L.qd
        lastParaItemCount = items.length
        lastParaMinCol = inItem && top ? top.contentCol : 0
      }
      lastPara = true
      blankSince = false
    } else lastPara = false
    if (inItem && top && L.firstNonWs < L.end && L.firstNonWsCol >= top.contentCol) top.empty = false
    idx++
  }

  // 行内代码跨度：等长连续反引号配对，不跨空行；块级代码区间内不扫描
  ranges.sort((a, b) => a.start - b.start || a.end - b.end)
  const blockAt = (pos: number): number => {
    // 返回覆盖 pos 的块级区间末位置，无则 -1
    let lo = 0
    let hi = ranges.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      const r = ranges[mid]
      if (pos < r.start) hi = mid - 1
      else if (pos >= r.end) lo = mid + 1
      else return r.end
    }
    return -1
  }
  const inlineRanges: CodeRange[] = []
  // 反查 offset 所在行：行内跨度跨行时若进入开新块的行（更深的引用/列表标记/标题/分割线），
  // 跨度随之终结——对齐 remark：未闭合反引号不跨越块边界认领远方的反引号
  const lineIndexOf = (offset: number): number => {
    let lo = 0
    let hi = lines.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1
      if (lines[mid].start <= offset) lo = mid
      else hi = mid - 1
    }
    return lo
  }
  const spanBlocks = (offset: number, spanQd: number): boolean => {
    const li = lineIndexOf(offset)
    if (li < 0) return false
    const L2 = lines[li]
    return L2.qd > spanQd || !!L2.marker || !!L2.fence || isHeadingLike(text, L2) || isThematicLike(text, L2)
  }
  let i = 0
  while (i < n) {
    const blockEnd = blockAt(i)
    if (blockEnd !== -1) { i = blockEnd; continue }
    const c = text[i]
    // 反斜杠转义：\` 与 \\（绝不跳过 \n）
    if (c === '\\' && i + 1 < n && (text[i + 1] === '`' || text[i + 1] === '\\')) {
      i += 2
      continue
    }
    if (c !== '`') { i++; continue }
    let tickLen = 0
    while (i + tickLen < n && text[i + tickLen] === '`') tickLen++
    const openEnd = i + tickLen
    const spanQd = lines[lineIndexOf(i)].qd
    let j = openEnd
    let closeEnd = -1
    while (j < n) {
      const inBlock = blockAt(j)
      if (inBlock !== -1) break
      if (text[j] === '\n') {
        let k = j + 1
        while (k < n && (text[k] === ' ' || text[k] === '\t' || text[k] === '\r')) k++
        if (k < n && text[k] === '\n') break
        if (spanBlocks(k, spanQd)) break
        j++
        continue
      }
      if (text[j] === '`') {
        let run = 0
        while (j + run < n && text[j + run] === '`') run++
        if (run === tickLen) { closeEnd = j + run; break }
        j += run
        continue
      }
      j++
    }
    if (closeEnd !== -1) {
      inlineRanges.push({ start: i, end: closeEnd })
      i = closeEnd
      continue
    }
    i = openEnd
  }

  const all = ranges.concat(inlineRanges).sort((a, b) => a.start - b.start || a.end - b.end)
  return all
}

export function codeRangeAt(index: number, ranges: readonly CodeRange[]): CodeRange | undefined {
  let lo = 0
  let hi = ranges.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const r = ranges[mid]
    if (index < r.start) hi = mid - 1
    else if (index >= r.end) lo = mid + 1
    else return r
  }
  return undefined
}
