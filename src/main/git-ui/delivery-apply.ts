// 把选中的交付文件写入主工作区：先核对版本并备份，再逐个原子替换。
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { GitApplyDeliveryData, GitApplyDeliveryInput, GitUiResult } from '../../shared/git-ui'
import { detectConflict, type RepoContext } from './guard'
import { deliverySourceForApply, type IntegrationDeps } from './integration'
import { MANUAL_DELIVERY_REASON } from '../delivery-handoff'
import { safePath } from './safe-path'
import { DIFF, OID, message, git, oid, temporary, deliverySnapshot, evidence, type Plan, readWorkspace, sameBytes, planFiles } from './delivery'

/** 构造仅含本批路径的两棵树，生成「写入后 → 写入前」补丁。原始字节不经 clean 过滤。 */
export async function backupPatch(root: string, plans: Plan[], options?: { allowEmpty?: boolean; isolateIndex?: boolean }) {
  return temporary(async tmp => {
    const config = options?.isolateIndex ? ['-c', 'core.splitIndex=false'] : []
    const tree = async (side: 'original' | 'next') => {
      const temporaryIndex = path.join(tmp, side)
      const entries: string[] = []
      for (const plan of plans) {
        const { bytes, mode } = plan[side]
        if (!bytes) continue
        const sha = oid((await git(root, ['hash-object', '-w', '--no-filters', '--stdin'], { input: bytes })).stdout.trim())
        entries.push(`${mode && (mode & 0o111) ? '100755' : '100644'} ${sha}\t${plan.file.path}\0`)
      }
      if (entries.length) {
        await git(root, [...config, '-c', `core.hooksPath=${tmp}`, 'update-index', '-z', '--index-info'], { temporaryIndex, input: entries.join('') })
      }
      return oid((await git(root, [...config, 'write-tree'], { temporaryIndex })).stdout.trim())
    }
    const [from, to] = await Promise.all([tree('next'), tree('original')])
    const patch = await git(root, ['diff', ...DIFF, '--binary', '--full-index', '--src-prefix=a/', '--dst-prefix=b/', from, to, '--'], { captureBuffer: true })
    if (!patch.stdoutBuffer?.length && !options?.allowEmpty) throw new Error('无法生成恢复补丁')
    return patch.stdoutBuffer ?? Buffer.alloc(0)
  })
}

async function writePlan(root: string, plan: Plan) {
  const { file, original, next } = plan
  const dest = await safePath(root, file.path, true)
  const tmp = path.join(path.dirname(dest), `.agentdeck-${randomUUID()}.tmp`)
  let created = false
  try {
    if (next.bytes) {
      await mkdir(path.dirname(dest), { recursive: true })
      await safePath(root, file.path, true)
      await writeFile(tmp, next.bytes, { flag: 'wx', mode: 0o600 })
      created = true
      if (process.platform !== 'win32' && next.mode !== undefined) await chmod(tmp, next.mode)
    }
    const now = await readWorkspace(root, file.path)
    if (!sameBytes(now.bytes, original.bytes) || now.mode !== original.mode) throw new Error('备份后工作区文件已变化')
    if (next.bytes) await rename(tmp, dest)
    else await unlink(dest)
  } finally {
    if (created) await unlink(tmp).catch(() => {})
  }
}

export async function applyDelivery(deps: IntegrationDeps, ctx: RepoContext, input: GitApplyDeliveryInput): Promise<GitUiResult<GitApplyDeliveryData>> {
  const ts = Date.now(), outputId = randomUUID(), root = ctx.repoDir
  const data: GitApplyDeliveryData = { applied: [], skipped: [], conflictFiles: [], message: '' }
  const run = async (): Promise<GitUiResult<GitApplyDeliveryData>> => {
    if (!input?.taskId || !['merge', 'theirs'].includes(input.mode) || !Array.isArray(input.files) || !input.files.length
      || !OID.test(input.expectedBaseSha) || !OID.test(input.expectedSnapshotSha)) {
      return { ok: false, code: 'bad-request', error: '交付参数不完整' }
    }
    const isJoint = (id: string) => {
      const task = deps.store.get(id)
      return !!(task?.teamCollab || task?.teamCollabRef)
    }
    const jointError = { ok: false, code: 'locked-by-task', error: '联合攻坚禁止单独应用文件，请在主任务验证后统一交付' } as const
    if (isJoint(input.taskId)) return jointError
    const conflict = async () => ctx.conflictKind || await detectConflict(ctx.gitDir) || (await git(root, ['ls-files', '-u', '-z'])).stdout
    if (await conflict()) {
      return { ok: false, code: 'conflict', error: '请先处理主工作区正在进行的合并或冲突' }
    }
    const source = await deliverySourceForApply(deps, root, input)
    if (!source.ok) return source
    const { inspection, locked, relatedTaskIds, deliveryTaskIds, archiveCurrent, revalidateArchive } = source.data
    if (relatedTaskIds.some(isJoint)) return jointError
    const snapshot = inspection.archivedSnapshotSha ?? await deliverySnapshot(inspection.sourceSha, inspection.worktreePath)
    if (deliveryTaskIds.some(id => {
      const h = deps.store.get(id)?.deliveryHandoff
      return !h?.sourceHead || h.sourceHead !== inspection.sourceSha || h.sourceHead !== snapshot
    })) return { ok: false, code: 'stale-ref', error: '转接交付的源提交或工作树已变化，请重新核对' }
    if (inspection.baseSha !== input.expectedBaseSha || snapshot !== input.expectedSnapshotSha) {
      return { ok: false, code: 'stale-ref', error: '交付基线或内容已变化，请刷新后重试' }
    }
    const rows = await evidence(inspection, snapshot, true)
    const names = new Set(input.files)
    const selected = rows.filter(r => names.has(r.file.path))
    if (selected.length !== names.size) return { ok: false, code: 'bad-request', error: '所选文件不属于这份交付' }
    const plans = await planFiles(root, selected, input.mode)
    const writes = plans.filter(p => !p.skip && p.file.merge !== 'applied')
    if (writes.length) {
      const patch = await backupPatch(root, writes)
      if (patch.length <= 2 * 1024 * 1024) data.backupPath = await deps.output.backup(root, 'apply-delivery', patch)
      else {
        // 超过命令日志备份上限（常见于图片、模型等素材）时改存到 Git 目录，不让整批合入失败
        const dir = path.join(ctx.gitDir, 'agentdeck-trash', randomUUID())
        await mkdir(dir, { recursive: true, mode: 0o700 })
        data.backupPath = path.join(dir, 'apply-delivery.patch')
        await writeFile(data.backupPath, patch, { flag: 'wx', mode: 0o600 })
      }
      if (!data.backupPath) throw new Error('备份失败，未写入任何文件')
      if (await conflict()) return { ok: false, code: 'conflict', error: '主工作区已进入合并或冲突状态' }
      if ((await git(root, ['rev-parse', 'HEAD'])).stdout.trim() !== inspection.targetSha) {
        return { ok: false, code: 'stale-ref', error: '目标提交已变化，请刷新后重试' }
      }
    }
    if (revalidateArchive && !await revalidateArchive().catch(() => false)) {
      return { ok: false, code: 'stale-ref', error: '交付恢复凭据或分支已变化，请刷新后重试' }
    }
    if (locked()) return { ok: false, code: 'locked-by-task', error: '来源任务正在运行或执行 Git 操作' }
    let operation: ReturnType<NonNullable<IntegrationDeps['store']['claimGitOperation']>> | undefined
    if (writes.length && deliveryTaskIds.length) {
      if (!deps.store.claimGitOperation || !deps.store.releaseGitOperation || !deps.store.transaction) {
        return { ok: false, code: 'locked-by-task', error: '无法保护转接交付的应用过程' }
      }
      const tasks = relatedTaskIds.map(id => deps.store.get(id)).filter((task): task is NonNullable<typeof task> => !!task)
      operation = deps.store.claimGitOperation(tasks.map(task => ({ id: task.id, expected: {
        status: task.status, runId: task.runId, executionOwner: task.executionOwner,
        deliveryTransferToTaskId: task.deliveryTransferToTaskId,
        ...(task.deliveryHandoff ? { delegateOwnerRunId: task.deliveryHandoff.ownerRunId, deliveryVersion: task.deliveryHandoff.childVersion } : {})
      } })))
      if (!operation) return { ok: false, code: 'locked-by-task', error: '交付归属已变化或正在进行其他操作' }
      try {
        const token = operation.token
        deps.store.transaction(tx => {
          for (const id of deliveryTaskIds) {
            const child = tx.get(id)
            const h = child?.deliveryHandoff
            const manual = h?.state === 'quarantined' && h.reason === MANUAL_DELIVERY_REASON
            if (!child || !h || (!manual && h.state !== 'approved') || h.sourceHead !== snapshot
              || !tx.update(id, { deliveryHandoff: { ...h, state: 'quarantined', reason: MANUAL_DELIVERY_REASON } },
                { gitOperationToken: token, runId: h.childRunId, deliveryVersion: h.childVersion, delegateOwnerRunId: h.ownerRunId })) {
              throw new Error('交付版本或处置权已变化')
            }
          }
        })
      } catch (error) {
        deps.store.releaseGitOperation(operation)
        return { ok: false, code: 'stale-ref', error: error instanceof Error ? error.message : String(error) }
      }
    }
    try {
      for (const plan of plans) {
        const name = plan.file.path
        try {
          if (plan.skip || locked(operation?.token) || (archiveCurrent && !archiveCurrent())) {
            data.skipped.push({ path: name, reason: plan.skip || '来源任务状态或归档版本已变化' })
            continue
          }
          if (plan.file.merge !== 'applied') await writePlan(root, plan)
          if (plan.file.merge === 'conflict') data.conflictFiles.push(name)
          else data.applied.push(name)
        } catch (error) {
          data.skipped.push({ path: name, reason: message(error) })
        }
      }
      data.message = `已合入 ${data.applied.length} 个文件，冲突 ${data.conflictFiles.length} 个，跳过 ${data.skipped.length} 个`
      return { ok: true, data }
    } finally {
      if (operation) deps.store.releaseGitOperation?.(operation)
    }
  }
  const result = await run().catch((error): GitUiResult<GitApplyDeliveryData> => ({ ok: false, code: 'git-failed', error: message(error) }))
  deps.output.record({
    id: outputId, repoDir: root, ts, durationMs: Date.now() - ts, cmd: `AgentDeck apply-delivery ${JSON.stringify(input?.taskId)}`,
    ok: result.ok, code: result.ok ? 0 : 1, stdout: result.ok ? data.message : '', stderr: result.ok ? '' : result.error, backupPath: data.backupPath
  })
  return { ...result, outputId }
}
