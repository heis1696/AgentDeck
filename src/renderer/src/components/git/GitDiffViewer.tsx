import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, Copy, WrapText } from 'lucide-react'
import type { ThemedToken } from 'shiki'
import { buildSideBySideDiff, splitDiffLines, type GitHunkAction, type GitUiDiffData, type SideBySideCellKind } from '../../../../shared/git-ui'
import { ensureShikiLanguage, fileShikiLanguage, getSharedHighlighter } from '../../ui/shiki'
import { ui } from '../../ui/interaction-center'
import { GitTooltip } from './GitTooltip'

type Cell = { kind: SideBySideCellKind | 'meta'; text: string; number?: number }
type Row = { cells: Cell[]; hunk?: boolean; hunkIndex?: number }

function diffRows(diff: string, split: boolean): Row[] {
  if (split) return buildSideBySideDiff(diff).map(row => row.kind === 'hunk'
    ? { hunk: true, hunkIndex: row.hunkIndex, cells: [{ kind: 'meta', text: row.hunkText ?? '' }] }
    : { cells: [
      { number: row.oldNo, kind: row.oldKind, text: row.oldText ?? '' },
      { number: row.newNo, kind: row.newKind, text: row.newText ?? '' }
    ] })
  let inHunk = false
  let hunkIndex = 0
  const lines = splitDiffLines(diff)
  return lines.map(text => {
    const hunk = text.startsWith('@@')
    const indexedHunk = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(text)
    if (hunk) inHunk = true
    if (text.startsWith('diff --')) inHunk = false
    const kind = !inHunk || hunk ? 'meta' : text.startsWith('+') ? 'add' : text.startsWith('-') ? 'del' : 'ctx'
    return { hunk, hunkIndex: indexedHunk ? hunkIndex++ : undefined, cells: [{ kind, text }] }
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

export function GitDiffViewer({ data, hint, initialSplit = true, canApplyHunk = false, hunkBusy = false, onApplyHunk }: {
  data?: GitUiDiffData
  hint?: string
  initialSplit?: boolean
  canApplyHunk?: boolean
  hunkBusy?: boolean
  onApplyHunk?: (action: GitHunkAction, hunkIndex: number, hunkHeader: string, hunkHash?: string) => void
}) {
  const [preferSplit, setPreferSplit] = useState(initialSplit)
  const [wrap, setWrap] = useState(false)
  const [query, setQuery] = useState('')
  const [hit, setHit] = useState(0)
  const [block, setBlock] = useState(-1)
  const input = useRef<HTMLInputElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const diff = data?.diff || ''
  const combined = /^@@@/m.test(diff)
  const split = preferSplit && !combined
  const showHunkActions = canApplyHunk && data && !data.binary && !data.empty && !data.truncated && !combined &&
    (data.scope === 'unstaged' || data.scope === 'staged')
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
  function applyHunk(action: GitHunkAction, row: Row) {
    if (!showHunkActions || hunkBusy || !onApplyHunk || row.hunkIndex === undefined) return
    const hash = data?.hunkHashes?.[row.hunkIndex]
    if (!hash) return
    onApplyHunk(action, row.hunkIndex, row.cells[0].text, hash)
  }
  async function copy() {
    try { await navigator.clipboard.writeText(diff); ui.toast.success('差异内容已复制') }
    catch { ui.toast.error('复制失败') }
  }
  function content(cell: Cell, selected: boolean) {
    const match = selected && query ? cell.text.toLowerCase().indexOf(query.toLowerCase()) : -1
    if (match !== -1) return <>{cell.text.slice(0, match)}<mark>{cell.text.slice(match, match + query.length)}</mark>{cell.text.slice(match + query.length)}</>
    const tokens = colors.get(cell)
    if (!tokens) return cell.text
    return <>{!split && cell.text[0]}{tokens.map((token, index) => <span className="code-token" style={token.htmlStyle as CSSProperties} key={index}>{token.content}</span>)}</>
  }

  return <section className="gw-diff gw-diff-pane" aria-label="差异对比">
    <div className="gw-row gw-diffbar gw-diff-bar gw-wrap">
      <strong className="gw-clip gw-mono" title={data?.file}>{data?.file || '差异对比'}</strong>
      {data && <span className="gw-stat-mini"><span className="gw-good add">+{data.additions}</span><span className="gw-danger del">−{data.deletions}</span></span>}
      <div className="gw-row gw-end gw-segmented" role="group" aria-label="差异展示模式">
        <GitTooltip title="左右分栏对比" desc={combined ? '合并冲突的多父提交差异仅支持统一内联格式' : '左侧旧版本、右侧新版本并排对照查看'}>
          <button className={`gw-btn gw-btn-sm${split ? '' : ' gw-btn-ghost'}`} aria-pressed={split} data-selected={split} disabled={combined} onClick={() => setPreferSplit(true)}>左右分栏</button>
        </GitTooltip>
        <GitTooltip title="统一内联视图" desc="在同一列中逐行展示删除与新增的代码行">
          <button className={`gw-btn gw-btn-sm${split ? ' gw-btn-ghost' : ''}`} aria-pressed={!split} data-selected={!split} onClick={() => setPreferSplit(false)}>统一内联</button>
        </GitTooltip>
      </div>
      <div className="gw-row gw-find">
        <input className="gw-input" type="search" ref={input} aria-label="查找差异" placeholder="查找差异 /" value={query}
          onChange={event => { setQuery(event.target.value); setHit(0); setBlock(-1) }}
          onKeyDown={event => {
            if (event.key === 'Enter' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault(); move(event.shiftKey || event.key === 'ArrowUp' ? -1 : 1)
            }
          }} />
        {query && <span>{matches.length ? hit + 1 : 0}/{matches.length}</span>}
        <button className="gw-btn gw-btn-sm gw-btn-ghost" title="上一匹配" disabled={!matches.length} onClick={() => move(-1)}><ChevronUp size={14} /></button>
        <button className="gw-btn gw-btn-sm gw-btn-ghost" title="下一匹配" disabled={!matches.length} onClick={() => move(1)}><ChevronDown size={14} /></button>
      </div>
      <div className="gw-row">
        <GitTooltip title="上一改动块" desc="跳转到上一个代码变更区域"><button className="gw-btn gw-btn-sm gw-btn-ghost" aria-label="上一改动" disabled={!hunks.length} onClick={() => jump(-1)}><ArrowUp size={14} /></button></GitTooltip>
        <GitTooltip title="下一改动块" desc="跳转到下一个代码变更区域"><button className="gw-btn gw-btn-sm gw-btn-ghost" aria-label="下一改动" disabled={!hunks.length} onClick={() => jump(1)}><ArrowDown size={14} /></button></GitTooltip>
        <GitTooltip title="自动换行" desc="切换长代码行是否折行显示"><button className="gw-btn gw-btn-sm gw-btn-ghost" aria-label="自动换行" aria-pressed={wrap} onClick={() => setWrap(!wrap)}><WrapText size={14} /></button></GitTooltip>
        <GitTooltip title="复制差异补丁" desc="复制当前文件的原始 Diff 文本到剪贴板"><button className="gw-btn gw-btn-sm gw-btn-ghost" disabled={!diff} onClick={() => void copy()}><Copy size={14} />复制差异</button></GitTooltip>
      </div>
    </div>
    {data?.truncated && <div role="status" className="gw-notice">差异内容过长已截断，仅显示前 256 KB。</div>}
    {data?.note && <div className="gw-note">{data.note}</div>}
    <div ref={viewport} className="gw-scroll gw-code gw-diff-scroll" data-wrap={wrap}>
      {!data || data.binary || data.empty || !rows.length ? <div className="gw-empty">
        {hint || (!data ? '选择任意文件即可在此查看差异对比' : data.binary ? '二进制文件，无法显示文本差异'
          : data.empty && data.scope === 'unstaged' ? '无文本内容差异（可能是换行符 CRLF/LF 或文件权限变更，可直接暂存或丢弃）'
            : '没有可显示的改动')}
      </div>
        : <table className="gw-diff-table" data-layout={split ? 'split' : 'unified'}><tbody>
          {visible.map((row, index) => <tr key={index} data-line={index} data-current={index === anchor} data-hunk-index={row.hunkIndex}>
            {row.cells.map((cell, column) => <td key={column} className={row.hunk ? 'gw-diff-hunk' : undefined} data-kind={cell.kind} colSpan={row.hunk && split ? 2 : 1}>
              {row.hunk ? <div className="gw-hunk-bar">
                <code>{content(cell, index === current)}</code>
                {showHunkActions && row.hunkIndex !== undefined && (() => {
                  const missingHash = !data.hunkHashes?.[row.hunkIndex]
                  const actDisabled = hunkBusy || !onApplyHunk || missingHash
                  return <span className="gw-hunk-acts" aria-busy={hunkBusy || undefined}>
                    {data.scope === 'unstaged' ? <>
                      <button type="button" className="gw-btn gw-btn-sm" disabled={actDisabled} onClick={() => applyHunk('stage', row)}>暂存此块</button>
                      <button type="button" className="gw-btn gw-btn-sm gw-btn-danger gw-danger" disabled={actDisabled} onClick={() => applyHunk('discard', row)}>丢弃此块</button>
                    </> : <button type="button" className="gw-btn gw-btn-sm" disabled={actDisabled} onClick={() => applyHunk('unstage', row)}>取消暂存此块</button>}
                  </span>
                })()}
              </div> : <>{split && <span className="gw-number gw-ln">{cell.number}</span>}<code>{content(cell, index === current)}</code></>}
            </td>)}
          </tr>)}
        </tbody></table>}
      {rows.length > limit && <button onClick={() => setLimit(limit + 800)}>显示更多（剩余 {rows.length - limit} 行）</button>}
    </div>
  </section>
}
