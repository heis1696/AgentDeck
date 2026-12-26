/**
 * AssetInspectorDrawer：右侧滑出资产源码与配置编辑器抽屉。
 * 平时零占位，点击矩阵能力名或「新建技能 / 新建 MCP」时滑出：
 * - Skill：编辑 SKILL.md（name / description / body）+ 保存 / 删除 + 同步目标详情（含 agents 共享位）
 * - MCP：编辑传输配置（stdio/http/sse）+ 连通性探测 bridge.mcp.probe + 同步目标 + Agent 绑定摘要 + 保存 / 删除
 */
import { useEffect, useRef, useState } from 'react'
import { Activity, Check, LoaderCircle, RefreshCw, Server, Sparkles, Trash2, X } from 'lucide-react'
import { bridge, type AgentInfo } from '../../api'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { ui } from '../../ui/interaction-center'
import { TargetChips, TargetStates, errText, linesToArray, linesToRecord, recordToLines } from './shared/ui'
import type { McpMeta, McpProbeResult, McpTarget, McpTransport } from '../../../../shared/extensions'
import type { SkillDetail, SkillTarget } from '../../../../shared/skills'

export type InspectorTarget =
  | { kind: 'skill'; name: string | null }
  | { kind: 'mcp'; server: McpMeta | null }

interface SkillDraft {
  name: string
  description: string
  body: string
  files: string[]
  originName: string | null
}

interface McpDraft {
  name: string
  description: string
  type: McpTransport['type']
  command: string
  argsText: string
  envText: string
  cwd: string
  url: string
  headersText: string
  originName: string | null
}

function mcpToDraft(server: McpMeta | null): McpDraft {
  if (!server) {
    return {
      name: '',
      description: '',
      type: 'stdio',
      command: '',
      argsText: '',
      envText: '',
      cwd: '',
      url: '',
      headersText: '',
      originName: null
    }
  }
  const t = server.transport
  return {
    name: server.name,
    description: server.description,
    type: t.type,
    command: t.type === 'stdio' ? t.command : '',
    argsText: t.type === 'stdio' ? (t.args ?? []).join('\n') : '',
    envText: t.type === 'stdio' ? recordToLines(t.env) : '',
    cwd: t.type === 'stdio' ? (t.cwd ?? '') : '',
    url: t.type === 'stdio' ? '' : t.url,
    headersText: t.type === 'stdio' ? '' : recordToLines(t.headers),
    originName: server.name
  }
}

function draftToTransport(draft: McpDraft): McpTransport {
  if (draft.type === 'stdio') {
    const args = linesToArray(draft.argsText)
    const env = linesToRecord(draft.envText)
    const cwd = draft.cwd.trim()
    return {
      type: 'stdio',
      command: draft.command.trim(),
      ...(args.length ? { args } : {}),
      ...(Object.keys(env).length ? { env } : {}),
      ...(cwd ? { cwd } : {})
    }
  }
  const headers = linesToRecord(draft.headersText)
  return {
    type: draft.type,
    url: draft.url.trim(),
    ...(Object.keys(headers).length ? { headers } : {})
  }
}

export interface AssetInspectorDrawerProps {
  target: InspectorTarget | null
  skillTargets: readonly SkillTarget[]
  skillStates: TargetStates
  skillTargetsLoaded: boolean
  mcpTargets: readonly McpTarget[]
  mcpStates: TargetStates
  mcpTargetsLoaded: boolean
  assignableAgents: readonly AgentInfo[]
  skillWritesBlocked: boolean
  mcpWritesBlocked: boolean
  onClose: () => void
  onChanged: () => Promise<void> | void
  onToggleSkillTarget: (name: string, targetId: string) => Promise<void> | void
  onToggleMcpTarget: (name: string, targetId: string) => Promise<void> | void
  onToggleAgentAttach: (mcpName: string, agentId: string) => Promise<void> | void
}

export function AssetInspectorDrawer({
  target,
  skillTargets,
  skillStates,
  skillTargetsLoaded,
  mcpTargets,
  mcpStates,
  mcpTargetsLoaded,
  assignableAgents,
  skillWritesBlocked,
  mcpWritesBlocked,
  onClose,
  onChanged,
  onToggleSkillTarget,
  onToggleMcpTarget,
  onToggleAgentAttach
}: AssetInspectorDrawerProps) {
  const open = target !== null
  const drawerRef = useRef<HTMLDivElement>(null)
  useInteractionLayer<HTMLDivElement>({
    open,
    onClose,
    kind: 'modal',
    name: 'asset-inspector-drawer',
    trap: true,
    layerRef: drawerRef
  })

  const [skillDraft, setSkillDraft] = useState<SkillDraft | null>(null)
  const [skillLoading, setSkillLoading] = useState(false)
  const [skillLoadError, setSkillLoadError] = useState<string | null>(null)

  const [mcpDraft, setMcpDraft] = useState<McpDraft | null>(null)
  const [probing, setProbing] = useState(false)
  const [probeResult, setProbeResult] = useState<McpProbeResult | null>(null)
  const [probeError, setProbeError] = useState<string | null>(null)

  const [busy, setBusy] = useState(false)
  const loadSeqRef = useRef(0)

  const loadSkill = async (name: string) => {
    const seq = ++loadSeqRef.current
    setSkillLoading(true)
    setSkillLoadError(null)
    try {
      const detail: SkillDetail | null = await bridge.skills.get(name)
      if (seq !== loadSeqRef.current) return
      if (!detail) {
        setSkillLoadError(`未找到技能「${name}」`)
        setSkillDraft(null)
      } else {
        setSkillDraft({
          name: detail.name,
          description: detail.description,
          body: detail.body,
          files: detail.files,
          originName: detail.name
        })
      }
    } catch (e) {
      if (seq === loadSeqRef.current) setSkillLoadError(errText(e))
    } finally {
      if (seq === loadSeqRef.current) setSkillLoading(false)
    }
  }

  useEffect(() => {
    loadSeqRef.current++
    setProbeResult(null)
    setProbeError(null)
    setProbing(false)
    setBusy(false)

    if (!target) {
      setSkillDraft(null)
      setMcpDraft(null)
      setSkillLoadError(null)
      return
    }
    if (target.kind === 'skill') {
      setMcpDraft(null)
      if (target.name === null) {
        setSkillLoading(false)
        setSkillLoadError(null)
        setSkillDraft({ name: '', description: '', body: '', files: [], originName: null })
      } else {
        setSkillDraft(null)
        void loadSkill(target.name)
      }
    } else {
      setSkillDraft(null)
      setSkillLoading(false)
      setSkillLoadError(null)
      setMcpDraft(mcpToDraft(target.server))
    }
  }, [target])

  if (!target) return null

  const isSkill = target.kind === 'skill'
  const writesBlocked = isSkill ? skillWritesBlocked : mcpWritesBlocked

  const saveSkill = async () => {
    if (!skillDraft || busy || skillWritesBlocked) return
    const name = skillDraft.name.trim()
    if (!name) { ui.toast.error('技能名不能为空'); return }
    setBusy(true)
    try {
      const meta = await bridge.skills.save(name, {
        description: skillDraft.description,
        body: skillDraft.body,
        ...(skillDraft.originName ? { originName: skillDraft.originName } : {})
      })
      setSkillDraft({
        name: meta.name,
        description: meta.description,
        body: skillDraft.body,
        files: meta.files,
        originName: meta.name
      })
      await onChanged()
      ui.toast.success(`已保存技能「${meta.name}」`)
    } catch (e) {
      ui.toast.error('保存失败: ' + errText(e))
    } finally {
      setBusy(false)
    }
  }

  const removeSkill = async () => {
    if (!skillDraft?.originName || busy || skillWritesBlocked) return
    const name = skillDraft.originName
    if (!await ui.confirm({
      title: `删除技能「${name}」？`,
      body: '共享目录中的技能目录会被删除；已同步到各工具的副本不受影响，可稍后卸载。',
      danger: true,
      confirmText: '删除'
    })) return
    setBusy(true)
    try {
      await bridge.skills.delete(name)
      await onChanged()
      onClose()
      ui.toast.success(`已删除「${name}」`)
    } catch (e) {
      ui.toast.error('删除失败: ' + errText(e))
    } finally {
      setBusy(false)
    }
  }

  const saveMcp = async () => {
    if (!mcpDraft || busy || mcpWritesBlocked) return
    const name = mcpDraft.name.trim()
    if (!name) { ui.toast.error('MCP 服务器名不能为空'); return }
    if (mcpDraft.type === 'stdio' && !mcpDraft.command.trim()) { ui.toast.error('stdio 类型必须填写 command'); return }
    if (mcpDraft.type !== 'stdio' && !mcpDraft.url.trim()) { ui.toast.error(`${mcpDraft.type} 类型必须填写 url`); return }
    setBusy(true)
    try {
      const meta = await bridge.mcp.save(
        { name, description: mcpDraft.description, transport: draftToTransport(mcpDraft) },
        mcpDraft.originName ?? undefined
      )
      setMcpDraft(mcpToDraft(meta))
      await onChanged()
      ui.toast.success(`已保存 MCP「${meta.name}」`)
    } catch (e) {
      ui.toast.error('保存失败: ' + errText(e))
    } finally {
      setBusy(false)
    }
  }

  const removeMcp = async () => {
    if (!mcpDraft?.originName || busy || mcpWritesBlocked) return
    const name = mcpDraft.originName
    if (!await ui.confirm({
      title: `删除 MCP 服务器「${name}」？`,
      body: '共享目录中的定义文件会被删除；已安装到各 CLI 配置的键不受影响，可稍后卸载。',
      danger: true,
      confirmText: '删除'
    })) return
    setBusy(true)
    try {
      await bridge.mcp.delete(name)
      await onChanged()
      onClose()
      ui.toast.success(`已删除「${name}」`)
    } catch (e) {
      ui.toast.error('删除失败: ' + errText(e))
    } finally {
      setBusy(false)
    }
  }

  const probeMcp = async () => {
    if (!mcpDraft?.originName || probing) return
    const fn = bridge?.mcp?.probe
    if (typeof fn !== 'function') {
      ui.toast.info('当前运行环境暂不支持 MCP 连通性探测')
      return
    }
    setProbing(true)
    setProbeError(null)
    try {
      const res = await fn(mcpDraft.originName)
      setProbeResult(res)
      if (res.ok) ui.toast.success(`连通性探测成功（${res.latencyMs}ms）`)
      else ui.toast.warn(`探测失败：${res.detail}`)
    } catch (e) {
      const msg = errText(e)
      setProbeError(msg)
      ui.toast.error('探测出错: ' + msg)
    } finally {
      setProbing(false)
    }
  }

  const titleText = isSkill
    ? (skillDraft?.originName ?? target.name ?? '新建技能')
    : (mcpDraft?.originName ?? '新建 MCP 服务器')

  const subPath = isSkill
    ? `~/.agentdeck/skills/${(skillDraft?.name.trim() || target.name || '<name>')}/SKILL.md`
    : `~/.agentdeck/mcp/${(mcpDraft?.name.trim() || '<name>')}.mcp.json`

  const canProbe = !isSkill && Boolean(mcpDraft?.originName) && typeof bridge?.mcp?.probe === 'function'

  return (
    <div
      className="ch-drawer-backdrop"
      data-inspector-drawer
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <aside
        ref={drawerRef}
        className="ch-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={isSkill ? `技能详情：${titleText}` : `MCP 详情：${titleText}`}
      >
        <div className="ch-drawer-head">
          <div className="ch-drawer-head-copy">
            <div className="ch-drawer-title">
              <span className={`ch-cap-icon is-${target.kind}`} aria-hidden="true">
                {isSkill ? <Sparkles size={14} /> : <Server size={14} />}
              </span>
              <strong>{titleText}</strong>
              <span className="ch-pill">{isSkill ? '技能 SKILL.md' : 'MCP 服务器'}</span>
            </div>
            <div className="ch-drawer-sub">{subPath}</div>
          </div>
          <button type="button" className="btn ghost ch-btn-xs" onClick={onClose} aria-label="关闭抽屉">
            <X size={14} />
          </button>
        </div>

        <div className="ch-drawer-body">
          {writesBlocked && (
            <p className="ch-writes-blocked hint" data-ext-writes-blocked>
              共享目录未就绪或位置未知：保存、删除与目标同步已停用。
            </p>
          )}

          {isSkill && skillLoading && (
            <div className="ch-drawer-loading">
              <LoaderCircle size={16} className="spin" /> <span>正在读取 SKILL.md…</span>
            </div>
          )}

          {isSkill && !skillLoading && skillLoadError && (
            <div className="ch-drawer-error">
              <p>{skillLoadError}</p>
              {target.name && (
                <button type="button" className="btn ch-btn-xs" onClick={() => void loadSkill(target.name!)}>
                  <RefreshCw size={12} /> 重试
                </button>
              )}
            </div>
          )}

          {isSkill && skillDraft && (
            <>
              <label className="field">
                <span>技能名（即目录名，小写字母/数字/._-）</span>
                <input
                  value={skillDraft.name}
                  onChange={(e) => setSkillDraft({ ...skillDraft, name: e.target.value })}
                  placeholder="my-skill"
                />
              </label>
              <label className="field">
                <span>描述（写入 frontmatter，供各 CLI 触发判断）</span>
                <input
                  value={skillDraft.description}
                  onChange={(e) => setSkillDraft({ ...skillDraft, description: e.target.value })}
                  placeholder="这个技能做什么、什么时候适用"
                />
              </label>
              <label className="field">
                <span>SKILL.md 正文（平时收在抽屉，需要时随时编辑）</span>
                <textarea
                  className="ch-mono-textarea"
                  rows={13}
                  value={skillDraft.body}
                  onChange={(e) => setSkillDraft({ ...skillDraft, body: e.target.value })}
                  placeholder="在这里编写 Markdown 规范正文（保存时自动生成 frontmatter）…"
                  spellCheck={false}
                />
              </label>

              {skillDraft.files.length > 1 && (
                <div className="ch-drawer-files">
                  <span>包含附加文件（{skillDraft.files.length}）</span>
                  <div className="ch-file-chips">
                    {skillDraft.files.map((file) => <code key={file}>{file}</code>)}
                  </div>
                </div>
              )}

              <div className="ch-drawer-actions">
                {skillDraft.originName ? (
                  <button type="button" className="btn danger" disabled={busy || skillWritesBlocked} onClick={() => void removeSkill()}>
                    <Trash2 size={13} /> 删除
                  </button>
                ) : <span />}
                <button type="button" className="btn primary" disabled={busy || skillWritesBlocked} onClick={() => void saveSkill()}>
                  {busy ? '保存中…' : '保存改动'}
                </button>
              </div>

              <div className="ch-drawer-section">
                <div className="ch-drawer-section-head">
                  <h3>分发目标详情</h3>
                  <span>含 ~/.agents/skills 跨工具共享位（服务 AGY / OC / DSH）</span>
                </div>
                {!skillDraft.originName ? (
                  <p className="hint">先保存技能，即可同步到各工具目录。</p>
                ) : !skillTargetsLoaded ? (
                  <p className="hint">目标同步状态未知：请先重试刷新列表。</p>
                ) : (
                  <TargetChips
                    targets={skillTargets}
                    states={skillStates[skillDraft.originName]}
                    busy={busy || skillWritesBlocked}
                    onToggle={(targetId) => void onToggleSkillTarget(skillDraft.originName!, targetId)}
                  />
                )}
              </div>
            </>
          )}

          {!isSkill && mcpDraft && (
            <>
              <div className="ch-form-grid-2">
                <label className="field">
                  <span>名称（即文件名，小写字母/数字/._-）</span>
                  <input
                    value={mcpDraft.name}
                    onChange={(e) => setMcpDraft({ ...mcpDraft, name: e.target.value })}
                    placeholder="chrome-devtools"
                  />
                </label>
                <label className="field">
                  <span>描述</span>
                  <input
                    value={mcpDraft.description}
                    onChange={(e) => setMcpDraft({ ...mcpDraft, description: e.target.value })}
                    placeholder="该 MCP 服务器提供的工具能力"
                  />
                </label>
              </div>

              <div className="field">
                <span>传输类型</span>
                <div className="ext-seg">
                  {(['stdio', 'http', 'sse'] as const).map((type) => (
                    <button
                      key={type}
                      type="button"
                      className={mcpDraft.type === type ? 'active' : ''}
                      onClick={() => setMcpDraft({ ...mcpDraft, type })}
                    >
                      {type}
                    </button>
                  ))}
                </div>
              </div>

              {mcpDraft.type === 'stdio' ? (
                <>
                  <div className="ch-form-grid-2">
                    <label className="field">
                      <span>command *</span>
                      <input
                        className="ch-mono-input"
                        value={mcpDraft.command}
                        onChange={(e) => setMcpDraft({ ...mcpDraft, command: e.target.value })}
                        placeholder="npx"
                      />
                    </label>
                    <label className="field">
                      <span>工作目录 cwd（可选）</span>
                      <input
                        className="ch-mono-input"
                        value={mcpDraft.cwd}
                        onChange={(e) => setMcpDraft({ ...mcpDraft, cwd: e.target.value })}
                        placeholder="留空默认"
                      />
                    </label>
                  </div>
                  <label className="field">
                    <span>args（每行一项）</span>
                    <textarea
                      className="ch-mono-textarea"
                      rows={4}
                      value={mcpDraft.argsText}
                      onChange={(e) => setMcpDraft({ ...mcpDraft, argsText: e.target.value })}
                      placeholder={'-y\n@modelcontextprotocol/server-filesystem\nD:\\Specs'}
                      spellCheck={false}
                    />
                  </label>
                  <label className="field">
                    <span>env（每行 KEY=VALUE）</span>
                    <textarea
                      className="ch-mono-textarea"
                      rows={3}
                      value={mcpDraft.envText}
                      onChange={(e) => setMcpDraft({ ...mcpDraft, envText: e.target.value })}
                      placeholder="API_KEY=..."
                      spellCheck={false}
                    />
                  </label>
                </>
              ) : (
                <>
                  <label className="field">
                    <span>url *</span>
                    <input
                      className="ch-mono-input"
                      value={mcpDraft.url}
                      onChange={(e) => setMcpDraft({ ...mcpDraft, url: e.target.value })}
                      placeholder="https://mcp.example.com/sse"
                    />
                  </label>
                  <label className="field">
                    <span>headers（每行 KEY=VALUE）</span>
                    <textarea
                      className="ch-mono-textarea"
                      rows={4}
                      value={mcpDraft.headersText}
                      onChange={(e) => setMcpDraft({ ...mcpDraft, headersText: e.target.value })}
                      placeholder="Authorization=Bearer ..."
                      spellCheck={false}
                    />
                  </label>
                </>
              )}

              <div className="ch-drawer-actions">
                <div className="ch-drawer-actions-left">
                  {mcpDraft.originName && (
                    <button type="button" className="btn danger" disabled={busy || mcpWritesBlocked} onClick={() => void removeMcp()}>
                      <Trash2 size={13} /> 删除
                    </button>
                  )}
                  {canProbe && (
                    <button
                      type="button"
                      className="btn"
                      data-mcp-probe-btn
                      disabled={probing || busy}
                      onClick={() => void probeMcp()}
                    >
                      <Activity size={13} className={probing ? 'spin' : ''} />
                      {probing ? '探测中…' : '探测连通性'}
                    </button>
                  )}
                </div>
                <button type="button" className="btn primary" disabled={busy || mcpWritesBlocked} onClick={() => void saveMcp()}>
                  {busy ? '保存中…' : '保存改动'}
                </button>
              </div>

              {(probeResult || probeError) && (
                <div className={`ch-probe-box ${probeError || !probeResult?.ok ? 'is-fail' : 'is-ok'}`} data-mcp-probe-result>
                  <div className="ch-probe-head">
                    <b className="ch-probe-status">
                      {probeError || !probeResult?.ok ? (
                        <X size={13} aria-hidden="true" />
                      ) : (
                        <Check size={13} aria-hidden="true" />
                      )}
                      <span>{probeError ? '探测出错' : probeResult?.ok ? '连通性正常' : '探测失败'}</span>
                    </b>
                    {probeResult && <span className="ch-probe-latency">{probeResult.latencyMs}ms</span>}
                  </div>
                  <p>{probeError ?? probeResult?.detail}</p>
                  {probeResult?.tools && probeResult.tools.length > 0 && (
                    <div className="ch-probe-tools">
                      <span>暴露工具（{probeResult.tools.length}）：</span>
                      <div className="ch-file-chips">
                        {probeResult.tools.map((tool) => <code key={tool}>{tool}</code>)}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {mcpDraft.originName && (
                <>
                  <div className="ch-drawer-section">
                    <div className="ch-drawer-section-head">
                      <h3>全局分发目标</h3>
                      <span>点击安装 / 卸载到用户级 CLI 配置</span>
                    </div>
                    {!mcpTargetsLoaded ? (
                      <p className="hint">目标同步状态未知：请先重试刷新列表。</p>
                    ) : mcpTargets.length === 0 ? (
                      <p className="hint">当前没有可写入的全局 MCP 目标。</p>
                    ) : (
                      <TargetChips
                        targets={mcpTargets}
                        states={mcpStates[mcpDraft.originName]}
                        busy={busy || mcpWritesBlocked}
                        onToggle={(targetId) => void onToggleMcpTarget(mcpDraft.originName!, targetId)}
                      />
                    )}
                  </div>

                  <div className="ch-drawer-section">
                    <div className="ch-drawer-section-head">
                      <h3>按需装配 Agent（会话级注入）</h3>
                      <span>仅随选中 Agent 会话注入，不污染全局配置</span>
                    </div>
                    {assignableAgents.length === 0 ? (
                      <p className="hint">暂无自定义 Agent。</p>
                    ) : (
                      <div className="ch-inspector-agents">
                        {assignableAgents.map((agent) => {
                          const attached = Boolean(agent.attachedMcpServers?.includes(mcpDraft.originName!))
                          return (
                            <button
                              key={agent.id}
                              type="button"
                              className={`ch-agent-chip ${attached ? 'active' : ''}`}
                              disabled={busy || mcpWritesBlocked}
                              onClick={() => void onToggleAgentAttach(mcpDraft.originName!, agent.id)}
                            >
                              <span className="ch-a-dot" style={{ backgroundColor: agent.color || 'var(--accent)' }} />
                              <span>{agent.name}</span>
                              <small>{agent.backend}</small>
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </aside>
    </div>
  )
}
