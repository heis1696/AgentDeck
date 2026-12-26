import { useMemo, useState } from 'react'
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Copy, Search } from 'lucide-react'
import { formatFileSize } from '../../../../shared/preview'
import { ui } from '../interaction-center'
import { parseDelimitedText } from './csvParser'

const TABLE_PAGE_SIZE = 200

export function CsvTablePane({
  content,
  isTsv = false,
  size
}: {
  content: string
  isTsv?: boolean
  size?: number
}) {
  const parsed = useMemo(() => parseDelimitedText(content, isTsv), [content, isTsv])
  const [query, setQuery] = useState('')
  const [sortCol, setSortCol] = useState<number | null>(null)
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc')
  const [limit, setLimit] = useState(TABLE_PAGE_SIZE)

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const base = q
      ? parsed.rows.filter((r) => r.some((cell) => cell.toLowerCase().includes(q)))
      : parsed.rows
    if (sortCol === null) return base
    const dir = sortDir === 'asc' ? 1 : -1
    return [...base].sort((a, b) => {
      const va = a[sortCol] ?? ''
      const vb = b[sortCol] ?? ''
      const na = Number(va)
      const nb = Number(vb)
      if (va !== '' && vb !== '' && Number.isFinite(na) && Number.isFinite(nb)) {
        return (na - nb) * dir
      }
      return va.localeCompare(vb, undefined, { numeric: true, sensitivity: 'base' }) * dir
    })
  }, [parsed.rows, query, sortCol, sortDir])

  const toggleSort = (colIndex: number) => {
    if (sortCol !== colIndex) {
      setSortCol(colIndex)
      setSortDir('asc')
    } else if (sortDir === 'asc') {
      setSortDir('desc')
    } else {
      setSortCol(null)
    }
  }

  const copyCell = (text: string) => {
    void navigator.clipboard.writeText(text).then(
      () => ui.toast.info('已复制单元格内容'),
      () => ui.toast.error('复制失败')
    )
  }

  const visible = filtered.slice(0, limit)

  return (
    <div className="pv-data-root">
      <div className="pv-subbar">
        <div className="pv-filter-box">
          <Search size={12} aria-hidden="true" />
          <input
            type="search"
            value={query}
            aria-label="筛选表格行"
            placeholder="筛选任意列…"
            onChange={(e) => { setQuery(e.target.value); setLimit(TABLE_PAGE_SIZE) }}
          />
        </div>
        <span className="pv-data-stat">
          {filtered.length}/{parsed.rows.length} 行 · {parsed.headers.length} 列
        </span>
      </div>

      {parsed.headers.length === 0 ? (
        <div className="workspace-preview-message">空表格文件</div>
      ) : (
        <div className="pv-table-wrap">
          <table className="pv-data-grid">
            <thead>
              <tr>
                <th className="pv-col-idx">#</th>
                {parsed.headers.map((header, idx) => (
                  <th key={idx}>
                    <button type="button" className="pv-th-btn" onClick={() => toggleSort(idx)}>
                      <span>{header}</span>
                      {sortCol === idx && (sortDir === 'asc' ? <ArrowUp size={11} /> : <ArrowDown size={11} />)}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visible.map((row, rowIdx) => (
                <tr key={rowIdx}>
                  <td className="pv-col-idx">{rowIdx + 1}</td>
                  {row.map((cell, colIdx) => (
                    <td key={colIdx} title={`${cell}\n（双击复制）`} onDoubleClick={() => copyCell(cell)}>
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {filtered.length > limit && (
            <button type="button" className="pv-load-more" onClick={() => setLimit((v) => v + TABLE_PAGE_SIZE)}>
              加载更多（剩余 {filtered.length - limit} 行）
            </button>
          )}
        </div>
      )}

      <footer className="workspace-preview-status">
        <span>{isTsv ? 'TSV' : 'CSV'} 交互表格 · 双击单元格复制{parsed.truncated ? ' · 超长文件已截断至前 5000 行' : ''}</span>
        <span>{formatFileSize(size)}</span>
      </footer>
    </div>
  )
}

function matchesJsonQuery(key: string, value: unknown, q: string): boolean {
  if (!q) return true
  if (key.toLowerCase().includes(q)) return true
  if (value === null) return 'null'.includes(q)
  if (typeof value !== 'object') return String(value).toLowerCase().includes(q)
  if (Array.isArray(value)) return value.some((item, idx) => matchesJsonQuery(String(idx), item, q))
  return Object.entries(value as Record<string, unknown>).some(([k, v]) => matchesJsonQuery(k, v, q))
}

function JsonNode({
  label,
  value,
  path,
  depth,
  defaultDepth,
  query
}: {
  label?: string
  value: unknown
  path: string
  depth: number
  defaultDepth: number
  query: string
}) {
  const isObj = value !== null && typeof value === 'object'
  const isArr = Array.isArray(value)
  const entries = isObj
    ? (isArr
        ? (value as unknown[]).map((v, i) => [String(i), v] as [string, unknown])
        : Object.entries(value as Record<string, unknown>))
    : []
  const [open, setOpen] = useState(depth < defaultDepth || Boolean(query))
  const effectiveOpen = query ? true : open

  const copyValue = () => {
    const payload = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
    void navigator.clipboard.writeText(payload).then(
      () => ui.toast.info(`已复制 ${path}`),
      () => ui.toast.error('复制失败')
    )
  }

  if (!isObj) {
    const cls = value === null
      ? 'pv-json-null'
      : typeof value === 'string'
        ? 'pv-json-str'
        : typeof value === 'number'
          ? 'pv-json-num'
          : 'pv-json-bool'
    const formatted = typeof value === 'string' ? JSON.stringify(value) : String(value)
    return (
      <div className="pv-json-row" style={{ paddingLeft: depth * 16 }}>
        <span className="pv-json-pad" aria-hidden="true" />
        {label !== undefined && <><span className="pv-json-key">{JSON.stringify(label)}</span><span className="pv-json-punct">: </span></>}
        <span className={cls}>{formatted}</span>
        <button type="button" className="pv-json-copy" onClick={copyValue} title={`复制值（${path}）`} aria-label={`复制 ${path}`}>
          <Copy size={10} aria-hidden="true" />
        </button>
      </div>
    )
  }

  const visibleEntries = query
    ? entries.filter(([k, v]) => matchesJsonQuery(k, v, query))
    : entries

  return (
    <div className="pv-json-branch">
      <div className="pv-json-row" style={{ paddingLeft: depth * 16 }}>
        <button type="button" className="pv-json-toggle" onClick={() => setOpen((v) => !v)} aria-expanded={effectiveOpen}>
          {effectiveOpen ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
        </button>
        {label !== undefined && <><span className="pv-json-key">{JSON.stringify(label)}</span><span className="pv-json-punct">: </span></>}
        <span className="pv-json-punct">{isArr ? '[' : '{'}</span>
        {!effectiveOpen && <span className="pv-json-summary">{entries.length} {isArr ? '项' : '键'} {isArr ? ']' : '}'}</span>}
        {effectiveOpen && entries.length === 0 && <span className="pv-json-punct">{isArr ? ']' : '}'}</span>}
        <button type="button" className="pv-json-copy" onClick={copyValue} title={`复制 JSON（${path}）`} aria-label={`复制 ${path}`}>
          <Copy size={10} aria-hidden="true" />
        </button>
      </div>
      {effectiveOpen && entries.length > 0 && (
        <div>
          {visibleEntries.slice(0, 500).map(([k, v]) => (
            <JsonNode
              key={k}
              label={isArr ? undefined : k}
              value={v}
              path={isArr ? `${path}[${k}]` : `${path}.${k}`}
              depth={depth + 1}
              defaultDepth={defaultDepth}
              query={query}
            />
          ))}
          {visibleEntries.length > 500 && (
            <div className="pv-json-summary" style={{ paddingLeft: (depth + 1) * 16 }}>
              … 已省略其余 {visibleEntries.length - 500} 项（请使用筛选或切换源码查看）
            </div>
          )}
          <div className="pv-json-row pv-json-punct" style={{ paddingLeft: depth * 16 + 18 }}>
            {isArr ? ']' : '}'}
          </div>
        </div>
      )}
    </div>
  )
}

export function JsonTreePane({
  content,
  isJsonl = false,
  size
}: {
  content: string
  isJsonl?: boolean
  size?: number
}) {
  const [query, setQuery] = useState('')
  const [expandLevel, setExpandLevel] = useState(2)
  const [treeKey, setTreeKey] = useState(0)

  const parsed = useMemo<{ ok: true; data: unknown; count: number } | { ok: false; error: string }>(() => {
    try {
      // 带 UTF-8 BOM 的文件先剥掉前导 BOM，否则 JSON.parse 会报语法错误
      const clean = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content
      if (isJsonl) {
        const lines = clean.split(/\r\n|\n|\r/).filter((l) => l.trim().length > 0)
        const items = lines.map((line, i) => {
          try { return JSON.parse(line) }
          catch (err) { throw new Error(`第 ${i + 1} 行 JSON 语法错误：${err instanceof Error ? err.message : String(err)}`) }
        })
        return { ok: true, data: items, count: items.length }
      }
      const data = JSON.parse(clean)
      const count = Array.isArray(data) ? data.length : (data && typeof data === 'object' ? Object.keys(data).length : 1)
      return { ok: true, data, count }
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) }
    }
  }, [content, isJsonl])

  const setDepth = (d: number) => {
    setExpandLevel(d)
    setTreeKey((v) => v + 1)
  }

  return (
    <div className="pv-data-root">
      <div className="pv-subbar">
        <div className="pv-filter-box">
          <Search size={12} aria-hidden="true" />
          <input
            type="search"
            value={query}
            aria-label="筛选 JSON 键值"
            placeholder="搜索键名或值…"
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <button type="button" onClick={() => setDepth(6)}>全部展开</button>
        <button type="button" onClick={() => setDepth(1)}>折叠</button>
      </div>

      {!parsed.ok ? (
        <div className="workspace-preview-message" role="alert">
          JSON 解析失败（可切到「源码」模式查看原文）：{parsed.error}
        </div>
      ) : (
        <div className="pv-json-tree" key={treeKey}>
          <JsonNode value={parsed.data} path="$" depth={0} defaultDepth={expandLevel} query={query.trim().toLowerCase()} />
        </div>
      )}

      <footer className="workspace-preview-status">
        <span>{isJsonl ? 'JSONL 记录树' : 'JSON 结构树'}{parsed.ok ? ` · ${parsed.count} 个顶层项` : ''}</span>
        <span>{formatFileSize(size)}</span>
      </footer>
    </div>
  )
}
