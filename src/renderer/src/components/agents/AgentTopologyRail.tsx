import type { AgentGroup, AgentInfo, ApiPresetInfo } from '../../api'
import { ArrowLeft, MessageCircle, Plug, Zap } from 'lucide-react'
import { isPredictionAgent } from '../../../../shared/composer-prediction'
import { isSystemAgent } from '../../../../shared/triage'
import { resolveSubordinateIds } from '../../../../shared/team-evolution'
import { THINKING_LABELS } from './constants'

export interface AgentTopologyRailProps {
  draft: AgentInfo
  allAgents: AgentInfo[]
  preset?: ApiPresetInfo
  group?: AgentGroup
}

export function AgentTopologyRail({ draft, allAgents, preset, group }: AgentTopologyRailProps) {
  const isSys = isSystemAgent(draft)
  const thinkLabel = draft.thinking ? (THINKING_LABELS[draft.thinking] ?? draft.thinking) : '默认'
  const byId = new Map(allAgents.map((a) => [a.id, a]))

  // 我可驱使按有效名单（显式 ∪ 公共，去重）；「谁驱使我」在显式队长之外为公共草稿补「所有队长」节点
  const outboundSubs = resolveSubordinateIds(draft, allAgents)
    .map((id) => byId.get(id))
    .filter((a): a is AgentInfo => Boolean(a))
  const outboundCons = (draft.consultants ?? [])
    .map((id) => byId.get(id))
    .filter((a): a is AgentInfo => Boolean(a))
  const inboundLeaders = allAgents.filter(
    (a) => a.id !== draft.id && !isSystemAgent(a) && (a.subordinates ?? []).includes(draft.id)
  )
  const inboundConsult = allAgents.filter(
    (a) => a.id !== draft.id && !isSystemAgent(a) && (a.consultants ?? []).includes(draft.id)
  )

  return (
    <>
      {/* 实时名片预览 */}
      <div className="as-rail-card">
        <div className="as-rail-title">
          <span>名片实时预览</span>
          <span className="as-live-dot">同步</span>
        </div>

        <div className="as-preview-head">
          <div className="as-avatar-lg" style={{ background: draft.color }}>
            {(draft.name.trim() || '?').slice(0, 1)}
          </div>
          <div className="as-preview-id">
            <div className="as-preview-name">{draft.name.trim() || '未命名 Agent'}</div>
            <div className="as-preview-role">{draft.role?.trim() || '未设定位'}</div>
            {!isSys && group && (
              <span className="tm-group-badge" title={`分组：${group.name}`}>
                <span className="tm-group-dot" style={{ background: group.color }} aria-hidden="true" />
                {group.name}
              </span>
            )}
          </div>
        </div>

        <div className="tm-engine-strip as-preview-strip">
          <span className="tm-eng-chip"><strong>{draft.backend}</strong></span>
          <span className="tm-eng-sep">·</span>
          <span className="tm-eng-chip tm-mono">{draft.model?.trim() || (isPredictionAgent(draft) ? '模型未配置' : '平台默认')}</span>
          <span className="tm-eng-sep">·</span>
          <span className="tm-eng-chip">思考 <strong>{thinkLabel}</strong></span>
          {preset && (
            <>
              <span className="tm-eng-sep">·</span>
              <span className="tm-eng-chip">预设 <strong>{preset.name}</strong></span>
            </>
          )}
          {!isSys && draft.sharedWorkspace && (
            <>
              <span className="tm-eng-sep">·</span>
              <span className="tm-eng-chip is-readonly">共享只读</span>
            </>
          )}
          {!isSys && draft.isLeader && (
            <>
              <span className="tm-eng-sep">·</span>
              <span className="tm-eng-chip is-leader">队长</span>
            </>
          )}
          {!isSys && draft.isPublic && (
            <>
              <span className="tm-eng-sep">·</span>
              <span className="tm-eng-chip is-public">公共</span>
            </>
          )}
          {!isSys && (draft.attachedMcpServers?.length ?? 0) > 0 && (
            <>
              <span className="tm-eng-sep">·</span>
              <span
                className="tm-eng-chip"
                title={`会话级挂载 MCP：${draft.attachedMcpServers!.join('、')}`}
              >
                MCP <strong>{draft.attachedMcpServers!.length}</strong>
              </span>
            </>
          )}
        </div>

        <p className="as-preview-note">{draft.note?.trim() || '（暂无列表简介）'}</p>
      </div>

      {/* 双向协作拓扑微图（非系统内置角色展示） */}
      {!isSys && (
        <div className="as-rail-card">
          <div className="as-rail-title">
            <span>双向关系拓扑</span>
          </div>
          <div className="as-topo-box">
            <div className="as-topo-row">
              <span className="as-topo-dir"><Zap size={11} aria-hidden="true" />我可驱使</span>
              <div className="as-topo-nodes">
                {outboundSubs.length > 0 ? (
                  outboundSubs.map((a) => (
                    <span key={a.id} className={`as-topo-node ${a.isPublic ? 'is-public' : ''}`}>
                      <span className="tm-rel-dot" style={{ background: a.color }} />
                      {a.name}
                      {a.isPublic && <span className="as-public-tag">公共</span>}
                    </span>
                  ))
                ) : (
                  <span className="tm-rel-empty">无</span>
                )}
              </div>
            </div>

            <div className="as-topo-row">
              <span className="as-topo-dir"><MessageCircle size={11} aria-hidden="true" />我可咨询</span>
              <div className="as-topo-nodes">
                {outboundCons.length > 0 ? (
                  outboundCons.map((a) => (
                    <span key={a.id} className="as-topo-node is-con">
                      <span className="tm-rel-dot" style={{ background: a.color }} />
                      {a.name}
                    </span>
                  ))
                ) : (
                  <span className="tm-rel-empty">无</span>
                )}
              </div>
            </div>

            <div className="as-topo-row">
              <span className="as-topo-dir"><ArrowLeft size={11} aria-hidden="true" />谁驱使我</span>
              <div className="as-topo-nodes">
                {inboundLeaders.length > 0 || draft.isPublic ? (
                  <>
                    {inboundLeaders.map((a) => (
                      <span key={a.id} className="as-topo-node">
                        <span className="tm-rel-dot" style={{ background: a.color }} />
                        {a.name}
                      </span>
                    ))}
                    {draft.isPublic && (
                      <span className="as-topo-node is-public" title="公共队员：所有队长都可驱使它">
                        所有队长 <span className="as-public-tag">公共</span>
                      </span>
                    )}
                  </>
                ) : (
                  <span className="tm-rel-empty">暂无</span>
                )}
              </div>
            </div>

            <div className="as-topo-row">
              <span className="as-topo-dir"><ArrowLeft size={11} aria-hidden="true" />谁咨询我</span>
              <div className="as-topo-nodes">
                {inboundConsult.length > 0 ? (
                  inboundConsult.map((a) => (
                    <span key={a.id} className="as-topo-node is-con">
                      <span className="tm-rel-dot" style={{ background: a.color }} />
                      {a.name}
                    </span>
                  ))
                ) : (
                  <span className="tm-rel-empty">暂无</span>
                )}
              </div>
            </div>
            {(draft.attachedMcpServers?.length ?? 0) > 0 && (
              <div className="as-topo-row">
                <span className="as-topo-dir"><Plug size={11} aria-hidden="true" />挂载 MCP</span>
                <div className="as-topo-nodes">
                  {draft.attachedMcpServers!.map((name) => (
                    <span key={name} className="as-topo-node as-mono">
                      {name}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  )
}
