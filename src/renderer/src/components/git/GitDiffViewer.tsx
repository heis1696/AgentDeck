import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronUp, Columns2, Copy, History, Minus, Plus, RotateCcw, Rows2, Search, SlidersHorizontal, WrapText } from 'lucide-react'
import type { ThemedToken } from 'shiki'
import { buildSideBySideDiff, computeUnifiedWordDiff, splitDiffLines, type GitDiffViewOptions, type GitHunkAction, type GitUiDiffData, type SideBySideCellKind, type WordDiffSegment } from '../../../../shared/git-ui'
import { ensureShikiLanguage, fileShikiLanguage, getSharedHighlighter } from '../../ui/shiki'
import { ui } from '../../ui/interaction-center'
import { GitTooltip } from './GitTooltip'

type Cell = {
  kind: SideBySideCellKind | 'meta'
  text: string
  number?: number
  /** 统一视图的旧行号与新行号 */
  oldNo?: number
  newNo?: number
  hunkIndex?: number
  lineIndex?: number
  /** 词级变化片段（偏移相对去掉 +/- 前缀后的 cell.text） */
  words?: WordDiffSegment[]
}
type Row = { cells: Cell[]; hunk?: boolean; hunkIndex?: number }

/** 「展开上下文」的行数升级阶梯（与差异选项菜单的分段一致） */
const CONTEXT_LADDER = [3, 10, 30, 100000]

function diffRows(diff: string, split: boolean, unifiedWords?: Map<number, WordDiffSegment[]>): Row[] {
  if (split) return buildSideBySideDiff(diff).map(row => row.kind === 'hunk'
    ? { hunk: true, hunkIndex: row.hunkIndex, cells: [{ kind: 'meta', text: row.hunkText ?? '' }] }
    : { cells: [
      { number: row.oldNo, kind: row.oldKind, text: row.oldText ?? '', hunkIndex: row.lineHunkIndex, lineIndex: row.oldLineIndex, ...(row.oldWords?.length ? { words: row.oldWords } : {}) },
      { number: row.newNo, kind: row.newKind, text: row.newText ?? '', hunkIndex: row.lineHunkIndex, lineIndex: row.newLineIndex, ...(row.newWords?.length ? { words: row.newWords } : {}) }
    ] })
  let inHunk = false
  let hunkIndex = 0
  let currentHunk = -1
  let hunkLineIdx = 0
  let oldNo = 0
  let newNo = 0
  const lines = splitDiffLines(diff)
  return lines.map((text, rawIndex) => {
    const hunk = text.startsWith('@@')
    const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text)
    const indexedHunk = !!range
    if (hunk) {
      inHunk = true
      oldNo = range ? Number(range[1]) : 0
      newNo = range ? Number(range[2]) : 0
      if (indexedHunk) {
        currentHunk = hunkIndex
        hunkLineIdx = 0
      } else {
        currentHunk = -1
      }
    }
    if (text.startsWith('diff --')) {
      inHunk = false
      currentHunk = -1
    }
    const noNewline = inHunk && text.startsWith('\\ No newline')
    const kind = !inHunk || hunk || noNewline ? 'meta' : text.startsWith('+') ? 'add' : text.startsWith('-') ? 'del' : 'ctx'
    let lineIndex: number | undefined
    if (inHunk && !hunk && !noNewline && currentHunk >= 0) {
      const idx = hunkLineIdx++
      if (kind === 'add' || kind === 'del') lineIndex = idx
    }
    const numbered = currentHunk >= 0 && kind !== 'meta'
    const numbers = numbered ? { oldNo: kind === 'add' ? undefined : oldNo++, newNo: kind === 'del' ? undefined : newNo++ } : {}
    const words = unifiedWords?.get(rawIndex)
    return {
      hunk,
      hunkIndex: indexedHunk ? hunkIndex++ : undefined,
      cells: [{ kind, text, ...numbers, ...(lineIndex !== undefined ? { hunkIndex: currentHunk, lineIndex } : {}), ...(words?.length ? { words } : {}) }]
    }
  })
}

/** 每片着色的行数：片间让出主线程，长 diff 先出纯文本再渐进上色 */
const HIGHLIGHT_CHUNK = 200

function useHighlight(rows: Row[], file: string, split: boolean) {
  const [colors, setColors] = useState(new Map<Cell, ThemedToken[]>())
  useEffect(() => {
    const language = fileShikiLanguage(file)
    if (!rows.length || language === 'plaintext') return
    let stale = false
    let timer: ReturnType<typeof setTimeout> | undefined
    void getSharedHighlighter().then(async highlighter => {
      await ensureShikiLanguage(highlighter, language)
      if (stale) return
      const tokens = new Map<Cell, ThemedToken[]>()
      for (const column of split ? [0, 1] : [0]) {
        const cells = rows.map(row => row.cells[column]).filter(cell => cell && cell.kind !== 'meta' && cell.kind !== 'empty' && cell.text.length <= 10000)
        if (!cells.length) continue
        // 分片着色：卸载或 rows 变化时经由 stale 取消未完成的片
        for (let start = 0; start < cells.length; start += HIGHLIGHT_CHUNK) {
          const slice = cells.slice(start, start + HIGHLIGHT_CHUNK)
          const code = slice.map(cell => split ? cell.text : cell.text.slice(1)).join('\n')
          highlighter.codeToTokens(code, {
            lang: language, themes: { light: 'github-light', dark: 'github-dark' }, defaultColor: false
          }).tokens.forEach((line, index) => tokens.set(slice[index], line))
          if (start + HIGHLIGHT_CHUNK < cells.length) {
            setColors(new Map(tokens))
            await new Promise<void>(resolve => { timer = setTimeout(resolve, 0) })
            if (stale) return
          }
        }
      }
      if (!stale) setColors(tokens)
    }).catch(() => { /* 语法包不可用时保留纯文本 */ })
    return () => { stale = true; if (timer !== undefined) clearTimeout(timer) }
  }, [rows, file, split])
  return colors
}

const layoutKey = 'agentdeck:git-workbench:diff-layout'
function readPreferSplit() {
  try { return window.localStorage.getItem(layoutKey) === 'split' } catch { return false }
}

export function GitDiffViewer({
  data, hint, initialSplit, canApplyHunk = false, canApplyLines = false, hunkBusy = false,
  options, onOptionsChange, onApplyHunk, onApplyLines, canBlame = false, onOpenBlame
}: {
  data?: GitUiDiffData
  hint?: string
  initialSplit?: boolean
  canApplyHunk?: boolean
  canApplyLines?: boolean
  hunkBusy?: boolean
  /** 差异展示选项（由 GitPreview 持有并并入 GitUiDiffRequest）；缺省时全部按默认值对待 */
  options?: GitDiffViewOptions
  onOptionsChange?: (options: GitDiffViewOptions) => void
  onApplyHunk?: (action: GitHunkAction, hunkIndex: number, hunkHeader: string, hunkHash?: string) => void
  onApplyLines?: (action: GitHunkAction, hunkIndex: number, lineIndices: number[], hunkHeader: string, hunkHash?: string) => void
  canBlame?: boolean
  onOpenBlame?: () => void
}) {
  const [preferSplit, setPreferSplit] = useState(() => initialSplit ?? readPreferSplit())
  function chooseLayout(next: boolean) {
    setPreferSplit(next)
    try { window.localStorage.setItem(layoutKey, next ? 'split' : 'unified') } catch {}
  }
  const [wrap, setWrap] = useState(false)
  const [query, setQuery] = useState('')
  const [hit, setHit] = useState(0)
  const [block, setBlock] = useState(-1)
  const [selectedByHunk, setSelectedByHunk] = useState<Record<number, number[]>>({})
  const [optionsOpen, setOptionsOpen] = useState(false)
  const lastClicked = useRef<{ hunkIndex: number; lineIndex: number } | null>(null)
  const pane = useRef<HTMLElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const optionsPanel = useRef<HTMLDivElement>(null)
  const diff = data?.diff || ''
  const combined = /^@@@/m.test(diff)
  const split = preferSplit && !combined
  // 差异选项菜单弹出时，点击面板与开关按钮之外的区域或按 Esc 关闭
  useEffect(() => {
    if (!optionsOpen) return
    const onPointerDown = (event: Event) => {
      const target = event.target as Element | null
      if (target?.closest('[data-diff-options-toggle]')) return
      if (!optionsPanel.current?.contains(target as Node)) setOptionsOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setOptionsOpen(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [optionsOpen])
  // 非默认选项（忽略空白 / 识别重命名 / 非默认上下文行数）时主进程不返回 hunkHashes，
  // 块级与行级暂存按钮随之整体隐藏，避免与补丁引擎的固定选项错位
  const optionsNonDefault = !!options && (options.contextLines !== 3 || options.ignoreWhitespace || options.detectRenames)
  const showHunkActions = canApplyHunk && data && !data.binary && !data.empty && !data.truncated && !combined && !optionsNonDefault &&
    (data.scope === 'unstaged' || data.scope === 'staged')
  const showLineSelect = !!showHunkActions && canApplyLines && typeof onApplyLines === 'function'
  const showBlameButton = canBlame && typeof onOpenBlame === 'function' && !!data && !data.binary && data.scope !== 'untracked'
  const unifiedWords = useMemo(() => !split && diff && !data?.binary ? computeUnifiedWordDiff(diff) : undefined, [diff, data?.binary, split])
  const rows = useMemo(() => diff && !data?.binary ? diffRows(diff, split, unifiedWords) : [], [diff, data?.binary, split, unifiedWords])
  // 「展开上下文」：相邻两个 @@ 头的新侧行号差判断中间是否有未显示的行
  const expandAt = useMemo(() => {
    const map = new Map<number, number>()
    if (!onOptionsChange || !options || !rows.length) return map
    if (options.contextLines >= 100000) return map
    const heads: Array<{ row: number; start: number; count: number }> = []
    rows.forEach((row, index) => {
      if (!row.hunk) return
      const head = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(row.cells[0].text)
      if (head) heads.push({ row: index, start: Number(head[1]), count: head[2] === undefined ? 1 : Number(head[2]) })
    })
    for (let i = 1; i < heads.length; i++) {
      const hidden = heads[i].start - (heads[i - 1].start + heads[i - 1].count)
      if (hidden > 0) map.set(heads[i].row, hidden)
    }
    return map
  }, [rows, options, onOptionsChange])
  function expandContext() {
    if (!options || !onOptionsChange) return
    const next = CONTEXT_LADDER.find(value => value > options.contextLines)
    onOptionsChange({ ...options, contextLines: next ?? 100000 })
  }
  const hunks = useMemo(() => rows.flatMap((row, index) => row.hunk ? [index] : []), [rows])
  const changeIndicesByHunk = useMemo(() => {
    const map = new Map<number, number[]>()
    for (const row of rows) {
      for (const cell of row.cells) {
        if ((cell.kind === 'add' || cell.kind === 'del') && cell.hunkIndex !== undefined && cell.lineIndex !== undefined) {
          const list = map.get(cell.hunkIndex) ?? []
          list.push(cell.lineIndex)
          map.set(cell.hunkIndex, list)
        }
      }
    }
    for (const [key, list] of map) map.set(key, [...new Set(list)].sort((a, b) => a - b))
    return map
  }, [rows])
  const matches = useMemo(() => {
    const needle = query.toLowerCase()
    return needle ? rows.flatMap((row, index) => row.cells.some(cell => cell.text.toLowerCase().includes(needle)) ? [index] : []) : []
  }, [rows, query])
  const [limit, setLimit] = useState(800)
  const visible = useMemo(() => rows.slice(0, limit), [rows, limit])
  const colors = useHighlight(visible, data?.file || '', split)
  const current = matches[hit]
  const anchor = block < 0 ? current : hunks[block]

  function move(step: number) {
    if (matches.length) { setBlock(-1); setHit((hit + step + matches.length) % matches.length) }
  }
  function jump(step: number) {
    if (!hunks.length) return
    setBlock((block < 0 ? (step > 0 ? 0 : hunks.length - 1) : (block + step + hunks.length) % hunks.length))
  }
  const jumpRef = useRef(jump)
  jumpRef.current = jump

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const section = pane.current
      const field = input.current
      if (!section || section.closest('[hidden]') || event.isComposing || event.defaultPrevented) return
      const target = event.target
      const inScope = !(target instanceof Element && target !== document.body) ||
        ((section.closest('.gw') ?? section).contains(target) && !target.closest('input, textarea, select, [contenteditable]'))
      if (!inScope) return
      if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && field && !field.disabled) {
        event.preventDefault()
        field.focus()
        field.select()
        return
      }
      // 上一处 / 下一处改动快捷键（与改动块按钮等效）
      if (event.altKey && !event.ctrlKey && !event.metaKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault()
        jumpRef.current(event.key === 'ArrowDown' ? 1 : -1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  useLayoutEffect(() => {
    setSelectedByHunk({})
    lastClicked.current = null
  }, [data])
  const lastViewKey = useRef('')
  useLayoutEffect(() => {
    setHit(0); setBlock(-1); setLimit(800)
    // 同一文件刷新（状态更新、暂存后重读）保留滚动位置；切换文件或视图模式时复位
    const viewKey = `${data?.file ?? ''}|${split}`
    const sameView = !!data && lastViewKey.current === viewKey
    lastViewKey.current = viewKey
    if (!sameView && viewport.current) { viewport.current.scrollTop = 0; viewport.current.scrollLeft = 0 }
  }, [data, split])
  useEffect(() => {
    if (anchor === undefined) return
    if (anchor >= limit) { setLimit(anchor + 100); return }
    const scroll = viewport.current
    const row = scroll?.querySelector(`[data-line="${anchor}"]`)
    if (!scroll || !row) return
    const rect = row.getBoundingClientRect()
    scroll.scrollTop += rect.top - scroll.getBoundingClientRect().top - (scroll.clientHeight - rect.height) / 2
  }, [anchor, limit, rows])

  function toggleLine(hunkIndex: number, lineIndex: number, event: MouseEvent<HTMLButtonElement>) {
    if (!showLineSelect || hunkBusy) return
    const shiftKey = event.shiftKey
    const prevAnchor = lastClicked.current
    lastClicked.current = { hunkIndex, lineIndex }
    const validChanges = changeIndicesByHunk.get(hunkIndex) ?? []
    setSelectedByHunk(previous => {
      const currentSet = new Set(previous[hunkIndex] ?? [])
      const adding = !currentSet.has(lineIndex)
      if (shiftKey && prevAnchor?.hunkIndex === hunkIndex) {
        const lo = Math.min(prevAnchor.lineIndex, lineIndex)
        const hi = Math.max(prevAnchor.lineIndex, lineIndex)
        for (const candidate of validChanges) {
          if (candidate >= lo && candidate <= hi) {
            if (adding) currentSet.add(candidate)
            else currentSet.delete(candidate)
          }
        }
      } else if (adding) {
        currentSet.add(lineIndex)
      } else {
        currentSet.delete(lineIndex)
      }
      const nextList = [...currentSet].sort((a, b) => a - b)
      if (!nextList.length) {
        const copy = { ...previous }
        delete copy[hunkIndex]
        return copy
      }
      return { ...previous, [hunkIndex]: nextList }
    })
  }
  function clearHunkSelection(hunkIndex: number) {
    if (lastClicked.current?.hunkIndex === hunkIndex) lastClicked.current = null
    setSelectedByHunk(previous => {
      if (!previous[hunkIndex]) return previous
      const copy = { ...previous }
      delete copy[hunkIndex]
      return copy
    })
  }
  function applyHunk(action: GitHunkAction, row: Row) {
    if (!showHunkActions || hunkBusy || !onApplyHunk || row.hunkIndex === undefined) return
    const hash = data?.hunkHashes?.[row.hunkIndex]
    if (!hash) return
    onApplyHunk(action, row.hunkIndex, row.cells[0].text, hash)
  }
  function applySelectedLines(action: GitHunkAction, row: Row) {
    if (!showLineSelect || hunkBusy || !onApplyLines || row.hunkIndex === undefined) return
    const indices = selectedByHunk[row.hunkIndex]
    const hash = data?.hunkHashes?.[row.hunkIndex]
    if (!indices?.length || !hash) return
    onApplyLines(action, row.hunkIndex, indices, row.cells[0].text, hash)
  }
  async function copy() {
    try { await navigator.clipboard.writeText(diff); ui.toast.success('差异内容已复制') }
    catch { ui.toast.error('复制失败') }
  }
  function content(cell: Cell, selected: boolean) {
    const match = selected && query ? cell.text.toLowerCase().indexOf(query.toLowerCase()) : -1
    if (match !== -1) return <>{cell.text.slice(0, match)}<mark>{cell.text.slice(match, match + query.length)}</mark>{cell.text.slice(match + query.length)}</>
    const tokens = colors.get(cell)
    const words = cell.words
    // 统一视图的首字符是 +/- 前缀，词级片段偏移基于去掉前缀后的内容
    const prefixLength = split ? 0 : 1
    if (!words?.length) {
      if (!tokens) return cell.text
      return <>{!split && cell.text[0]}{tokens.map((token, index) => <span className="code-token" style={token.htmlStyle as CSSProperties} key={index}>{token.content}</span>)}</>
    }
    const text = cell.text
    const body = text.slice(prefixLength)
    const pieces: Array<{ start: number; end: number; changed: boolean }> = []
    let cursor = 0
    for (const segment of words) {
      if (segment.start > cursor) pieces.push({ start: cursor, end: segment.start, changed: false })
      if (segment.end > cursor) {
        pieces.push({ start: segment.start, end: segment.end, changed: true })
        cursor = segment.end
      }
    }
    if (cursor < body.length) pieces.push({ start: cursor, end: body.length, changed: false })
    // 语法 token 平铺成字符区间；与文本不等长时放弃着色，优先保住词级高亮
    const tokenSpans: Array<{ start: number; end: number; token: ThemedToken }> = []
    if (tokens) {
      let offset = 0
      for (const token of tokens) {
        tokenSpans.push({ start: offset, end: offset + token.content.length, token })
        offset += token.content.length
      }
      if (offset !== body.length) tokenSpans.length = 0
    }
    const wordClass = cell.kind === 'add' ? 'gw-word-add' : 'gw-word-del'
    const renderPiece = (piece: { start: number; end: number; changed: boolean }, key: number): ReactNode => {
      const inner: ReactNode[] = []
      let cursor = piece.start
      for (const span of tokenSpans) {
        if (span.end <= cursor) continue
        if (span.start >= piece.end) break
        const from = Math.max(span.start, cursor)
        const to = Math.min(span.end, piece.end)
        if (from > cursor) inner.push(body.slice(cursor, from))
        inner.push(<span className="code-token" style={span.token.htmlStyle as CSSProperties} key={inner.length}>{body.slice(from, to)}</span>)
        cursor = to
        if (cursor >= piece.end) break
      }
      if (cursor < piece.end) inner.push(body.slice(cursor, piece.end))
      return piece.changed ? <span className={wordClass} key={key}>{inner}</span> : <span key={key}>{inner}</span>
    }
    return <>{!split && text[0]}{pieces.map((piece, index) => renderPiece(piece, index))}</>
  }

  const path = data?.file || ''
  const separator = path.lastIndexOf('/')
  const name = path.slice(separator + 1) || path
  const directory = separator >= 0 ? path.slice(0, separator) : ''

  return <section ref={pane} className="gw-diff gw-diff-pane gw-changes-diff" aria-label="差异对比">
    <div className="gw-row gw-diffbar gw-diff-bar gw-wrap">
      <div className="gw-changes-diff-file">
        <div className="gw-changes-diff-path">
          <strong className="gw-clip gw-mono" title={data?.file}>{name || '差异对比'}</strong>
          {directory && <span className="gw-clip" title={directory}>{directory}</span>}
          {data?.renamedFrom && <span className="gw-clip gw-diff-renamed" title={`重命名自 ${data.renamedFrom}`}>重命名自 {data.renamedFrom}</span>}
        </div>
        {data && <span className="gw-stat-mini" aria-label={`新增 ${data.additions} 行，删除 ${data.deletions} 行`}><span className="add">+{data.additions}</span><span className="del">−{data.deletions}</span></span>}
      </div>
      <div className="gw-changes-diff-controls">
        <div className="gw-row gw-segmented" role="group" aria-label="差异展示模式">
          <GitTooltip title="左右分栏对比" desc={combined ? '合并冲突的多父提交差异仅支持统一内联格式' : '左侧旧版本、右侧新版本并排对照查看'}>
            <button className={`gw-btn gw-btn-sm${split ? '' : ' gw-btn-ghost'}`} aria-pressed={split} data-selected={split} disabled={combined} onClick={() => chooseLayout(true)}><Columns2 size={14} aria-hidden="true" /><span className="gw-diff-label">左右分栏</span></button>
          </GitTooltip>
          <GitTooltip title="统一内联视图" desc="在同一列中逐行展示删除与新增的代码行">
            <button className={`gw-btn gw-btn-sm${split ? ' gw-btn-ghost' : ''}`} aria-pressed={!split} data-selected={!split} onClick={() => chooseLayout(false)}><Rows2 size={14} aria-hidden="true" /><span className="gw-diff-label">统一内联</span></button>
          </GitTooltip>
        </div>
        <div className="gw-row gw-find" role="search">
          <Search size={14} aria-hidden="true" />
          <input className="gw-input" type="search" ref={input} aria-label="查找差异" placeholder="查找差异 /" value={query} disabled={!rows.length}
            onChange={event => { setQuery(event.target.value); setHit(0); setBlock(-1) }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Escape' && query) {
                event.preventDefault(); event.stopPropagation(); setQuery(''); setHit(0); setBlock(-1)
              } else if (event.key === 'Enter' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault(); move(event.shiftKey || event.key === 'ArrowUp' ? -1 : 1)
              }
            }} />
          {query && <span role="status" className="gw-changes-match-count">{matches.length ? hit + 1 : 0}/{matches.length}</span>}
          <button className="gw-btn gw-btn-sm gw-btn-ghost" title="上一匹配" disabled={!matches.length} onClick={() => move(-1)}><ChevronUp size={14} /></button>
          <button className="gw-btn gw-btn-sm gw-btn-ghost" title="下一匹配" disabled={!matches.length} onClick={() => move(1)}><ChevronDown size={14} /></button>
        </div>
        <div className="gw-row gw-changes-diff-actions" role="group" aria-label="差异操作">
          <GitTooltip title="上一改动块" desc="跳转到上一个代码变更区域（Alt+↑）"><button className="gw-btn gw-btn-sm gw-btn-ghost" aria-label="上一改动" aria-keyshortcuts="Alt+ArrowUp" disabled={!hunks.length} onClick={() => jump(-1)}><ArrowUp size={14} /></button></GitTooltip>
          <GitTooltip title="下一改动块" desc="跳转到下一个代码变更区域（Alt+↓）"><button className="gw-btn gw-btn-sm gw-btn-ghost" aria-label="下一改动" aria-keyshortcuts="Alt+ArrowDown" disabled={!hunks.length} onClick={() => jump(1)}><ArrowDown size={14} /></button></GitTooltip>
          <GitTooltip title="自动换行" desc="切换长代码行是否折行显示"><button className="gw-btn gw-btn-sm gw-btn-ghost" aria-label="自动换行" aria-pressed={wrap} onClick={() => setWrap(!wrap)}><WrapText size={14} /></button></GitTooltip>
          <GitTooltip title="复制差异补丁" desc="复制当前文件的原始 Diff 文本到剪贴板"><button className="gw-btn gw-btn-sm gw-btn-ghost" disabled={!diff} onClick={() => void copy()}><Copy size={14} /><span className="gw-diff-label">复制差异</span></button></GitTooltip>
          {showBlameButton && <GitTooltip title="查看逐行追溯 (Blame)" desc="查看此文件每一行的最后修改提交、作者与时间">
            <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" onClick={() => onOpenBlame?.()}><History size={14} /><span className="gw-diff-label">追溯</span></button>
          </GitTooltip>}
          {onOptionsChange && options && <>
            <GitTooltip title="差异选项" desc="忽略空白、识别重命名与上下文行数">
              <button type="button" className={`gw-btn gw-btn-sm gw-btn-ghost${optionsNonDefault ? ' gw-options-active' : ''}`}
                aria-haspopup="menu" aria-expanded={optionsOpen} data-diff-options-toggle
                onClick={() => setOptionsOpen(open => !open)}>
                <SlidersHorizontal size={14} /><span className="gw-diff-label">差异选项</span>
              </button>
            </GitTooltip>
            {optionsOpen && <div ref={optionsPanel} className="gw-diff-options" role="menu" aria-label="差异选项">
              <label className="gw-diff-option">
                <input type="checkbox" checked={options.ignoreWhitespace} onChange={event => onOptionsChange({ ...options, ignoreWhitespace: event.target.checked })} />
                <span>忽略空白<small>行尾空格、缩进和换行符差异不再算作改动</small></span>
              </label>
              <label className="gw-diff-option">
                <input type="checkbox" checked={options.detectRenames} onChange={event => onOptionsChange({ ...options, detectRenames: event.target.checked })} />
                <span>识别重命名<small>改过名的文件按同一文件显示，只看内容变化</small></span>
              </label>
              <div className="gw-diff-option-cap">上下文行数</div>
              <div className="gw-row gw-segmented" role="group" aria-label="上下文行数">
                {CONTEXT_LADDER.map(value => <button type="button" key={value} className="gw-btn gw-btn-sm"
                  aria-pressed={options.contextLines === value}
                  onClick={() => onOptionsChange({ ...options, contextLines: value })}>{value === 100000 ? '全文' : value}</button>)}
              </div>
              <div className="gw-diff-option-note">改动块上下各显示多少行未变更代码。{optionsNonDefault ? '当前为非默认选项，块级与行级暂存按钮已暂时隐藏。' : ''}</div>
            </div>}
          </>}
        </div>
      </div>
    </div>
    {data?.truncated && <div role="status" className="gw-notice">差异内容过长已截断，仅显示前 256 KB。</div>}
    {data?.note && <div className="gw-note">{data.note}</div>}
    <div ref={viewport} className="gw-scroll gw-code gw-diff-scroll" data-wrap={wrap} tabIndex={rows.length ? 0 : undefined} role="region" aria-label="差异内容">
      {!data || data.binary || data.empty || !rows.length ? <div className="gw-empty">
        {hint || (!data ? '选择任意文件即可在此查看差异对比' : data.binary ? '二进制文件，无法显示文本差异'
          : data.empty && data.scope === 'unstaged' ? '无文本内容差异（可能是换行符 CRLF/LF 或文件权限变更，可直接暂存或丢弃）'
            : '没有可显示的改动')}
      </div>
        : <table className="gw-diff-table" data-layout={split ? 'split' : 'unified'}><tbody>
          {visible.map((row, index) => <Fragment key={index}>
            {expandAt.get(index) !== undefined && <tr className="gw-diff-expand">
              <td colSpan={split ? 2 : 1}>
                <button type="button" className="gw-diff-expand-btn"
                  aria-label={`展开上下文，中间还有 ${expandAt.get(index)} 行未显示`}
                  onClick={expandContext}>展开上下文 · 中间还有 {expandAt.get(index)} 行未显示</button>
              </td>
            </tr>}
            <tr data-line={index} data-current={index === anchor} data-hunk-index={row.hunkIndex}>
            {row.cells.map((cell, column) => {
              const selectable = showLineSelect && (cell.kind === 'add' || cell.kind === 'del') && cell.hunkIndex !== undefined && cell.lineIndex !== undefined
              const lineChecked = selectable && !!(selectedByHunk[cell.hunkIndex!]?.includes(cell.lineIndex!))
              return <td key={column} className={row.hunk ? 'gw-diff-hunk' : undefined} data-kind={cell.kind}
                data-line-selected={lineChecked ? 'true' : undefined} colSpan={row.hunk && split ? 2 : 1}>
                {row.hunk ? <div className="gw-hunk-bar">
                  <code>{content(cell, index === current)}</code>
                  {showHunkActions && row.hunkIndex !== undefined && (() => {
                    const missingHash = !data.hunkHashes?.[row.hunkIndex]
                    const actDisabled = hunkBusy || !onApplyHunk || missingHash
                    const pickedCount = selectedByHunk[row.hunkIndex]?.length ?? 0
                    const lineDisabled = hunkBusy || !onApplyLines || missingHash
                    return <span className="gw-hunk-acts" aria-busy={hunkBusy || undefined}>
                      {showLineSelect && pickedCount > 0 && <>
                        {data.scope === 'unstaged' ? <>
                          <button type="button" className="gw-btn gw-btn-sm gw-btn-primary" disabled={lineDisabled} onClick={() => applySelectedLines('stage', row)}>暂存选中行 ({pickedCount})</button>
                          <button type="button" className="gw-btn gw-btn-sm gw-btn-danger gw-danger" disabled={lineDisabled} onClick={() => applySelectedLines('discard', row)}>丢弃选中行 ({pickedCount})</button>
                        </> : <button type="button" className="gw-btn gw-btn-sm gw-btn-primary" disabled={lineDisabled} onClick={() => applySelectedLines('unstage', row)}>取消暂存选中行 ({pickedCount})</button>}
                        <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" disabled={hunkBusy} onClick={() => clearHunkSelection(row.hunkIndex!)}>清空勾选</button>
                        <span className="gw-hunk-sep" aria-hidden="true" />
                      </>}
                      {data.scope === 'unstaged' ? <>
                        <button type="button" className="gw-btn gw-btn-sm" disabled={actDisabled} onClick={() => applyHunk('stage', row)}><Plus size={13} aria-hidden="true" />暂存此块</button>
                        <button type="button" className="gw-btn gw-btn-sm gw-btn-danger gw-danger" disabled={actDisabled} onClick={() => applyHunk('discard', row)}><RotateCcw size={13} aria-hidden="true" />丢弃此块</button>
                      </> : <button type="button" className="gw-btn gw-btn-sm" disabled={actDisabled} onClick={() => applyHunk('unstage', row)}><Minus size={13} aria-hidden="true" />取消暂存此块</button>}
                    </span>
                  })()}
                </div> : <>
                  {selectable ? <button type="button" className={`gw-line-select${lineChecked ? ' checked' : ''}`}
                    disabled={hunkBusy} aria-pressed={lineChecked}
                    aria-label={`${lineChecked ? '取消勾选' : '勾选'}第 ${cell.number ?? cell.newNo ?? cell.oldNo ?? (cell.lineIndex! + 1)} 行变更`}
                    data-hunk={cell.hunkIndex} data-hunk-line={cell.lineIndex}
                    title="单击勾选此行，Shift+单击连续勾选"
                    onClick={event => toggleLine(cell.hunkIndex!, cell.lineIndex!, event)}>
                    <span className="gw-line-check" aria-hidden="true">{lineChecked && <Check size={10} strokeWidth={3} />}</span>
                    {split && <span className="gw-ln-num">{cell.number}</span>}
                  </button> : split && <span className="gw-number gw-ln">{cell.number}</span>}
                  {!split && !combined && cell.kind !== 'meta' && <span className="gw-unified-nums" aria-hidden="true"><i>{cell.oldNo}</i><i>{cell.newNo}</i></span>}
                  <code>{content(cell, index === current)}</code>
                </>}
              </td>
            })}
          </tr>
          </Fragment>)}
        </tbody></table>}
      {rows.length > limit && <button type="button" className="gw-btn gw-btn-ghost gw-changes-diff-more" onClick={() => setLimit(previous => previous + 800)}>显示更多（剩余 {rows.length - limit} 行）</button>}
    </div>
  </section>
}
