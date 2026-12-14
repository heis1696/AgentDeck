import { ChevronDown, ChevronUp, Terminal } from 'lucide-react'
import { sanitizeGitOutput, type GitOutputEntry } from '../../../../shared/git-ui'
import { useSplitSize } from './useSplitSizes'

interface Props {
  entries: GitOutputEntry[]
  open: boolean
  onToggle: () => void
  onBackups: () => void
}

function Command({ entry }: { entry: GitOutputEntry }) {
  return <><span className={entry.ok ? 'gw-good' : 'gw-danger'} aria-label={entry.ok ? '成功' : '失败'}>●</span>
    <code className="gw-clip">{sanitizeGitOutput(entry.cmd)}</code><span className="gw-end">{entry.durationMs} ms</span></>
}

export function GitOutputDrawer({ entries, open, onToggle, onBackups }: Props) {
  const Chevron = open ? ChevronDown : ChevronUp
  const output = useSplitSize('output')
  return <section className="gw-output" style={open ? { height: output.size } : undefined}>
    {open && <div {...output.splitter} />}
    <div className="gw-output-bar">
      <button className="gw-path" aria-expanded={open} onClick={onToggle}><Terminal size={14} /> Output
        {entries.length ? <Command entry={entries[0]} /> : <span>暂无命令记录</span>}<Chevron size={14} />
      </button>
      {open && <button onClick={onBackups}>打开备份补丁目录</button>}
    </div>
    {open && <div className="gw-scroll">{entries.map(entry => <details key={entry.id}>
      <summary className="gw-row"><time>{new Date(entry.ts).toLocaleTimeString()}</time><Command entry={entry} /></summary>
      <pre>{sanitizeGitOutput(entry.cmd)} · exit {entry.code ?? '—'}{'\n'}stdout: {sanitizeGitOutput(entry.stdout)}{'\n'}stderr: {sanitizeGitOutput(entry.stderr)}{entry.backupPath && `\n备份：${entry.backupPath}`}</pre>
    </details>)}</div>}
  </section>
}
