// 工作区下半区：逐行追溯、贮藏差异预览或文件差异。
import { X } from 'lucide-react'
import type { GitUiBridge, GitUiDiffData, GitUiDiffRequest, GitWorkbenchStatus } from '../../../../../shared/git-ui'
import type { GitActions } from '../controls'
import { GitBlameView } from '../GitBlameView'
import { GitDiffViewer } from '../GitDiffViewer'
import { GitPreview } from '../GitPreview'
import type { useViewState } from './useViewState'
import type { createViewNavigation } from './viewNavigation'

type ViewState = ReturnType<typeof useViewState>
type Navigation = ReturnType<typeof createViewNavigation>

export function LowerPane({ overview, blameTarget, api, dir, setBlameTarget, jumpToCommit, fileHistory, stashDiff, invalidateStash, actions, request, status, openBlame }:
  Pick<ViewState, 'blameTarget' | 'setBlameTarget'>
  & Pick<Navigation, 'jumpToCommit' | 'fileHistory' | 'openBlame'>
  & {
    overview: boolean
    api: GitUiBridge
    dir: string
    stashDiff?: GitUiDiffData
    invalidateStash: () => number
    actions: GitActions
    request?: GitUiDiffRequest
    status: GitWorkbenchStatus
  }) {
  return overview ? null : blameTarget ? <GitBlameView
    api={api}
    dir={dir}
    file={blameTarget.file}
    refSha={blameTarget.refSha}
    refLabel={blameTarget.refLabel}
    onClose={() => setBlameTarget(null)}
    onJumpCommit={jumpToCommit}
    onFileHistory={fileHistory}
  /> : stashDiff ? <div className="gw-stash-preview-wrap">
    <div className="gw-stash-preview-bar" role="status">
      <span>正在预览贮藏差异</span>
      <div className="gw-spacer" />
      <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" onClick={() => invalidateStash()}><X size={13} />退出贮藏预览</button>
    </div>
    <GitDiffViewer data={stashDiff} />
  </div> : <GitPreview actions={actions} request={request} revision={status} onOpenBlame={openBlame} />
}
