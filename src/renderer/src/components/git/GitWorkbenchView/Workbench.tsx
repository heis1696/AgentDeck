// 工作台外层：接收外部跳转目标，决定当前打开哪个仓库，并维护仓库列表与 Agent 名单。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { GitOpenTarget, GitRepoSummaryItem, GitUiBridge } from '../../../../../shared/git-ui'
import type { Task } from '../../../../../shared/types'
import { isManagedWorktreePath, sharedPathKey } from '../../../../../shared/path-key'
import { bridge, getGitUiBridge, gitUiUnsupported, subscribeAgentsUpdated, type AgentInfo } from '../../../api'
import { ui } from '../../../ui/interaction-center'
import { showError } from '../controls'
import { ErrorBanner } from '../GitBanners'
import { useGitFeedback } from '../useGitFeedback'
import { Repository } from './Repository'
import { addedReposKey, readAddedRepos, restoreRepo, selectedRepoKey } from './storage'

interface Props {
  active?: boolean
  onAddWorkspace?: (dir: string) => void
  recentWorkspaces: string[]
  tasks: Task[]
  onOpenTask: (id: string) => void
}

const targetSequence = () => ui.getState().gitTargetSeq
let lastConsumedTargetSeq = 0

export function GitWorkbenchView(props: Props) {
  const sequence = useSyncExternalStore(ui.subscribe, targetSequence, targetSequence)
  const api = getGitUiBridge()
  if (!api) {
    const result = gitUiUnsupported()
    return <div className="gw-empty" role="status">{!result.ok && result.error}</div>
  }
  const target = ui.getState().gitTarget
  const freshTarget = sequence > 0 && sequence !== lastConsumedTargetSeq && target ? target : null
  return <Workbench key={sequence} {...props} api={api} target={freshTarget} sequence={sequence} />
}

function Workbench({ active = true, recentWorkspaces, tasks, onOpenTask, onAddWorkspace, api: rawApi, target, sequence }: Props & { api: GitUiBridge; target: GitOpenTarget | null; sequence: number }) {
  const [added, setAdded] = useState(readAddedRepos)
  const [selected, setSelected] = useState<GitOpenTarget | null>(() => target ?? restoreRepo())
  const automatic = useRef(!target)
  const [invalid, setInvalid] = useState<string[]>([])
  const [repos, setRepos] = useState<GitRepoSummaryItem[]>([])
  const [reposLoading, setReposLoading] = useState(true)
  const candidates = useMemo(() => {
    const dirs = new Map<string, string>()
    for (const dir of [...added, ...recentWorkspaces, ...tasks.map(task => task.worktree?.repoDir || task.workdir)]) {
      if (!dir || isManagedWorktreePath(dir)) continue
      const key = sharedPathKey(dir)
      if (!dirs.has(key)) dirs.set(key, dir)
      if (dirs.size >= 200) break
    }
    return [...dirs.values()]
  }, [added, recentWorkspaces, tasks])
  // 先直接读取最可能的目录。若无效，只再探一个候选，其余交给后台列表筛选。
  const eligible = (dir: string) => !invalid.includes(sharedPathKey(dir))
  const candidate = !invalid.length && candidates.length ? candidates[0]
    : repos.find(repo => eligible(repo.repoDir))?.repoDir ?? (invalid.length < 2 ? candidates.find(eligible) : undefined)
  const location = selected ?? (candidate ? { dir: candidate } : null)
  const choose = (next: GitOpenTarget) => {
    automatic.current = false
    setSelected(next)
  }
  const onProbe = useCallback((dir: string, valid: boolean) => {
    if (valid) {
      automatic.current = false
      setSelected(previous => previous ?? { dir })
      try { window.localStorage.setItem(selectedRepoKey, dir) } catch {}
    } else if (automatic.current) {
      setInvalid(previous => [...previous, sharedPathKey(dir)])
      setSelected(null)
    }
  }, [])
  const { api, failure, dismiss } = useGitFeedback(rawApi, location?.dir)
  useLayoutEffect(() => {
    if (target) lastConsumedTargetSeq = sequence
  }, [target, sequence])
  useLayoutEffect(() => {
    if (added.length) {
      try { window.localStorage.setItem(addedReposKey, JSON.stringify(added)) } catch {}
    }
  }, [added])
  async function addRepo() {
    try {
      const picked = await bridge.pickDir()
      if (!picked) return
      onAddWorkspace?.(picked)
      setAdded(previous => [picked, ...previous.filter(dir => sharedPathKey(dir) !== sharedPathKey(picked))].slice(0, 200))
      choose({ dir: picked })
    } catch (reason) { showError(reason) }
  }
  const [listHint, setListHint] = useState('正在查找仓库…')
  const [reload, setReload] = useState(0)
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [agentId, setAgentId] = useState('')
  const listRequest = useRef<{ key: string; result: ReturnType<GitUiBridge['repos']>; applied?: boolean }>()
  const candidatesKey = JSON.stringify(candidates)

  // 后台预热挂载时也扫描一次列表；之后的候选变化仍等激活再重扫
  const listed = useRef(false)
  useEffect(() => {
    if (!active && listed.current) return
    const key = `${candidatesKey}::${reload}`
    if (listRequest.current?.key !== key) {
      listRequest.current = { key, result: Promise.resolve().then(() => api.repos(JSON.parse(candidatesKey))) }
      listed.current = true
    }
    const request = listRequest.current
    if (request.applied) return
    setReposLoading(true)
    let valid = true
    void request.result.then(result => {
      if (!valid) return
      setReposLoading(false)
      if (!result.ok) { listRequest.current = undefined; setListHint(result.error); return }
      request.applied = true
      const list = result.data.filter(repo => repo.isRepo)
      setRepos(list)
      setListHint('暂无 Git 仓库，请先点击「添加仓库」或在工作区选择项目')
    }).catch(error => { if (valid) { listRequest.current = undefined; setReposLoading(false); setListHint(String(error)) } })
    return () => { valid = false }
  }, [active, api, candidatesKey, reload])
  useEffect(() => {
    let valid = true
    void bridge.agents?.list().then(list => { if (valid) setAgents(list) }).catch(showError)
    const unsubscribe = subscribeAgentsUpdated(list => { valid = false; setAgents(list) })
    return () => { valid = false; unsubscribe() }
  }, [])

  const refreshRepos = () => {
    setInvalid([])
    setReload(value => value + 1)
  }
  if (!location) return <div className="gw">
    {failure && <ErrorBanner failure={failure} dismiss={dismiss} />}
    <div className="gw-empty" role="status">{listHint} <button className="btn" onClick={addRepo}>添加仓库</button> <button className="btn" onClick={refreshRepos}>刷新</button></div>
  </div>
  return <Repository key={location.dir} active={active} api={api} location={location} repos={repos} reposLoading={reposLoading} refreshRepos={refreshRepos} addRepo={addRepo}
    failure={failure} dismiss={dismiss}
    onProbe={onProbe} tasks={tasks} onRepo={(dir, mode) => choose({ dir, mode })} onOpenTask={onOpenTask}
    choice={{ agents, agentId: agents.some(agent => agent.id === agentId) ? agentId : '', onAgent: setAgentId }} />
}
