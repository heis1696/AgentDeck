import { ChevronDown, ChevronUp, CircleCheck, CircleX, Terminal } from 'lucide-react'
import { sanitizeGitOutput, type GitOutputEntry } from '../../../../shared/git-ui'
import { ui } from '../../ui/interaction-center'
import { useSplitSize } from './useSplitSizes'

interface Props {
  entries: GitOutputEntry[]
  open: boolean
  onToggle: () => void
  onBackups: () => void
}

function Command({ entry, latest = false }: { entry: GitOutputEntry; latest?: boolean }) {
  const errorDot = latest && !entry.ok
  return <><span className={errorDot ? 'gw-dot-err' : entry.ok ? 'gw-good' : 'gw-danger'} role="img" aria-label={entry.ok ? '成功' : '失败'}>{!errorDot && (entry.ok ? <CircleCheck size={13} aria-hidden="true" /> : <CircleX size={13} aria-hidden="true" />)}</span>
    <code className="gw-clip">{sanitizeGitOutput(entry.cmd)}</code><span className="gw-end">{entry.durationMs} ms</span></>
}

function outputText(entry: GitOutputEntry) {
  return `${sanitizeGitOutput(entry.cmd)} · exit ${entry.code ?? '—'}\nstdout: ${sanitizeGitOutput(entry.stdout)}\nstderr: ${sanitizeGitOutput(entry.stderr)}${entry.backupPath ? `\n备份：${sanitizeGitOutput(entry.backupPath)}` : ''}`
}

async function copyOutput(entry: GitOutputEntry) {
  try { await navigator.clipboard.writeText(outputText(entry)); ui.toast.success('输出已复制') }
  catch { ui.toast.error('复制失败') }
}

export function GitOutputDrawer({ entries, open, onToggle, onBackups }: Props) {
  const Chevron = open ? ChevronDown : ChevronUp
  const output = useSplitSize('output')
  const latest = entries[0]
  // 默认静默：无显式操作记录且未手动展开抽屉时，不占底部空间，消除“后台指令一直在跑”的焦虑感
  if (!open && !latest) return null
  return <section className="gw-output" style={open ? { height: output.size } : undefined}>
    {open && <div {...output.splitter} />}
    <div className="gw-output-bar">
      <button className="gw-path" aria-expanded={open} onClick={onToggle}><Terminal size={14} /> 命令日志
        {latest ? <Command entry={latest} latest /> : <span>暂无操作记录（后台状态检查已静默）</span>}<Chevron size={14} />
      </button>
      <button type="button" className="gw-btn gw-btn-sm gw-output-copy" aria-label="复制最新输出" disabled={!latest} onClick={() => { if (latest) void copyOutput(latest) }}>复制日志</button>
      {open && <button type="button" className="gw-btn gw-btn-sm" onClick={onBackups}>打开备份补丁目录</button>}
    </div>
    {open && <div className="gw-scroll">
      {!entries.length && <div className="gw-empty">暂无操作记录 · 提交、拉取、推送、切换分支等显式操作会记录在这里，后台状态刷新默认静默。</div>}
      {entries.map(entry => <details key={entry.id}>
        <summary className="gw-row"><time>{new Date(entry.ts).toLocaleTimeString()}</time><Command entry={entry} /></summary>
        <div className="gw-row gw-output-detail-actions"><button type="button" className="gw-btn gw-btn-sm gw-end" aria-label="复制此条输出" onClick={() => void copyOutput(entry)}>复制</button></div>
        <pre>{outputText(entry)}</pre>
      </details>)}
    </div>}
  </section>
}
