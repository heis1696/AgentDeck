import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, Copy, WrapText } from 'lucide-react'
import type { ThemedToken } from 'shiki'
import { buildSideBySideDiff, type GitUiDiffData, type SideBySideCellKind } from '../../../../shared/git-ui'
import { ensureShikiLanguage, fileShikiLanguage, getSharedHighlighter } from '../../ui/shiki'
import { ui } from '../../ui/interaction-center'

type Cell = { kind: SideBySideCellKind | 'meta'; text: string; number?: number }
type Row = { cells: Cell[]; hunk?: boolean }

function diffRows(diff: string, split: boolean): Row[] {
  if (split) return buildSideBySideDiff(diff).map(row => row.kind === 'hunk'
    ? { hunk: true, cells: [{ kind: 'meta', text: row.hunkText || '' }] }
    : { cells: [
      { number: row.oldNo, kind: row.oldKind, text: row.oldText ?? '' },
      { number: row.newNo, kind: row.newKind, text: row.newText ?? '' }
    ] })
  let inHunk = false
  return diff.replace(/\r?\n$/, '').split(/\r?\n/).map(text => {
    const hunk = text.startsWith('@@')
    if (hunk) inHunk = true
    if (text.startsWith('diff --')) inHunk = false
    const kind = !inHunk || hunk ? 'meta' : text.startsWith('+') ? 'add' : text.startsWith('-') ? 'del' : 'ctx'
    return { hunk, cells: [{ kind, text }] }
  })
}

function useHighlight(rows: Row[], file: string, split: boolean) {
  const [colors, setColors] = useState(new Map<Cell, ThemedToken[]>())
  useEffect(() => {
    const language = fileShikiLanguage(file)
    if (!rows.length || language === 'plaintext') return
    let stale = false
    void getSharedHighlighter().then(async highlighter => {
      await ensureShikiLanguage(highlighter, language)
      if (stale) return
      const tokens = new Map<Cell, ThemedToken[]>()
      for (const column of split ? [0, 1] : [0]) {
        const cells = rows.map(row => row.cells[column]).filter(cell => cell && cell.kind !== 'meta' && cell.kind !== 'empty' && cell.text.length <= 10000)
        if (!cells.length) continue
        const code = cells.map(cell => split ? cell.text : cell.text.slice(1)).join('\n')
        highlighter.codeToTokens(code, {
          lang: language, themes: { light: 'github-light', dark: 'github-dark' }, defaultColor: false
        }).tokens.forEach((line, index) => tokens.set(cells[index], line))
      }
      setColors(tokens)
    }).catch(() => { /* 语法包不可用时保留纯文本 */ })
    return () => { stale = true }
  }, [rows, file, split])
  return colors
}

export function GitDiffViewer({ data, hint, initialSplit = true }: { data?: GitUiDiffData; hint?: string; initialSplit?: boolean }) {
  const [preferSplit, setPreferSplit] = useState(initialSplit)
  const [wrap, setWrap] = useState(false)
  const [query, setQuery] = useState('')
  const [hit, setHit] = useState(0)
  const [block, setBlock] = useState(-1)
  const input = useRef<HTMLInputElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const diff = data?.diff || ''
  const combined = /^@@@ /m.test(diff)
  const split = preferSplit && !combined
  const rows = useMemo(() => diff && !data?.binary ? diffRows(diff, split) : [], [diff, data?.binary, split])
  const hunks = useMemo(() => rows.flatMap((row, index) => row.hunk ? [index] : []), [rows])
  const matches = useMemo(() => {
    const needle = query.toLowerCase()
    return needle ? rows.flatMap((row, index) => row.cells.some(cell => cell.text.toLowerCase().includes(needle)) ? [index] : []) : []
  }, [rows, query])
  const [limit, setLimit] = useState(800)
  const visible = useMemo(() => rows.slice(0, limit), [rows, limit])
  const colors = useHighlight(visible, data?.file || '', split)
  const current = matches[hit]
  const anchor = block < 0 ? current : hunks[block]

  useEffect(() => {
    const focus = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented ||
        (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]'))) return
      event.preventDefault(); input.current?.focus(); input.current?.select()
    }
    window.addEventListener('keydown', focus)
    return () => window.removeEventListener('keydown', focus)
  }, [])
  useEffect(() => {
    setHit(0); setBlock(-1); setLimit(800)
    if (viewport.current) viewport.current.scrollTop = 0
  }, [rows, data?.file])
  useEffect(() => {
    if (anchor === undefined) return
    if (anchor >= limit) { setLimit(anchor + 100); return }
    viewport.current?.querySelector(`[data-line="${anchor}"]`)?.scrollIntoView?.({ block: 'center', inline: 'nearest' })
  }, [anchor, limit, rows])

  function move(step: number) {
    if (matches.length) { setBlock(-1); setHit((hit + step + matches.length) % matches.length) }
  }
  function jump(step: number) {
    setBlock((block < 0 ? (step > 0 ? 0 : hunks.length - 1) : (block + step + hunks.length) % hunks.length))
  }
  async function copy() {
    try { await navigator.clipboard.writeText(diff); ui.toast.success('Diff 已复制') }
    catch { ui.toast.error('复制失败') }
  }
  function content(cell: Cell, selected: boolean) {
    const match = selected && query ? cell.text.toLowerCase().indexOf(query.toLowerCase()) : -1
    if (match !== -1) return <>{cell.text.slice(0, match)}<mark>{cell.text.slice(match, match + query.length)}</mark>{cell.text.slice(match + query.length)}</>
    const tokens = colors.get(cell)
    if (!tokens) return cell.text
    return <>{!split && cell.text[0]}{tokens.map((token, index) => <span className="code-token" style={token.htmlStyle as CSSProperties} key={index}>{token.content}</span>)}</>
  }

  return <section className="gw-diff" aria-label="Diff">
    <div className="gw-row gw-diffbar gw-wrap">
      <strong className="gw-clip" title={data?.file}>{data?.file || 'Diff'}</strong>
      {data && <><span className="gw-good">+{data.additions}</span><span className="gw-danger">−{data.deletions}</span></>}
      <div className="gw-row gw-end">
        <button aria-pressed={split} disabled={combined} title={combined ? '合并冲突的多父提交差异使用原始内联格式' : undefined} onClick={() => setPreferSplit(true)}>左右分栏</button>
        <button aria-pressed={!split} onClick={() => setPreferSplit(false)}>统一内联</button>
      </div>
      <div className="gw-row gw-find">
        <input type="search" ref={input} aria-label="查找 Diff" placeholder="查找 /" value={query}
          onChange={event => { setQuery(event.target.value); setHit(0); setBlock(-1) }}
          onKeyDown={event => {
            if (event.key === 'Enter' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault(); move(event.shiftKey || event.key === 'ArrowUp' ? -1 : 1)
            }
          }} />
        {query && <span>{matches.length ? hit + 1 : 0}/{matches.length}</span>}
        <button title="上一匹配" disabled={!matches.length} onClick={() => move(-1)}><ChevronUp size={14} /></button>
        <button title="下一匹配" disabled={!matches.length} onClick={() => move(1)}><ChevronDown size={14} /></button>
      </div>
      <div className="gw-row">
        <button title="上一改动" disabled={!hunks.length} onClick={() => jump(-1)}><ArrowUp size={14} /></button>
        <button title="下一改动" disabled={!hunks.length} onClick={() => jump(1)}><ArrowDown size={14} /></button>
        <button title="自动换行" aria-pressed={wrap} onClick={() => setWrap(!wrap)}><WrapText size={14} /></button>
        <button title="复制 Diff" disabled={!diff} onClick={() => void copy()}><Copy size={14} /></button>
      </div>
    </div>
    {data?.truncated && <div role="status" className="gw-notice">Diff 已截断，仅显示前 256 KB。</div>}
    {data?.note && <div className="gw-note">{data.note}</div>}
    <div ref={viewport} className="gw-scroll gw-code" data-wrap={wrap}>
      {!data || data.binary || data.empty || !rows.length ? <div className="gw-empty">{hint || (!data ? '选择文件查看 Diff' : data.binary ? '二进制文件，无法显示文本差异' : '没有可显示的改动')}</div>
        : <table data-layout={split ? 'split' : 'unified'}><tbody>
          {visible.map((row, index) => <tr key={index} data-line={index} data-current={index === anchor}>
            {row.cells.map((cell, column) => <td key={column} data-kind={cell.kind} colSpan={row.hunk && split ? 2 : 1}>
              {split && !row.hunk && <span className="gw-number">{cell.number}</span>}<code>{content(cell, index === current)}</code>
            </td>)}
          </tr>)}
        </tbody></table>}
      {rows.length > limit && <button onClick={() => setLimit(limit + 800)}>显示更多（剩余 {rows.length - limit} 行）</button>}
    </div>
  </section>
}
