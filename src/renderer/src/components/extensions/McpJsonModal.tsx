/**
 * McpJsonModal & UrlInstallModal：轻量模态弹窗，分别承接：
 * 1) 粘贴标准 MCP JSON 片段批量导入（兼容 Claude Desktop / Cursor / Claude Code 格式）
 * 2) 从 Git URL 一键安装技能（bridge.skills.installFromUrl）
 */
import { useEffect, useRef, useState } from 'react'
import { CloudDownload, FileCode2, Globe, X } from 'lucide-react'
import { bridge } from '../../api'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { ui, isComposingKey } from '../../ui/interaction-center'
import { errText } from './shared/ui'
import type { McpTransport } from '../../../../shared/extensions'

const MCP_JSON_EXAMPLE = `{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/dir"]
    }
  }
}`

/** 兼容旧版 preload（无 mcp.importJson 时）在渲染层解析常见 mcpServers JSON 并逐条调用 mcp.save */
async function fallbackImportJson(rawJson: string): Promise<{ importedCount: number; errors: string[] }> {
  const parsed = JSON.parse(rawJson) as Record<string, unknown>
  const container = parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)
    ? (parsed.mcpServers as Record<string, unknown>)
    : parsed.mcp && typeof parsed.mcp === 'object' && !Array.isArray(parsed.mcp)
      ? (parsed.mcp as Record<string, unknown>)
      : parsed
  let importedCount = 0
  const errors: string[] = []
  for (const [name, rawEntry] of Object.entries(container)) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      errors.push(`${name}: 配置项必须是对象`)
      continue
    }
    const entry = rawEntry as Record<string, unknown>
    let transport: McpTransport
    if (typeof entry.command === 'string' && entry.command.trim()) {
      transport = {
        type: 'stdio',
        command: entry.command.trim(),
        ...(Array.isArray(entry.args) ? { args: entry.args.filter((a): a is string => typeof a === 'string') } : {}),
        ...(entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)
          ? { env: Object.fromEntries(Object.entries(entry.env).map(([k, v]) => [k, String(v)])) }
          : {}),
        ...(typeof entry.cwd === 'string' && entry.cwd.trim() ? { cwd: entry.cwd.trim() } : {})
      }
    } else if (typeof entry.url === 'string' && entry.url.trim()) {
      const type = entry.type === 'sse' ? 'sse' : 'http'
      transport = {
        type,
        url: entry.url.trim(),
        ...(entry.headers && typeof entry.headers === 'object' && !Array.isArray(entry.headers)
          ? { headers: Object.fromEntries(Object.entries(entry.headers).map(([k, v]) => [k, String(v)])) }
          : {})
      }
    } else {
      errors.push(`${name}: 缺少 command 或 url`)
      continue
    }
    try {
      await bridge.mcp.save({ name, description: typeof entry.description === 'string' ? entry.description : '', transport })
      importedCount++
    } catch (e) {
      errors.push(`${name}: ${errText(e)}`)
    }
  }
  return { importedCount, errors }
}

export function McpJsonModal({
  open,
  writesBlocked,
  onClose,
  onImported
}: {
  open: boolean
  writesBlocked: boolean
  onClose: () => void
  onImported: () => Promise<void> | void
}) {
  const layerRef = useRef<HTMLDivElement>(null)
  useInteractionLayer<HTMLDivElement>({
    open,
    onClose,
    kind: 'modal',
    name: 'mcp-json-modal',
    trap: true,
    layerRef
  })

  const [rawJson, setRawJson] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errors, setErrors] = useState<string[]>([])

  useEffect(() => {
    if (!open) return
    setRawJson('')
    setError(null)
    setErrors([])
    setBusy(false)
  }, [open])

  if (!open) return null

  const submit = async () => {
    if (busy || writesBlocked) return
    const text = rawJson.trim()
    if (!text) { setError('请先粘贴 MCP JSON 配置片段'); return }
    setBusy(true)
    setError(null)
    setErrors([])
    try {
      let importedCount = 0
      let itemErrors: string[] = []
      if (typeof bridge?.mcp?.importJson === 'function') {
        const res = await bridge.mcp.importJson(text)
        importedCount = res.imported.length
        itemErrors = res.errors
      } else {
        const res = await fallbackImportJson(text)
        importedCount = res.importedCount
        itemErrors = res.errors
      }
      if (importedCount > 0) await onImported()
      if (itemErrors.length === 0 && importedCount > 0) {
        ui.toast.success(`已导入 ${importedCount} 个 MCP 服务器`)
        onClose()
      } else if (importedCount > 0) {
        setErrors(itemErrors)
        ui.toast.warn(`已导入 ${importedCount} 个 MCP，${itemErrors.length} 项存在错误`)
      } else {
        setErrors(itemErrors)
        setError(itemErrors[0] ?? '未解析出有效的 MCP 服务器定义')
      }
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="overlay"
      ref={layerRef}
      data-mcp-json-modal
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div className="dialog ch-modal-dialog" role="dialog" aria-modal="true" aria-label="粘贴 MCP JSON 片段导入">
        <div className="ch-modal-head">
          <div className="ch-drawer-title">
            <FileCode2 size={16} className="ch-accent-icon" aria-hidden="true" />
            <h2>粘贴 MCP JSON 片段导入</h2>
          </div>
          <button type="button" className="btn ghost ch-btn-xs" onClick={onClose} aria-label="关闭">
            <X size={14} />
          </button>
        </div>
        <p className="hint ch-modal-desc">
          支持直接粘贴 Claude Desktop / Cursor / Claude Code 的 <code>mcpServers</code> JSON，自动规范化并导入共享库。
        </p>
        <label className="field">
          <span>MCP JSON 配置</span>
          <textarea
            className="ch-mono-textarea"
            rows={10}
            value={rawJson}
            onChange={(e) => setRawJson(e.target.value)}
            placeholder={MCP_JSON_EXAMPLE}
            spellCheck={false}
          />
        </label>
        {error && <p className="probe-fail" role="alert">{error}</p>}
        {errors.length > 0 && (
          <ul className="ch-error-list">
            {errors.map((msg, i) => <li key={i}>{msg}</li>)}
          </ul>
        )}
        <div className="dialog-footer">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className="btn primary" disabled={busy || writesBlocked || !rawJson.trim()} onClick={() => void submit()}>
            {busy ? '导入中…' : '解析并导入'}
          </button>
        </div>
      </div>
    </div>
  )
}

export function UrlInstallModal({
  open,
  writesBlocked,
  onClose,
  onInstalled
}: {
  open: boolean
  writesBlocked: boolean
  onClose: () => void
  onInstalled: () => Promise<void> | void
}) {
  const layerRef = useRef<HTMLDivElement>(null)
  useInteractionLayer<HTMLDivElement>({
    open,
    onClose,
    kind: 'modal',
    name: 'url-install-modal',
    trap: true,
    layerRef
  })

  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setUrl('')
    setError(null)
    setBusy(false)
  }, [open])

  if (!open) return null

  const submit = async () => {
    const ref = url.trim()
    if (!ref || busy || writesBlocked) return
    setBusy(true)
    setError(null)
    try {
      const res = await bridge.skills.installFromUrl(ref)
      await onInstalled()
      ui.toast.success(`从 ${res.sourceName} 导入 ${res.skills.length} 个技能`)
      onClose()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="overlay"
      ref={layerRef}
      data-url-install-modal
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div className="dialog ch-modal-dialog" role="dialog" aria-modal="true" aria-label="从 Git URL 一键安装技能">
        <div className="ch-modal-head">
          <div className="ch-drawer-title">
            <Globe size={16} className="ch-accent-icon" aria-hidden="true" />
            <h2>从 Git URL 一键安装技能</h2>
          </div>
          <button type="button" className="btn ghost ch-btn-xs" onClick={onClose} aria-label="关闭">
            <X size={14} />
          </button>
        </div>
        <p className="hint ch-modal-desc">
          将浅克隆仓库并扫描其中的 <code>SKILL.md</code> 技能资产全部导入共享库，同时登记为扩展源便于后续同步。
        </p>
        <label className="field">
          <span>Git 仓库 URL</span>
          <input
            className="ch-mono-input"
            value={url}
            disabled={busy}
            onChange={(e) => setUrl(e.target.value)}
            onKeyDown={(e) => { if (isComposingKey(e.nativeEvent)) return; if (e.key === 'Enter') void submit() }}
            placeholder="https://github.com/owner/repo"
          />
        </label>
        {error && <p className="probe-fail" role="alert">{error}</p>}
        <div className="dialog-footer">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className="btn primary" disabled={busy || writesBlocked || !url.trim()} onClick={() => void submit()}>
            <CloudDownload size={14} /> {busy ? '克隆并导入中…' : '一键安装'}
          </button>
        </div>
      </div>
    </div>
  )
}
