import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { History, X } from 'lucide-react'
import type { ThemedToken } from 'shiki'
import type { GitBlameData, GitBlameLine, GitUiBridge } from '../../../../shared/git-ui'
import { ensureShikiLanguage, fileShikiLanguage, getSharedHighlighter } from '../../ui/shiki'
import { GitTooltip } from './GitTooltip'

interface Props {
  api: GitUiBridge
  dir: string
  file: string
  refSha?: string
  refLabel?: string
  onClose: () => void
  onJumpCommit?: (sha: string) => void
  onFileHistory?: (path: string) => void
}

const relativeTime = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' })

function formatEpochRelative(unixSeconds: number): string {
  if (!unixSeconds || !Number.isFinite(unixSeconds)) return '未知时间'
  const diffSec = unixSeconds - Math.floor(Date.now() / 1000)
  if (Math.abs(diffSec) < 45) return '刚刚'
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ['year', 365 * 24 * 60 * 60], ['month', 30 * 24 * 60 * 60], ['week', 7 * 24 * 60 * 60],
    ['day', 24 * 60 * 60], ['hour', 60 * 60], ['minute', 60]
  ]
  for (const [unit, duration] of units) {
    if (Math.abs(diffSec) >= duration) return relativeTime.format(Math.round(diffSec / duration), unit)
  }
  return relativeTime.format(Math.round(diffSec), 'second')
}

function formatEpochFull(unixSeconds: number): string {
  if (!unixSeconds || !Number.isFinite(unixSeconds)) return ''
  try {
    return new Date(unixSeconds * 1000).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return ''
  }
}

function heatBucket(time: number, minTime: number, maxTime: number, uncommitted?: boolean): number {
  if (uncommitted) return 4
  if (!time || maxTime <= minTime) return 3
  const ratio = (time - minTime) / (maxTime - minTime)
  if (ratio >= 0.75) return 4
  if (ratio >= 0.45) return 3
  if (ratio >= 0.2) return 2
  return 1
}

function useBlameHighlight(lines: readonly GitBlameLine[], file: string) {
  const [colors, setColors] = useState(() => new Map<number, ThemedToken[]>())
  useEffect(() => {
    const language = fileShikiLanguage(file)
    if (!lines.length || language === 'plaintext') {
      setColors(new Map())
      return
    }
    let stale = false
    void getSharedHighlighter().then(async (highlighter) => {
      await ensureShikiLanguage(highlighter, language)
      if (stale) return
      const safeLines = lines.map(item => item.content.length <= 10000 ? item.content : '')
      const tokenized = highlighter.codeToTokens(safeLines.join('\n'), {
        lang: language,
        themes: { light: 'github-light', dark: 'github-dark' },
        defaultColor: false
      }).tokens
      const next = new Map<number, ThemedToken[]>()
      lines.forEach((item, index) => {
        if (item.content.length <= 10000 && tokenized[index]) next.set(item.line, tokenized[index])
      })
      setColors(next)
    }).catch(() => { /* 语法包不可用时回退纯文本 */ })
    return () => { stale = true }
  }, [lines, file])
  return colors
}

export function GitBlameView({ api, dir, file, refSha, refLabel, onClose, onJumpCommit, onFileHistory }: Props) {
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false)
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(500)
  const [state, setState] = useState<{ loading: boolean; data?: GitBlameData; error?: string }>({ loading: true })
  const sequence = useRef(0)

  useEffect(() => {
    const id = ++sequence.current
    setLimit(500)
    if (typeof api.blame !== 'function') {
      setState({ loading: false, error: '当前版本不支持逐行追溯 (Blame)' })
      return
    }
    setState({ loading: true })
    void api.blame({ dir, file, ...(refSha ? { ref: refSha } : {}), ignoreWhitespace }).then(result => {
      if (id !== sequence.current) return
      if (result.ok) setState({ loading: false, data: result.data })
      else setState({ loading: false, error: result.error })
    }).catch(error => {
      if (id === sequence.current) setState({ loading: false, error: String(error) })
    })
    return () => { sequence.current++ }
  }, [api, dir, file, refSha, ignoreWhitespace])

  const filteredLines = useMemo(() => {
    const all = state.data?.lines ?? []
    const needle = query.trim().toLowerCase()
    if (!needle) return all
    return all.filter(line =>
      line.content.toLowerCase().includes(needle)
      || line.author.toLowerCase().includes(needle)
      || line.shortHash.toLowerCase().includes(needle)
      || line.summary.toLowerCase().includes(needle)
    )
  }, [state.data?.lines, query])

  const visible = useMemo(() => filteredLines.slice(0, limit), [filteredLines, limit])
  const colors = useBlameHighlight(visible, file)

  const timeBounds = useMemo(() => {
    const times = (state.data?.lines ?? []).filter(item => !item.uncommitted && item.authorTime > 0).map(item => item.authorTime)
    if (!times.length) return { min: 0, max: 0 }
    return { min: Math.min(...times), max: Math.max(...times) }
  }, [state.data?.lines])

  const versionBadge = refLabel || (refSha ? refSha.slice(0, 7) : '工作区')

  return <section className="gw-diff gw-diff-pane gw-blame-pane" aria-label="逐行追溯 (Blame)">
    <div className="gw-row gw-diffbar gw-diff-bar gw-wrap">
      <span className="gw-badge">逐行追溯</span>
      <strong className="gw-clip gw-mono" title={file}>{file}</strong>
      <span className="gw-count gw-mono" title={refSha || '当前工作区版本'}>{versionBadge}</span>
      <GitTooltip title="忽略空白差异 (-w)" desc="追溯时忽略仅缩进或空格改动的提交，聚焦真正的逻辑修改者">
        <label className="gw-auto-resolve-opt">
          <input type="checkbox" checked={ignoreWhitespace} onChange={event => setIgnoreWhitespace(event.target.checked)} />
          忽略空白 (-w)
        </label>
      </GitTooltip>
      <div className="gw-row gw-find">
        <input className="gw-input" type="search" aria-label="筛选追溯内容" placeholder="筛选代码 / 作者 / 哈希…"
          value={query} onChange={event => { setQuery(event.target.value); setLimit(500) }} />
      </div>
      <div className="gw-spacer" />
      <div className="gw-row">
        {onFileHistory && <GitTooltip title="查看文件演进历史" desc="追踪该文件的提交记录（含重命名前的历史版本）">
          <button type="button" className="gw-btn gw-btn-sm" onClick={() => onFileHistory(file)}><History size={13} />演进历史</button>
        </GitTooltip>}
        <GitTooltip title="返回差异对比" desc="关闭逐行追溯，切回当前文件的 Diff 对比视图">
          <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" onClick={onClose}><X size={14} />返回差异</button>
        </GitTooltip>
      </div>
    </div>
    {state.data?.note && <div role="status" className="gw-notice">{state.data.note}</div>}
    <div className="gw-scroll gw-code gw-blame-scroll">
      {state.loading ? <div className="gw-empty" role="status">正在读取逐行追溯…</div>
        : state.error ? <div className="gw-empty" role="alert">{state.error}</div>
          : !state.data || state.data.binary || !visible.length ? <div className="gw-empty">
            {state.data?.binary ? '二进制文件，不支持逐行追溯' : query.trim() ? '没有匹配筛选条件的代码行' : '暂无可追溯的代码行'}
          </div>
            : <table className="gw-blame-table"><tbody>
              {visible.map((item, idx) => {
                const prev = visible[idx - 1]
                const groupStart = !prev || prev.commitSha !== item.commitSha
                const heat = heatBucket(item.authorTime, timeBounds.min, timeBounds.max, item.uncommitted)
                const tokens = colors.get(item.line)
                const tipTitle = item.uncommitted ? '当前工作区未提交修改' : `${item.shortHash} · ${item.summary || '（无提交说明）'}`
                const tipDesc = item.uncommitted
                  ? '此行在工作区中被新增或修改，尚未写入提交历史'
                  : [
                    `${item.author}${item.authorEmail ? ` <${item.authorEmail}>` : ''}`,
                    formatEpochFull(item.authorTime),
                    item.filename && item.filename !== file ? `原路径：${item.filename}` : ''
                  ].filter(Boolean).join(' · ')
                return <tr key={item.line} className={`gw-blame-row${groupStart ? ' group-start' : ''}`} data-blame-line={item.line}>
                  <td className="gw-blame-meta">
                    <GitTooltip title={tipTitle} desc={tipDesc} className="gw-blame-tip">
                      <div className="gw-blame-meta-inner">
                        <span className={`gw-blame-heat gw-blame-heat-${heat}`} aria-hidden="true" />
                        {groupStart ? <>
                          {item.uncommitted
                            ? <span className="gw-blame-uncommitted">未提交</span>
                            : <button type="button" className="gw-blame-sha" onClick={() => onJumpCommit?.(item.commitSha)}>{item.shortHash}</button>}
                          <span className="gw-blame-author gw-clip">{item.author}</span>
                          <span className="gw-blame-time">{formatEpochRelative(item.authorTime)}</span>
                        </> : <span className="gw-blame-cont" aria-hidden="true" />}
                      </div>
                    </GitTooltip>
                  </td>
                  <td className="gw-blame-ln">{item.line}</td>
                  <td className="gw-blame-code"><code>{tokens
                    ? tokens.map((token, tokenIndex) => <span className="code-token" style={token.htmlStyle as CSSProperties} key={tokenIndex}>{token.content}</span>)
                    : item.content}</code></td>
                </tr>
              })}
            </tbody></table>}
      {filteredLines.length > limit && <div className="gw-blame-more">
        <button type="button" className="gw-btn gw-btn-sm" onClick={() => setLimit(limit + 500)}>显示更多（剩余 {filteredLines.length - limit} 行）</button>
      </div>}
    </div>
  </section>
}
