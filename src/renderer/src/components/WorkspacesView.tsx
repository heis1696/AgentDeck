import { useCallback, useMemo, useState } from 'react'
import { ExternalLink, Globe, FolderKanban, FolderOpen, Plus, X } from 'lucide-react'
import { bridge } from '../api'
import { extendRecentWorkspaces, sharedPathKey } from '../../../shared/path-key'
import { PageHeader } from '../ui/PageHeader'
import { WorkspaceGitCard } from './WorkspaceGitCard'
import { WorkspaceContextPanel, type WorkspaceContextTab } from './WorkspaceContextPanel'

function folderName(dir: string): string {
  return dir.split(/[\\/]/).filter(Boolean).pop() ?? dir
}

/**
 * 左侧主导航「工作区」中心页：
 * 将原左上角工作区选择与全局/项目开发规则（Rules）、避坑记忆（Memory）、Git 状态收拢于统一两栏视图。
 */
export function WorkspacesView({
  dir,
  recent,
  tab,
  onTab,
  onChoose,
  onPick,
  onRemoveRecent,
  onChanged
}: {
  dir: string
  recent: string[]
  tab: WorkspaceContextTab
  onTab: (tab: WorkspaceContextTab) => void
  onChoose: (dir: string) => void
  onPick: () => void
  onRemoveRecent: (dir: string) => void
  onChanged?: () => void
}) {
  const activeDir = dir.trim()
  const [globalCount, setGlobalCount] = useState<number | null>(null)
  const updateGlobalCount = useCallback((count: number) => setGlobalCount(count), [])
  const [globalSyncKey, setGlobalSyncKey] = useState(0)
  const items = useMemo(
    () => extendRecentWorkspaces(recent, activeDir ? [activeDir] : [], 16),
    [recent, activeDir]
  )
  const isCurrent = (candidate: string) => Boolean(activeDir) && sharedPathKey(candidate) === sharedPathKey(activeDir)

  return (
    <div className="page-surface workspaces-page">
      <PageHeader
        title="工作区"
        icon={<FolderKanban size={16} />}
        metadata={<span className="page-desc">管理项目目录、用户硬约束规则（防发散）与跨任务避坑记忆</span>}
        actions={
          <button type="button" className="btn primary" onClick={onPick}>
            <Plus size={14} aria-hidden="true" /> 添加工作区
          </button>
        }
      />
      <div className="page-content ws-page-stack">
        <div className="ws-hub">
          <aside className="ws-hub-rail" aria-label="工作区目录列表">
            <div className="ws-hub-rail-head">
              <strong>工作区目录</strong>
              <span>{items.length} 个</span>
            </div>
            {items.length === 0 ? (
              <div className="ws-hub-empty">
                <p>还没有工作区目录，新建任务将默认未绑定目录。</p>
                <button type="button" className="btn" onClick={onPick}>
                  <FolderOpen size={13} aria-hidden="true" /> 选择本地目录
                </button>
              </div>
            ) : (
              <ul className="ws-hub-list">
                {items.map((item) => {
                  const active = isCurrent(item)
                  return (
                    <li key={item} className={active ? 'ws-hub-item is-active' : 'ws-hub-item'}>
                      <button
                        type="button"
                        className="ws-hub-item-btn"
                        aria-current={active ? 'true' : undefined}
                        title={item}
                        onClick={() => onChoose(item)}
                      >
                        <FolderOpen size={14} aria-hidden="true" />
                        <span className="ws-hub-item-text">
                          <b>{folderName(item)}</b>
                          <small>{item}</small>
                        </span>
                        {active && <span className="ws-hub-default-tag">默认</span>}
                      </button>
                      <button
                        type="button"
                        className="icon-btn ws-hub-remove"
                        title="从工作区列表中移除"
                        aria-label={`移除工作区 ${folderName(item)}`}
                        onClick={() => onRemoveRecent(item)}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </aside>

          <div className="ws-hub-main">
            {activeDir ? (
              <>
                <div className="ws-hub-repo">
                  <div className="ws-hub-repo-head">
                    <div className="ws-hub-repo-title">
                      <FolderOpen size={15} aria-hidden="true" />
                      <div>
                        <strong title={activeDir}>{folderName(activeDir)}</strong>
                        <span title={activeDir}>{activeDir}</span>
                      </div>
                    </div>
                    <div className="ws-hub-repo-actions">
                      <button
                        type="button"
                        className="btn"
                        onClick={() => onChoose('')}
                        title="取消默认工作区，新建任务默认不分配工作区"
                      >
                        取消默认
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void bridge.openPath(activeDir)}
                        title="在文件管理器中打开该工作区"
                      >
                        <ExternalLink size={13} aria-hidden="true" /> 打开目录
                      </button>
                    </div>
                  </div>
                  <WorkspaceGitCard dir={activeDir} />
                </div>
                <WorkspaceContextPanel
                  key={activeDir}
                  dir={activeDir}
                  tab={tab}
                  onTabChange={onTab}
                  onChanged={onChanged}
                  mode="page"
                  scopeMode="workspace"
                  refreshKey={globalSyncKey}
                  onManageGlobal={() => document.getElementById('ws-global-rules-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                />
              </>
            ) : (
              <div className="ws-hub-repo ws-hub-empty">
                <p>
                  {items.length > 0
                    ? '当前默认不分配工作区（新建任务不会绑定本地目录）；点击左侧目录可设为默认工作区并管理其规则与记忆。'
                    : '添加工作区后，即可管理项目专属规则、避坑记忆与 Git 状态。'}
                </p>
                <button type="button" className="btn" onClick={onPick}>
                  <Plus size={13} aria-hidden="true" /> 添加工作区
                </button>
              </div>
            )}
          </div>
        </div>
        <section id="ws-global-rules-section" className="ws-global-section" aria-label="全局默认规则">
          <div className="ws-global-section-head">
            <div className="ws-global-section-title">
              <Globe size={16} aria-hidden="true" />
              <strong>全局默认规则</strong>
              {globalCount !== null && <span className="ws-hub-default-tag">{globalCount} 条生效</span>}
            </div>
            <p>对所有工作区默认生效，无需进入单个项目配置；若某项目不需要某条规则，可在上方对应项目中单独屏蔽。</p>
          </div>
          <WorkspaceContextPanel
            dir=""
            tab="rules"
            onTabChange={onTab}
            onChanged={() => { setGlobalSyncKey((key) => key + 1); onChanged?.() }}
            mode="page"
            scopeMode="global"
            onGlobalCountChange={updateGlobalCount}
          />
        </section>
      </div>
    </div>
  )
}
