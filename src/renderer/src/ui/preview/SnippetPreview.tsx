import { useEffect, useMemo, useState } from 'react'
import type { AgentDeckApi } from '../../../../shared/contracts'
import { canPreviewSnippet, snippetKindFor } from '../../../../shared/preview'
import { CodeViewer } from '../CodeViewer'
import { ui } from '../interaction-center'
import { CsvTablePane, JsonTreePane } from './DataPreviewPane'
import { MarkdownPreviewPane } from './MarkdownPreviewPane'
import { PreviewHeader } from './PreviewHeader'
import { compileAndRegisterSandbox, sandboxKindFor } from './sandboxCompiler'
import { WebPreviewPane } from './WebPreviewPane'

export { canPreviewSnippet, snippetKindFor }

export function SnippetPreview({
  file,
  code,
  lang,
  workdir,
  rootId,
  fullscreen,
  onToggleFullscreen
}: {
  file: string
  code: string
  lang?: string
  workdir?: string
  /** 独立窗资料回填的原任务根 id（SideDock 按页签 payload.taskId 解析）；缺省时主进程走手动复制兜底 */
  rootId?: string
  fullscreen?: boolean
  onToggleFullscreen?: () => void
}) {
  const kind = useMemo(() => snippetKindFor(lang), [lang])
  const previewable = kind !== 'code'
  const [mode, setMode] = useState<'preview' | 'source'>(previewable ? 'preview' : 'source')
  const [reloadKey, setReloadKey] = useState(0)
  const [sandbox, setSandbox] = useState<{ status: 'idle' | 'compiling' | 'ready' | 'error'; url?: string; error?: string; durationMs?: number }>({ status: 'idle' })

  const sbKind = useMemo(() => sandboxKindFor(lang), [lang])

  useEffect(() => {
    if (!sbKind || mode !== 'preview') return
    let cancelled = false
    setSandbox({ status: 'compiling' })
    void compileAndRegisterSandbox({ code, kind: sbKind, title: file, workdir }).then((res) => {
      if (cancelled) return
      if (res.ok && res.url) {
        setSandbox({ status: 'ready', url: res.url, durationMs: res.durationMs })
      } else {
        setSandbox({ status: 'error', error: res.error || '沙箱编译失败' })
      }
    })
    return () => { cancelled = true }
  }, [code, sbKind, file, workdir, mode, reloadKey])

  const popout = () => {
    if (!sandbox.url) return
    const host = (window as unknown as { agentdeck?: AgentDeckApi }).agentdeck
    if (!host?.openWebPreview) { ui.toast.error('独立窗口暂不可用'); return }
    void (rootId ? host.openWebPreview(sandbox.url, rootId) : host.openWebPreview(sandbox.url)).catch(() => ui.toast.error('无法弹出独立预览窗口'))
  }

  const badge = kind === 'code' ? (lang || 'CODE').toUpperCase() : kind.toUpperCase()
  const tone = sbKind ? 'web' : kind === 'code' ? 'code' : 'doc'

  return (
    <section className="workspace-preview" aria-label={`${file} 代码片段预览`}>
      <PreviewHeader
        badge={badge}
        tone={tone}
        pathLabel={file}
        modes={previewable ? [{ id: 'preview', label: sbKind ? '沙箱运行' : '预览' }, { id: 'source', label: '源码' }] : undefined}
        activeMode={mode}
        onModeChange={(m) => setMode(m === 'source' ? 'source' : 'preview')}
        onRefresh={sbKind && mode === 'preview' ? () => setReloadKey((v) => v + 1) : undefined}
        onPopout={sandbox.url ? popout : undefined}
        fullscreen={fullscreen}
        onToggleFullscreen={onToggleFullscreen}
      />

      {mode === 'source' || !previewable ? (
        <CodeViewer file={file} content={code} />
      ) : sbKind ? (
        sandbox.status === 'compiling' || sandbox.status === 'idle' ? (
          <div className="workspace-preview-message" role="status">正在离线编译沙箱…</div>
        ) : sandbox.status === 'error' || !sandbox.url ? (
          <div className="workspace-preview-message" role="alert">
            <div>沙箱编译失败：{sandbox.error ?? '未知错误'}</div>
            <button type="button" onClick={() => setMode('source')}>查看源码</button>
          </div>
        ) : (
          <WebPreviewPane
            url={sandbox.url}
            title={file}
            reloadKey={reloadKey}
            statusLeft={`离线沙箱运行 · ${sbKind.toUpperCase()}${sandbox.durationMs != null ? ` · 编译 ${sandbox.durationMs} ms` : ''}`}
            statusRight="隔离回环源"
          />
        )
      ) : kind === 'markdown' ? (
        <MarkdownPreviewPane content={code} filePath={file} size={code.length} />
      ) : kind === 'csv' || kind === 'tsv' ? (
        <CsvTablePane content={code} isTsv={kind === 'tsv'} size={code.length} />
      ) : (
        <JsonTreePane content={code} isJsonl={kind === 'jsonl'} size={code.length} />
      )}
    </section>
  )
}
