import { useEffect, useMemo, useState } from 'react'
import { ArrowDown, ArrowUp, Search } from 'lucide-react'
import { formatFileSize } from '../../../../shared/preview'
import { ui } from '../interaction-center'
import { sanitizeOfficeHtml } from './htmlSanitizer'

const MAX_OFFICE_BYTES = 25 * 1024 * 1024
const SHEET_PAGE_SIZE = 200

export function DocxPreviewPane({
  url,
  size
}: {
  url: string
  size?: number
}) {
  const [state, setState] = useState<{ status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; html: string; warnings: number }>({ status: 'loading' })

  useEffect(() => {
    let cancelled = false
    setState({ status: 'loading' })
    if (size && size > MAX_OFFICE_BYTES) {
      setState({ status: 'error', message: `Word 文档超过 25 MB 预览上限（${formatFileSize(size)}），请使用「用系统默认应用打开」。` })
      return
    }
    void (async () => {
      try {
        const [resp, mammothMod] = await Promise.all([
          fetch(url),
          import('mammoth/mammoth.browser')
        ])
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
        const arrayBuffer = await resp.arrayBuffer()
        const mammoth = (mammothMod as unknown as { default?: { convertToHtml: (input: { arrayBuffer: ArrayBuffer }) => Promise<{ value: string; messages: unknown[] }> }; convertToHtml?: (input: { arrayBuffer: ArrayBuffer }) => Promise<{ value: string; messages: unknown[] }> }).default ?? mammothMod
        if (typeof mammoth.convertToHtml !== 'function') throw new Error('mammoth.convertToHtml 不可用')
        const result = await mammoth.convertToHtml({ arrayBuffer })
        const safeHtml = sanitizeOfficeHtml(result.value)
        if (!cancelled) setState({ status: 'ready', html: safeHtml, warnings: result.messages?.length ?? 0 })
      } catch (cause) {
        if (!cancelled) {
          setState({ status: 'error', message: `Word 文档解析失败：${cause instanceof Error ? cause.message : String(cause)}` })
        }
      }
    })()
    return () => { cancelled = true }
  }, [url, size])

  return (
    <div className="pv-office-root">
      {state.status === 'loading' && <div className="workspace-preview-message" role="status">正在解析 Word 文档…</div>}
      {state.status === 'error' && <div className="workspace-preview-message" role="alert">{state.message}</div>}
      {state.status === 'ready' && (
        <div className="pv-docx-scroll">
          <article className="pv-docx-paper" dangerouslySetInnerHTML={{ __html: state.html || '<p>（空文档）</p>' }} />
        </div>
      )}
      <footer className="workspace-preview-status">
        <span>Word (.docx) 只读渲染 · 白名单安全净化</span>
        <span>{formatFileSize(size)}</span>
      </footer>
    </div>
  )
}

interface SheetView {
  name: string
  headers: string[]
  rows: string[][]
}

function formatExcelCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString().slice(0, 19).replace('T', ' ')
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  return String(value)
}

export function XlsxPreviewPane({
  url,
  size
}: {
  url: string
  size?: number
}) {
  const [state, setState] = useState<{ status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; sheets: SheetView[] }>({ status: 'loading' })
  const [activeSheet, setActiveSheet] = useState(0)
  const [query, setQuery] = useState('')
  const [sortCol, setSortCol] = useState<number | null>(null)
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc')
  const [limit, setLimit] = useState(SHEET_PAGE_SIZE)

  useEffect(() => {
    let cancelled = false
    setState({ status: 'loading' })
    setActiveSheet(0)
    setQuery('')
    setSortCol(null)
    setLimit(SHEET_PAGE_SIZE)
    if (size && size > MAX_OFFICE_BYTES) {
      setState({ status: 'error', message: `Excel 工作簿超过 25 MB 预览上限（${formatFileSize(size)}），请使用「用系统默认应用打开」。` })
      return
    }
    void (async () => {
      try {
        const [resp, xlsxMod] = await Promise.all([
          fetch(url),
          import('read-excel-file/browser')
        ])
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
        const buffer = await resp.arrayBuffer()
        const rawSheets = await xlsxMod.default(buffer)
        const sheets: SheetView[] = rawSheets.map((s) => {
          const allRows = s.data.map((row) => row.map(formatExcelCell))
          const width = allRows.reduce((m, r) => Math.max(m, r.length), 0)
          const pad = (r: string[]) => Array.from({ length: width }, (_, i) => r[i] ?? '')
          const headers = allRows.length > 0 ? pad(allRows[0]).map((h, i) => h.trim() || `列 ${i + 1}`) : []
          const rows = allRows.slice(1).map(pad)
          return { name: s.sheet, headers, rows }
        })
        if (!cancelled) setState({ status: 'ready', sheets })
      } catch (cause) {
        if (!cancelled) {
          setState({ status: 'error', message: `Excel 工作簿解析失败：${cause instanceof Error ? cause.message : String(cause)}` })
        }
      }
    })()
    return () => { cancelled = true }
  }, [url, size])

  const current = state.status === 'ready' ? state.sheets[activeSheet] ?? state.sheets[0] : null

  const filtered = useMemo(() => {
    if (!current) return []
    const q = query.trim().toLowerCase()
    const base = q ? current.rows.filter((r) => r.some((c) => c.toLowerCase().includes(q))) : current.rows
    if (sortCol === null) return base
    const dir = sortDir === 'asc' ? 1 : -1
    return [...base].sort((a, b) => {
      const va = a[sortCol] ?? ''
      const vb = b[sortCol] ?? ''
      const na = Number(va)
      const nb = Number(vb)
      if (va !== '' && vb !== '' && Number.isFinite(na) && Number.isFinite(nb)) return (na - nb) * dir
      return va.localeCompare(vb, undefined, { numeric: true, sensitivity: 'base' }) * dir
    })
  }, [current, query, sortCol, sortDir])

  const toggleSort = (idx: number) => {
    if (sortCol !== idx) { setSortCol(idx); setSortDir('asc') }
    else if (sortDir === 'asc') setSortDir('desc')
    else setSortCol(null)
  }

  const copyCell = (text: string) => {
    void navigator.clipboard.writeText(text).then(
      () => ui.toast.info('已复制单元格内容'),
      () => ui.toast.error('复制失败')
    )
  }

  return (
    <div className="pv-data-root">
      {state.status === 'loading' && <div className="workspace-preview-message" role="status">正在解析 Excel 工作簿…</div>}
      {state.status === 'error' && <div className="workspace-preview-message" role="alert">{state.message}</div>}
      {state.status === 'ready' && current && (
        <>
          <div className="pv-subbar">
            <div className="pv-filter-box">
              <Search size={12} aria-hidden="true" />
              <input
                type="search"
                value={query}
                aria-label="筛选工作表行"
                placeholder="筛选当前工作表…"
                onChange={(e) => { setQuery(e.target.value); setLimit(SHEET_PAGE_SIZE) }}
              />
            </div>
            <span className="pv-data-stat">{filtered.length}/{current.rows.length} 行 · {current.headers.length} 列</span>
          </div>
          {current.headers.length === 0 ? (
            <div className="workspace-preview-message">此工作表为空</div>
          ) : (
            <div className="pv-table-wrap">
              <table className="pv-data-grid">
                <thead>
                  <tr>
                    <th className="pv-col-idx">#</th>
                    {current.headers.map((h, idx) => (
                      <th key={idx}>
                        <button type="button" className="pv-th-btn" onClick={() => toggleSort(idx)}>
                          <span>{h}</span>
                          {sortCol === idx && (sortDir === 'asc' ? <ArrowUp size={11} /> : <ArrowDown size={11} />)}
                        </button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filtered.slice(0, limit).map((row, rIdx) => (
                    <tr key={rIdx}>
                      <td className="pv-col-idx">{rIdx + 1}</td>
                      {row.map((cell, cIdx) => (
                        <td key={cIdx} title={`${cell}\n（双击复制）`} onDoubleClick={() => copyCell(cell)}>
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              {filtered.length > limit && (
                <button type="button" className="pv-load-more" onClick={() => setLimit((v) => v + SHEET_PAGE_SIZE)}>
                  加载更多（剩余 {filtered.length - limit} 行）
                </button>
              )}
            </div>
          )}
          {state.sheets.length > 1 && (
            <div className="pv-sheet-tabs" role="tablist" aria-label="工作表切换">
              {state.sheets.map((s, idx) => (
                <button
                  key={s.name}
                  type="button"
                  role="tab"
                  aria-selected={idx === activeSheet}
                  className={idx === activeSheet ? 'is-active' : undefined}
                  onClick={() => { setActiveSheet(idx); setSortCol(null); setLimit(SHEET_PAGE_SIZE) }}
                >
                  {s.name}
                </button>
              ))}
            </div>
          )}
        </>
      )}
      <footer className="workspace-preview-status">
        <span>Excel (.xlsx) 只读工作簿{state.status === 'ready' ? ` · ${state.sheets.length} 个工作表` : ''}</span>
        <span>{formatFileSize(size)}</span>
      </footer>
    </div>
  )
}
