import { useMemo } from 'react'
import { ExternalLink, FolderKanban, FolderOpen, Plus, X } from 'lucide-react'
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
      <div className="page-content ws-hub">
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
          {activeDir && (
            <div className="ws-hub-repo">
              <div className="ws-hub-repo-head">
                <div className="ws-hub-repo-title">
                  <FolderOpen size={15} aria-hidden="true" />
                  <div>
                    <strong title={activeDir}>{folderName(activeDir)}</strong>
                    <span title={activeDir}>{activeDir}</span>
                  </div>
                </div>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void bridge.openPath(activeDir)}
                  title="在文件管理器中打开该工作区"
                >
                  <ExternalLink size={13} aria-hidden="true" /> 打开目录
                </button>
              </div>
              <WorkspaceGitCard dir={activeDir} />
            </div>
          )}

          <WorkspaceContextPanel
            dir={activeDir}
            tab={tab}
            onTabChange={onTab}
            onChanged={onChanged}
            mode="page"
          />
        </div>
      </div>
    </div>
  )
}
