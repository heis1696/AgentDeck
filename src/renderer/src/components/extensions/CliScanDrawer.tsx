/**
 * CliScanDrawer：本机 CLI 反向扫描纳管抽屉。
 * 调用 bridge.sources.scanLocal() 发现散落在 ~/.claude / ~/.codex / ~/.zcode / ~/.agents / ~/.config/opencode 的既有技能与 MCP，
 * 勾选后调用 bridge.sources.importLocal() 批量收入共享库并刷新能力矩阵。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, LoaderCircle, RefreshCw, ScanSearch, Server, Sparkles, X } from 'lucide-react'
import { bridge } from '../../api'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { EmptyState } from '../../ui/EmptyState'
import { ui } from '../../ui/interaction-center'
import { errText } from './shared/ui'
import type { CliImportItemInput, CliScanItem, CliScanResult } from '../../../../shared/extensions'

function itemKey(item: CliScanItem): string {
  return item.kind === 'skill'
    ? `skill:${item.sourceCli}:${item.name}:${item.sourcePath}`
    : `mcp:${item.sourceCli}:${item.name}`
}

export interface CliScanDrawerProps {
  open: boolean
  initialResult?: CliScanResult | null
  writesBlocked: boolean
  onClose: () => void
  onImported: () => Promise<void> | void
}

export function CliScanDrawer({ open, initialResult, writesBlocked, onClose, onImported }: CliScanDrawerProps) {
  const drawerRef = useRef<HTMLDivElement>(null)
  useInteractionLayer<HTMLDivElement>({
    open,
    onClose,
    kind: 'modal',
    name: 'cli-scan-drawer',
    trap: true,
    layerRef: drawerRef
  })

  const [result, setResult] = useState<CliScanResult | null>(initialResult ?? null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set())
  const [importing, setImporting] = useState(false)
  const [importNotes, setImportNotes] = useState<{ imported: number; skipped: string[]; errors: string[] } | null>(null)
  const scanSeqRef = useRef(0)

  const runScan = useCallback(async () => {
    const fn = bridge?.sources?.scanLocal
    if (typeof fn !== 'function') {
      setError('当前运行环境暂不支持本机 CLI 扫描纳管')
      return
    }
    const seq = ++scanSeqRef.current
    setLoading(true)
    setError(null)
    try {
      const res = await fn()
      if (seq !== scanSeqRef.current) return
      setResult(res)
      const defaults = new Set<string>()
      for (const item of res.items) {
        if (!item.alreadyManaged) defaults.add(itemKey(item))
      }
      setSelectedKeys(defaults)
    } catch (e) {
      if (seq === scanSeqRef.current) setError(errText(e))
    } finally {
      if (seq === scanSeqRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    setImportNotes(null)
    void runScan()
    return () => { scanSeqRef.current++ }
  }, [open, runScan])

  const unmanagedItems = useMemo(
    () => (result?.items ?? []).filter((item) => !item.alreadyManaged),
    [result]
  )
  const managedItems = useMemo(
    () => (result?.items ?? []).filter((item) => item.alreadyManaged),
    [result]
  )

  if (!open) return null

  const toggleItem = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const selectAllUnmanaged = () => {
    setSelectedKeys(new Set(unmanagedItems.map(itemKey)))
  }

  const clearSelection = () => {
    setSelectedKeys(new Set())
  }

  const handleImport = async () => {
    if (importing || writesBlocked) return
    const fn = bridge?.sources?.importLocal
    if (typeof fn !== 'function') {
      ui.toast.error('当前运行环境暂不支持批量纳管')
      return
    }
    const chosen = (result?.items ?? []).filter((item) => selectedKeys.has(itemKey(item)))
    if (chosen.length === 0) return

    const payload: CliImportItemInput[] = chosen.map((item) =>
      item.kind === 'skill'
        ? { kind: 'skill', name: item.name, sourcePath: item.sourcePath, description: item.description }
        : { kind: 'mcp', name: item.name, description: item.description, transport: item.transport }
    )

    setImporting(true)
    try {
      const res = await fn(payload)
      setImportNotes({ imported: res.imported.length, skipped: res.skipped, errors: res.errors })
      await onImported()
      await runScan()
      if (res.errors.length === 0 && res.imported.length > 0) {
        ui.toast.success(`已反向纳管 ${res.imported.length} 项资产到共享库`)
        onClose()
      } else if (res.imported.length > 0) {
        ui.toast.warn(`已纳管 ${res.imported.length} 项，另有 ${res.errors.length} 项失败`)
      } else if (res.errors.length > 0) {
        ui.toast.error(`纳管失败：${res.errors[0]}`)
      } else {
        ui.toast.info(`已跳过 ${res.skipped.length} 项（均已在共享库）`)
      }
    } catch (e) {
      ui.toast.error('纳管失败: ' + errText(e))
    } finally {
      setImporting(false)
    }
  }

  return (
    <div
      className="ch-drawer-backdrop"
      data-scan-drawer
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <aside ref={drawerRef} className="ch-drawer" role="dialog" aria-modal="true" aria-label="本机 CLI 反向扫描纳管">
        <div className="ch-drawer-head">
          <div className="ch-drawer-head-copy">
            <div className="ch-drawer-title">
              <ScanSearch size={15} className="ch-accent-icon" aria-hidden="true" />
              <strong>本机 CLI 反向扫描纳管</strong>
            </div>
            <div className="ch-drawer-sub">
              {result
                ? `已扫描 ${result.scannedClis.join(' / ') || '本机 CLI'} · 发现 ${unmanagedItems.length} 项未纳管资产`
                : '扫描 ~/.claude / ~/.codex / ~/.zcode / ~/.agents 中的既有技能与 MCP'}
            </div>
          </div>
          <div className="ch-drawer-head-tools">
            <button type="button" className="btn ghost ch-btn-xs" disabled={loading || importing} onClick={() => void runScan()}>
              <RefreshCw size={12} className={loading ? 'spin' : ''} /> 重新扫描
            </button>
            <button type="button" className="btn ghost ch-btn-xs" onClick={onClose} aria-label="关闭抽屉">
              <X size={14} />
            </button>
          </div>
        </div>

        <div className="ch-drawer-body">
          {writesBlocked && (
            <p className="ch-writes-blocked hint" data-ext-writes-blocked>
              共享目录未知：纳管导入操作已停用，请先恢复共享目录读取。
            </p>
          )}

          {importNotes && (importNotes.errors.length > 0 || importNotes.skipped.length > 0) && (
            <div className="ch-scan-feedback">
              {importNotes.imported > 0 && <div>成功导入：{importNotes.imported} 项</div>}
              {importNotes.skipped.length > 0 && <div>跳过：{importNotes.skipped.join('、')}</div>}
              {importNotes.errors.length > 0 && <div className="ch-text-err">错误：{importNotes.errors.join('；')}</div>}
            </div>
          )}

          {loading && !result ? (
            <EmptyState icon={LoaderCircle} title="正在扫描本机 CLI 配置" description="正在检查各 CLI 用户目录下的技能与 MCP 服务器。" />
          ) : error && !result ? (
            <EmptyState
              compact
              icon={ScanSearch}
              title="本机 CLI 扫描失败"
              description={error}
              action={<button type="button" className="btn" onClick={() => void runScan()}><RefreshCw size={13} /> 重试</button>}
            />
          ) : !result || result.items.length === 0 ? (
            <EmptyState
              compact
              icon={ScanSearch}
              title="未发现外部 CLI 资产"
              description="当前未在本机 CLI 配置目录中发现可纳管的技能或 MCP 服务器。"
            />
          ) : (
            <>
              <div className="ch-scan-toolbar">
                <div className="ch-scan-clis">
                  {result.scannedClis.map((cli) => <span key={cli} className="ch-pill">{cli}</span>)}
                </div>
                {unmanagedItems.length > 0 && (
                  <div className="ch-scan-select-actions">
                    <button type="button" className="btn ghost ch-btn-xs" onClick={selectAllUnmanaged}>全选未纳管</button>
                    <button type="button" className="btn ghost ch-btn-xs" onClick={clearSelection}>清空</button>
                  </div>
                )}
              </div>

              {unmanagedItems.length === 0 ? (
                <p className="hint">所有已扫描到的本机 CLI 能力均已纳入 ~/.agentdeck 共享库。</p>
              ) : (
                <div className="ch-scan-list">
                  {unmanagedItems.map((item) => {
                    const key = itemKey(item)
                    const checked = selectedKeys.has(key)
                    return (
                      <label key={key} className={`ch-scan-item ${checked ? 'is-checked' : ''}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={importing || writesBlocked}
                          onChange={() => toggleItem(key)}
                        />
                        <span className={`ch-cap-icon is-${item.kind}`} aria-hidden="true">
                          {item.kind === 'skill' ? <Sparkles size={13} /> : <Server size={13} />}
                        </span>
                        <span className="ch-scan-item-copy">
                          <b>{item.name}</b>
                          <small>
                            {item.sourceCli} · {item.kind === 'skill' ? item.sourcePath : item.transport.type}
                            {item.description ? ` · ${item.description}` : ''}
                          </small>
                        </span>
                        <span className={`ch-pill ${item.kind === 'mcp' ? 'accent' : 'ok'}`}>
                          {item.kind === 'mcp' ? 'MCP' : '技能'}
                        </span>
                      </label>
                    )
                  })}
                </div>
              )}

              {managedItems.length > 0 && (
                <div className="ch-drawer-section">
                  <div className="ch-drawer-section-head">
                    <h3>已在共享库（{managedItems.length}）</h3>
                    <span>默认不重复导入</span>
                  </div>
                  <div className="ch-scan-list is-muted">
                    {managedItems.map((item) => {
                      const key = itemKey(item)
                      return (
                        <div key={key} className="ch-scan-item is-managed">
                          <Check size={14} className="ch-ok-icon" aria-hidden="true" />
                          <span className="ch-scan-item-copy">
                            <b>{item.name}</b>
                            <small>{item.sourceCli} · {item.kind === 'skill' ? item.sourcePath : item.transport.type}</small>
                          </span>
                          <span className="ch-pill">已纳管</span>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              <div className="ch-scan-footer">
                <button
                  type="button"
                  className="btn primary ch-scan-submit"
                  disabled={selectedKeys.size === 0 || importing || writesBlocked}
                  onClick={() => void handleImport()}
                >
                  {importing ? '正在纳管…' : `一键纳管选中项 (${selectedKeys.size})`}
                </button>
              </div>
            </>
          )}
        </div>
      </aside>
    </div>
  )
}
