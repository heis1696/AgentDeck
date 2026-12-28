import type { RelayArtifact, RelayArtifactRef, RelayReviewApi, RelayReviewOverview, RelayReviewResult } from '../../shared/relay-review'
import type { SynchronousAction } from '../persistence'
import type { IpcContext } from '../ipc/context'
import type { RelayArchive } from '../relay-archive'
import { RelayDiscussion } from '../relay-discussion'
import { reviewArtifactDetail, reviewArtifacts, reviewStages } from '../relay-artifacts'
import { transferSource } from '../transfer-state'
import { parseRelayCommand } from '../ipc-validation'
import { imageEvidence, imageRoot, reviewPolicy, saveNote, stageNotes } from './files'

type Host = Pick<IpcContext, 'store' | 'agents' | 'presets'> & { runner: Pick<IpcContext['runner'], 'relayCommand'> }

async function run<T>(read: () => T | Promise<T>): Promise<RelayReviewResult<T>> {
  try { return { ok: true, value: await read() } }
  catch (error) { return { ok: false, error: error instanceof ReviewError ? error.message : '读取或保存本地审阅资料失败，原记录已保留' } }
}
class ReviewError extends Error {}

function stage(archive: RelayArchive, id: string) {
  if (!archive.snapshot.stages.some(s => s.stageTaskId === id)) throw new ReviewError('阶段不属于当前任务')
  return reviewArtifacts(archive, id)
}

function source(archive: RelayArchive, item: RelayArtifact) {
  const owner = archive.chain.find(t => t.id === item.sourceTaskId) ?? archive.children.find(t => t.id === item.sourceTaskId)
  if (!owner) throw new ReviewError('找不到原始任务')
  return owner
}

/** No calls to the publishing archive accessor. All inspection uses the
 * transactional view and leaves task timestamps, events and relay.json alone. */
export function createRelayReview(ctx: Host, dir: string, transport?: typeof fetch) {
  function inspect<T>(id: string, read: SynchronousAction<T, RelayArchive>, currentOnly = false): T {
    return ctx.store.transaction(tx => {
      const archive = tx.relayArchive?.(id)
      if (!archive || archive.chain.at(-1)?.id !== id) throw new ReviewError('当前任务没有可读取的施工档案')
      if (currentOnly) {
        const current = archive.chain.at(-1)!
        if (current.deliveryTransferToTaskId || transferSource(tx.list(), current, archive.snapshot.issueId)?.id !== id) {
          throw new ReviewError('负责人已变化，请从最新任务选择要讨论的阶段')
        }
      }
      return { value: read(archive) }
    }).value
  }
  const discussion = new RelayDiscussion({
    resolve: id => inspect(id, archive => ({
      archive, agents: ctx.agents, presets: ctx.presets, ...reviewPolicy(dir, archive.chain.at(-1)!)
    }), true),
    promote: async (id, scope, content) => {
      const { taskId, runId, requestSpanId, requirementVersion, ...review } = scope
      const target = { taskId, runId, requestSpanId }
      const result = await ctx.runner.relayCommand(parseRelayCommand({
        ...target, id: 'discussion-' + id, action: 'guide', targets: [target], content, requirementVersion, review
      }))
      return result.ok && !result.warning ? { ...result, warning: '已提交给当前队长，送达情况见施工控制' } : result
    }
  }, { fetch: transport })
  function overview(taskId: string): RelayReviewOverview {
    const models = discussion.models(taskId)
    return inspect(taskId, archive => {
      const policy = reviewPolicy(dir, archive.chain.at(-1)!)
      return { taskId, stages: reviewStages(archive), currentStageTaskId: archive.progress.stageTaskId, models, ...policy,
        ...(policy.policyRevision === 'disabled' ? { unavailable: '未绑定工作区，旁路外发不可用' } : {}) }
    })
  }
  const readEvent = (id: string, after: number, limit: number) => ctx.store.readEvents(id, after, limit)
  // Resolve Git ownership outside the storage lock and check the artifact again
  // after every asynchronous boundary before binding a note to this version.
  async function locate<T>(ref: RelayArtifactRef, preview: boolean,
    visit: (archive: RelayArchive, item: RelayArtifact, image?: ReturnType<typeof imageEvidence>) => T) {
    const find = (archive: RelayArchive) => {
      const item = stage(archive, ref.stageTaskId).items.find(row => row.artifactId === ref.artifactId)
      if (!item) throw new ReviewError('成果已移除，请刷新后重新定位')
      return item
    }
    const first = inspect(ref.taskId, archive => ({ archive, item: find(archive) }))
    const owner = source(first.archive, first.item)
    const root = first.item.imagePath ? await imageRoot(owner, first.archive.chain.at(-1)!) : undefined
    return inspect(ref.taskId, archive => {
      const item = find(archive)
      const current = source(archive, item)
      const same = current.workdir === owner.workdir && JSON.stringify(current.worktree) === JSON.stringify(owner.worktree)
      const image = item.imagePath ? imageEvidence(same ? root : undefined, item, preview) : undefined
      if ((image?.version ?? item.version) !== ref.version) throw new ReviewError('成果已更新，请刷新后重新定位')
      return { result: visit(archive, item, image) }
    }).result
  }

  const api: RelayReviewApi = {
    overview: id => run(() => overview(id)),
    policy: change => run(() => {
      inspect(change.taskId, archive => {
        const task = archive.chain.at(-1)!
        if (change.policyRevision !== reviewPolicy(dir, task).policyRevision) throw new ReviewError('外发设置已变化，请重新打开')
        reviewPolicy(dir, task, change)
      }, change.outbound)
      discussion.dispose()
      return overview(change.taskId)
    }),
    preview: discussion.preview, ask: discussion.ask, close: discussion.close, promote: discussion.promote,
    artifacts: ({ taskId, stageTaskId }) => run(async () => {
      const archive = inspect(taskId, a => a)
      const projection = stage(archive, stageTaskId)
      const gaps = projection.gaps
      let count = 0
      const items = projection.items.filter(item => !item.imagePath || ++count <= 24)
      if (count > 24) gaps.push('截图较多，仅展示前 24 张')
      const roots = new Map<string, string | undefined>()
      for (const item of items) {
        if (!item.imagePath) continue
        const owner = source(archive, item)
        if (!roots.has(owner.id)) roots.set(owner.id, await imageRoot(owner, archive.chain.at(-1)!))
        const evidence = imageEvidence(roots.get(owner.id), item, false)
        item.version = evidence.version
      }
      return { items, gaps, notes: stageNotes(dir, archive.progress.rootTaskId, stageTaskId, items) }
    }),
    detail: ref => run(() => locate(ref, true, (archive, item, image) => {
      const detail = reviewArtifactDetail(archive, { ...ref, version: item.version }, readEvent)
      if (!image || detail.gap) return detail
      return 'gap' in image ? { ...detail, gap: image.gap } : { ...detail, imageDataUrl: image.imageDataUrl }
    })),
    annotate: ({ id, text, ...ref }) => run(() => locate(ref, false, (archive, item, image) => {
      if (image && 'gap' in image) throw new ReviewError('无法核对截图版本，请重新定位')
      if (item.seq && !reviewArtifactDetail(archive, { ...ref, version: item.version }, readEvent).text) {
        throw new ReviewError('原始记录缺失或已变化，请重新定位')
      }
      return saveNote(dir, archive.progress.rootTaskId, ref, id, text, item.title)
    }))
  }
  return { api, dispose: () => discussion.dispose() }
}
