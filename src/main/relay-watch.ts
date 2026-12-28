import { briefSimilarity, stripPhaseCore, BRIEF_SIMILARITY_THRESHOLD, createBriefClusters } from './relay-similarity'
import { createHash } from 'node:crypto'
import type { RelayArchive } from './relay-archive'
import type { RelayFact } from './relay-event-index'
import type { RelayGuard, RelayResources } from '../shared/relay-live'
import type { Task } from '../shared/types'

const UNKNOWN_MODEL = '未知'
const CONSECUTIVE_IDLE_CORRECT_THRESHOLD = 2
const CONSECUTIVE_IDLE_PAUSE_THRESHOLD = 3

const READONLY_TOOLS = new Set([
  'read', 'readfile', 'viewfile', 'viewfileoutline', 'viewcodeitem', 'grep', 'grepsearch',
  'glob', 'findbyname', 'ls', 'listdir', 'listdirectory', 'listresources', 'readresource',
  'search', 'websearch', 'searchweb', 'webfetch', 'fetch', 'todowrite', 'todoread', 'sleep', 'schedule', 'getfile', 'stat', 'find'
])
const SHELL_TOOLS = new Set([
  'bash', 'sh', 'shell', 'runcommand', 'commandexecution', 'executecommand', 'exec',
  'terminal', 'powershell', 'pwsh', 'cmd', 'runshellcommand', 'execcommand'
])
const READONLY_SHELL_RE = /^\s*(?:git\s+(?:status|diff|log|show|branch|rev-parse|ls-files)|ls|dir|pwd|cat|type|head|tail|rg|grep|find|wc|stat|echo|which|where|env|printenv|Get-Content|Get-ChildItem|Select-String|Test-Path)\b/i
const SYSTEM_TEXT_PREFIX_RE = /^(?:【(?:系统|子任务指令|只读协作约定|领队追问|领队调度|任务背景|持续施工|阶段接力|目标模式|接续进度|转接交接包|原始总任务坐标)|###\s+队员\s+\S+\s+的结果)/
const PURE_STOP_CONTROL_RE = /^(?:停止|暂停|终止|取消|搁置|先别做|只讨论|不要动手|不要再持续施工|停止施工|暂停施工|先停一下)[。！! ]*$/
const USER_REWORK_RE = /(?:返工|重做|重跑|重测|复查|复核|重新(?:做|写|跑|测|查|审|来|实现|实施|评估|核验|确认)|回到第?\s*\d*\s*阶段|打回|退回|按新要求|请修改|继续修改|继续做|同意返工|批准返工|确认返工|允许(?:返工|回退)|请(?:改用|改为|改成|调整为)|撤销.*(?:重测|复核|重做)|rework|redo|recheck|reverify|retry|revise)/i
const PHASE_PREFIX_RE = /^(?:[▶•\-*]+\s*)+(?:第\s*(\d+(?:\.\d+)*)\s*阶段|(?:阶段|phase|stage)\s*(\d+(?:\.\d+)*))(?![\d.a-z])|^(?:第\s*(\d+(?:\.\d+)*)\s*阶段|(?:阶段|phase|stage)\s*(\d+(?:\.\d+)*))(?![\d.a-z])/i

const nonEmptyStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined)
const normalizeToolKey = (s: string): string => s.toLowerCase().replace(/[\s_.\-:/]+/g, '')
const normalizeSpace = (s: string): string => s.normalize('NFKC').trim().replace(/\s+/g, ' ')

function phaseKeyOf(brief: string): string | undefined {
  const trimmed = brief.normalize('NFKC').trim()
  if (!trimmed) return undefined
  const match = trimmed.match(PHASE_PREFIX_RE)
  const raw = match?.slice(1).find(Boolean)
  if (!raw) return undefined
  return raw.split('.').map(Number).join('.')
}

function isReadOnlyToolFact(f: RelayFact): boolean {
  const name = f.toolName ?? ''
  const key = normalizeToolKey(name)
  if (key && (READONLY_TOOLS.has(key) || (key.startsWith('mcp') && /(?:read|list|search|get|context)/.test(key)))) {
    return true
  }
  if (!key || SHELL_TOOLS.has(key) || /(?:runcommand|bash|shell)$/.test(key)) {
    const body = f.text.replace(/^\S+[:：]\s*/, '').replace(/\s+\[(?:started|passed|failed|unknown)\][\s\S]*$/, '').trim()
    let cmd = body
    if (body.startsWith('{')) {
      try {
        const parsed = JSON.parse(body) as Record<string, unknown>
        for (const k of ['command', 'CommandLine', 'cmd', 'script', 'input']) {
          if (typeof parsed[k] === 'string' && parsed[k].trim()) { cmd = parsed[k].trim(); break }
        }
      } catch {
        // Fallback to raw snippet below.
      }
    }
    if (!cmd) return false
    const segments = cmd.split(/\s*(?:&&|\|\||;|\|)\s*/).map((seg) => seg.trim()).filter(Boolean)
    if (segments.length > 0 && segments.every((seg) => READONLY_SHELL_RE.test(seg))) return true
  }
  return false
}

function normalizeVerifyKey(f: RelayFact): string {
  const body = f.text.replace(/\s+\[(?:started|passed|failed|unknown)\][\s\S]*$/, '').trim()
  return `${normalizeToolKey(f.toolName ?? '')}:${body.toLowerCase()}`
}

function normalizeToolEvidenceKey(f: RelayFact): string {
  const body = f.text.replace(/\s+\[(?:started|passed|failed|unknown)\][\s\S]*$/, '').trim()
  return `${normalizeToolKey(f.toolName ?? '')}:${body.toLowerCase()}`
}

function modelOfTask(task: Task): string {
  return nonEmptyStr(task.contextUsage?.model) ?? nonEmptyStr(task.council?.model) ?? UNKNOWN_MODEL
}

function taskDurationMs(task: Task): number | undefined {
  const usageDur = task.usage?.durationMs
  if (typeof usageDur === 'number' && Number.isFinite(usageDur) && usageDur > 0) return Math.round(usageDur)
  if (typeof task.startedAt === 'number' && Number.isFinite(task.startedAt) && task.startedAt >= 0
    && typeof task.endedAt === 'number' && Number.isFinite(task.endedAt) && task.endedAt >= task.startedAt) {
    return Math.round(task.endedAt - task.startedAt)
  }
  return undefined
}

function taskTokens(task: Task): number | undefined {
  const usage = task.usage
  if (!usage) return undefined
  if (usage.tokensReported === false) return undefined
  const inp = typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens) && usage.inputTokens >= 0 ? usage.inputTokens : 0
  const out = typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0 ? usage.outputTokens : 0
  const total = typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0 ? usage.totalTokens : 0
  const cacheRead = typeof usage.cacheReadTokens === 'number' && Number.isFinite(usage.cacheReadTokens) && usage.cacheReadTokens >= 0 ? usage.cacheReadTokens : 0
  const cacheWrite = typeof usage.cacheWriteTokens === 'number' && Number.isFinite(usage.cacheWriteTokens) && usage.cacheWriteTokens >= 0 ? usage.cacheWriteTokens : 0
  const reported = usage.tokensReported === true || total > 0 || inp > 0 || out > 0 || cacheRead > 0 || cacheWrite > 0
  if (!reported) return undefined
  return Math.round(total > 0 ? total : inp + out)
}

function hasUsableChildFinding(child: Task, index: RelayArchive['snapshot']['indexes'][number] | undefined): boolean {
  if (nonEmptyStr(child.result)) return true
  if (index?.recent.some((turn) => nonEmptyStr(turn.assistant))) return true
  if (index?.facts.some((fact) => fact.source !== 'system' && fact.outcome !== 'failed' && nonEmptyStr(fact.text))) return true
  return false
}

function childFindingSignature(child: Task, index: RelayArchive['snapshot']['indexes'][number] | undefined): string {
  const text = nonEmptyStr(child.result)
    ?? index?.recent.slice().reverse().map((r) => nonEmptyStr(r.assistant)).find(Boolean)
    ?? index?.facts.filter((f) => f.source !== 'system' && nonEmptyStr(f.text)).map((f) => f.text).join('|')
    ?? ''
  return text.normalize('NFKC').trim().replace(/\s+/g, ' ').slice(0, 240).toLowerCase()
}

function isSubstantiveUserText(text: string): boolean {
  const clean = text.trim()
  if (!clean || SYSTEM_TEXT_PREFIX_RE.test(clean) || PURE_STOP_CONTROL_RE.test(clean)) return false
  return true
}

const HOST_RELAY_NOTICE_RE = /(?:阶段接力|未构成有效接力|核对后仍没有接力|防空转|接力已阻止|接力已达上限|接力未生效)/

function isHostStatusNoiseFact(f: RelayFact): boolean {
  if (f.source === 'system') return true
  if (f.source === 'host' && f.kind === 'decision') return true
  if (f.source === 'host' && f.kind === 'failure' && HOST_RELAY_NOTICE_RE.test(f.text)) return true
  return false
}

interface StageEvaluation {
  stage: number
  tasks: Task[]
  children: Task[]
  entryTask: Task
  headTask: Task
  phaseKey?: string
  clusterKey: string
  strippedCore: string
  concluded: boolean
  hasProgress: boolean
  hasSubstantialProgress: boolean
  hasOtherToolEvidence: boolean
  hasNewFindingOrRejection: boolean
  hasUserRework: boolean
  hasUnblocking: boolean
  hasRepeatFailure: boolean
  evidenceLabels: string[]
  evidenceSignature: string
  attemptTurnSignature: string
}

function buildStageEvaluations(archive: RelayArchive, proposedBrief?: string, resourcesOnly = false): StageEvaluation[] {
  const indexByTaskId = new Map(archive.snapshot.indexes.map((idx) => [idx.taskId, idx]))
  const revisionsByTaskId = new Map<string, typeof archive.revisions>()
  for (const rev of archive.revisions) {
    const bucket = revisionsByTaskId.get(rev.taskId)
    if (bucket) bucket.push(rev)
    else revisionsByTaskId.set(rev.taskId, [rev])
  }
  const childrenByParentId = new Map<string, Task[]>()
  for (const child of archive.children) {
    if (!child.parentTaskId) continue
    const bucket = childrenByParentId.get(child.parentTaskId)
    if (bucket) bucket.push(child)
    else childrenByParentId.set(child.parentTaskId, [child])
  }

  // Group chain tasks by stage (transfer tasks remain in the same stage).
  const rawStages: Array<{ stage: number; tasks: Task[] }> = []
  let derivedStage = 1
  for (let i = 0; i < archive.chain.length; i++) {
    const task = archive.chain[i]
    if (i > 0 && !task.transfer && task.relayMode !== 'context') derivedStage++
    const stageNum = archive.snapshot.stages[i]?.stage ?? derivedStage
    const tail = rawStages.at(-1)
    if (tail && tail.stage === stageNum) tail.tasks.push(task)
    else rawStages.push({ stage: stageNum, tasks: [task] })
  }

  const seenEventIds = new Set<string>()
  const seenReviewSignatures = new Set<string>()
  const seenInvestigationFindings = new Set<string>()
  const seenOtherTools = new Map<string, number>()
  const lastVerifyByKey = new Map<string, { outcome: 'passed' | 'failed'; editEpoch: number }>()
  let editEpoch = 0
  let prevStageHadBlocker: boolean = false
  let prevStageFailures = new Set<string>()

  const evaluations: StageEvaluation[] = []
  const cluster = createBriefClusters()

  for (let sIdx = 0; sIdx < rawStages.length; sIdx++) {
    const { stage, tasks } = rawStages[sIdx]
    const entryTask = tasks[0]
    const headTask = tasks[tasks.length - 1]
    const stageChildren = tasks.flatMap((t) => childrenByParentId.get(t.id) ?? [])
    const seenChildren = new Set(stageChildren.map(c => c.id))
    for (const child of stageChildren) {
      for (const next of childrenByParentId.get(child.id) ?? []) {
        if (seenChildren.has(next.id)) continue
        stageChildren.push(next)
        seenChildren.add(next.id)
      }
    }
    const isLastStage = sIdx === rawStages.length - 1

    const concluded = !isLastStage
      || proposedBrief !== undefined
      || headTask.status === 'done'
      || headTask.status === 'failed'
      || headTask.status === 'cancelled'
      || headTask.relayIntent !== undefined
      || headTask.relayConclusion !== undefined

    const allStageTasks = [...tasks, ...stageChildren]
    let hasEdits = false
    let hasVerificationPass = false
    let hasTestChange = false
    let hasReviewPass = false
    let hasInvestigationDiscovery = false
    let hasOtherToolEvidence = false
    let hasNewFailureDiscovery = false
    let hasUserRework = false
    let hasUserAnswerOrResume = false
    let stageHasBlocker = false
    const stageFailures = new Set<string>()
    const evidenceLabels: string[] = []
    const sigParts: string[] = []
    const turnParts: string[] = []

    const pushLabel = (label: string) => {
      if (!evidenceLabels.includes(label)) evidenceLabels.push(label)
    }

    // Track per-task git/handoff metadata on terminal children.
    for (const child of stageChildren) {
      if (child.deliveryReview?.verdict === 'pass') {
        const revSig = `deliveryReview:${child.id}:${child.deliveryReview.childRunId}`
        if (!seenReviewSignatures.has(revSig)) {
          seenReviewSignatures.add(revSig)
          hasReviewPass = true
          pushLabel(`验收通过(${child.id})`)
          sigParts.push(revSig)
        }
      } else if (child.deliveryReview?.verdict === 'fail') {
        hasNewFailureDiscovery = true
        stageHasBlocker = true
        sigParts.push(`deliveryFail:${child.id}:${child.deliveryReview.childRunId}`)
      }
      if (child.deliveryHandoff?.state === 'accepted' || child.deliveryHandoff?.state === 'approved' || child.deliveryHandoff?.state === 'merged') {
        const hSig = `handoffState:${child.id}:${child.deliveryHandoff.state}`
        if (!seenReviewSignatures.has(hSig)) {
          seenReviewSignatures.add(hSig)
          hasReviewPass = true
          pushLabel(`交付确认(${child.id})`)
          sigParts.push(hSig)
        }
      }
      if (child.investigation === true && child.status === 'done' && hasUsableChildFinding(child, indexByTaskId.get(child.id))) {
        const fSig = childFindingSignature(child, indexByTaskId.get(child.id))
        if (fSig && !seenInvestigationFindings.has(fSig)) {
          seenInvestigationFindings.add(fSig)
          hasInvestigationDiscovery = true
          pushLabel(`新调研发现(${child.id})`)
          sigParts.push(`inv:${child.id}:${fSig.slice(0, 64)}`)
        }
      }
      if (child.status === 'failed') {
        stageHasBlocker = true
        if (child.error) stageFailures.add(child.error.trim().slice(0, 120))
      }
      if (child.status === 'done' && !child.investigation && (nonEmptyStr(child.gitStat) || child.worktree?.mergedAt)) {
        hasEdits = true
        editEpoch++
        pushLabel(`子单交付(${child.id})`)
        sigParts.push(`childGit:${child.id}:${child.worktree?.mergedAt ?? 'stat'}`)
      }
    }

    for (const t of tasks) {
      if (t.status === 'failed' || t.relayConclusion?.status === 'blocked') stageHasBlocker = true
      if (t.error) stageFailures.add(t.error.trim().slice(0, 120))
      if (t.pendingQuestion?.status === 'answered') {
        hasUserAnswerOrResume = true
        const qSig = `answered:${t.id}:${t.pendingQuestion.questionId}`
        sigParts.push(qSig)
        if (t.pendingQuestion.answers?.some((a) => USER_REWORK_RE.test(String(a)))) hasUserRework = true
      }
      if (t.relayControl === 'resume') {
        hasUserAnswerOrResume = true
        sigParts.push(`resume:${t.id}`)
      }
      if (t.transfer?.userInstruction && isSubstantiveUserText(t.transfer.userInstruction)) {
        if (USER_REWORK_RE.test(t.transfer.userInstruction)) {
          hasUserRework = true
          pushLabel('用户转接返工授权')
        }
        sigParts.push(`transferInst:${t.id}:${t.transfer.userInstruction.trim().slice(0, 80)}`)
      }
    }

    // Also inspect revision records computed by buildRelayArchive for this stage's tasks.
    for (const rev of tasks.flatMap((t) => revisionsByTaskId.get(t.id) ?? [])) {
      if (!isSubstantiveUserText(rev.text)) continue
      if (USER_REWORK_RE.test(rev.text)) {
        hasUserRework = true
        pushLabel('用户明确返工/修订授权')
      }
      sigParts.push(`rev:${rev.taskId}#${rev.seq}`)
    }

    // Fold indexed facts across tasks and their children in deterministic order.
    const stageFacts: Array<{ taskId: string; fact: RelayFact }> = []
    for (const task of allStageTasks) {
      const idx = indexByTaskId.get(task.id)
      if (!idx) continue
      const lastTurn = idx.recent.at(-1)
      turnParts.push(`${task.id}:${task.runId ?? ''}:${idx.recent.length}:${lastTurn?.user ?? ''}=>${lastTurn?.assistant ?? ''}`)
      for (const fact of idx.facts) stageFacts.push({ taskId: task.id, fact })
    }

    for (const { taskId, fact } of stageFacts) {
      if (fact.eventId) {
        if (seenEventIds.has(fact.eventId)) continue
        seenEventIds.add(fact.eventId)
      }
      if (isHostStatusNoiseFact(fact)) continue

      if (fact.kind === 'revision' && fact.source === 'user' && isSubstantiveUserText(fact.text)) {
        if (USER_REWORK_RE.test(fact.text)) {
          hasUserRework = true
          pushLabel('用户明确返工/修订授权')
        }
        sigParts.push(`factRev:${taskId}#${fact.seq}`)
        continue
      }

      if (fact.kind === 'decision') {
        if (fact.source === 'user' && isSubstantiveUserText(fact.text)) {
          hasUserAnswerOrResume = true
          if (USER_REWORK_RE.test(fact.text)) hasUserRework = true
          pushLabel('用户答复/决策')
          sigParts.push(`userDec:${taskId}#${fact.seq}`)
        }
        // Model self-reports (source === 'model') and leader continue/round markers do NOT count as progress.
        continue
      }

      if (fact.kind === 'edit') {
        if (fact.outcome === 'passed') {
          hasEdits = true
          editEpoch++
          pushLabel(fact.file ? `编辑 ${fact.file}` : '文件编辑')
          sigParts.push(`edit:${taskId}#${fact.seq}:${fact.file ?? ''}`)
        } else if (fact.outcome === 'failed') {
          stageFailures.add(fact.text.slice(0, 120))
        }
        continue
      }

      if (fact.kind === 'review') {
        const revSig = `review:${fact.childId ?? ''}:${fact.verdict ?? ''}:${fact.text.slice(0, 80)}`
        if (fact.verdict === 'pass') {
          if (!seenReviewSignatures.has(revSig)) {
            seenReviewSignatures.add(revSig)
            hasReviewPass = true
            pushLabel(fact.childId ? `审核通过(${fact.childId})` : '审核通过')
            sigParts.push(`revPass:${taskId}#${fact.seq}`)
          }
        } else if (fact.verdict === 'fail') {
          stageHasBlocker = true
          stageFailures.add(fact.text.slice(0, 120))
          if (!seenReviewSignatures.has(revSig)) {
            seenReviewSignatures.add(revSig)
            hasNewFailureDiscovery = true
            sigParts.push(`revFail:${taskId}#${fact.seq}`)
          }
        }
        continue
      }

      if (fact.kind === 'failure') {
        stageHasBlocker = true
        stageFailures.add(fact.text.slice(0, 120))
        sigParts.push(`fail:${taskId}#${fact.seq}`)
        continue
      }

      if (fact.kind === 'tool') {
        if (fact.verifiesEdit) {
          if (fact.outcome !== 'passed' && fact.outcome !== 'failed') continue
          const vKey = normalizeVerifyKey(fact)
          const prev = lastVerifyByKey.get(vKey)
          if (fact.outcome === 'passed') {
            if (!prev || prev.outcome === 'failed' || editEpoch > prev.editEpoch) {
              if (prev?.outcome === 'failed') hasTestChange = true
              hasVerificationPass = true
              pushLabel(prev?.outcome === 'failed' ? '测试由失败转为通过' : '验证通过')
              sigParts.push(`vPass:${taskId}#${fact.seq}:${vKey}`)
            }
            lastVerifyByKey.set(vKey, { outcome: 'passed', editEpoch })
          } else {
            stageHasBlocker = true
            stageFailures.add(fact.text.slice(0, 120))
            if (!prev || prev.outcome === 'passed' || editEpoch > prev.editEpoch) {
              hasTestChange = true
              pushLabel('发现新的失败用例')
              hasNewFailureDiscovery = true
              sigParts.push(`vFail:${taskId}#${fact.seq}:${vKey}`)
            }
            lastVerifyByKey.set(vKey, { outcome: 'failed', editEpoch })
          }
        } else if (fact.outcome === 'passed' && !isReadOnlyToolFact(fact)) {
          const tKey = normalizeToolEvidenceKey(fact)
          const prevEpoch = seenOtherTools.get(tKey)
          if (prevEpoch === undefined || editEpoch > prevEpoch) {
            seenOtherTools.set(tKey, editEpoch)
            hasOtherToolEvidence = true
            pushLabel(fact.toolName ? `工具执行(${fact.toolName})` : '真实工具证据')
            sigParts.push(`tool:${taskId}#${fact.seq}:${tKey}`)
          }
        } else if (fact.outcome === 'failed') {
          stageHasBlocker = true
          stageFailures.add(fact.text.slice(0, 120))
        }
      }
    }

    // Legacy / synthetic fallback: if task has gitStat on an already-ended stage without edit facts in index.
    if (!hasEdits && tasks.some((t) => t.status === 'done' && nonEmptyStr(t.gitStat))) {
      hasEdits = true
      editEpoch++
      pushLabel('工作区代码变更')
      sigParts.push(`gitStat:${tasks.map((t) => t.id).join(',')}`)
    }

    // Unblocking: prior stage had a blocker/failure and current stage either got user answer/resume
    // OR succeeded with real tool/edit/review execution without repeating the identical failure.
    const sameFailurePersisted = stageFailures.size > 0
      && [...stageFailures].some((f) => prevStageFailures.has(f))
    const resolvedPriorBlocker: boolean = prevStageHadBlocker
      && (hasUserAnswerOrResume || ((hasEdits || hasVerificationPass || hasReviewPass || hasOtherToolEvidence || hasInvestigationDiscovery) && !sameFailurePersisted))
    const hasUnblocking = resolvedPriorBlocker || hasUserAnswerOrResume
    if (hasUnblocking) pushLabel('解除阻塞')

    const hasSubstantialProgress = hasEdits
      || hasVerificationPass
      || hasTestChange
      || hasReviewPass
      || hasInvestigationDiscovery
      || hasOtherToolEvidence
      || hasUnblocking

    const hasProgress = hasSubstantialProgress || hasUserRework
    const phaseKey = resourcesOnly ? undefined : phaseKeyOf(entryTask.prompt)
    const strippedCore = resourcesOnly ? '' : stripPhaseCore(entryTask.prompt)
    const clusterKey = resourcesOnly ? '' : phaseKey !== undefined ? 'phase:' + phaseKey : cluster(strippedCore, entryTask.prompt, stage)

    evaluations.push({
      stage,
      tasks,
      children: stageChildren,
      entryTask,
      headTask,
      phaseKey,
      clusterKey,
      strippedCore,
      concluded,
      hasProgress,
      hasSubstantialProgress,
      hasOtherToolEvidence,
      hasNewFindingOrRejection: hasNewFailureDiscovery || hasInvestigationDiscovery,
      hasUserRework,
      hasUnblocking,
      hasRepeatFailure: sameFailurePersisted && !hasSubstantialProgress,
      evidenceLabels,
      evidenceSignature: sigParts.join('|'),
      attemptTurnSignature: turnParts.join('|')
    })

    prevStageHadBlocker = stageHasBlocker && !resolvedPriorBlocker
    prevStageFailures = stageFailures
  }

  return evaluations
}

function resolveProposedClusterKey(
  proposedBrief: string,
  stages: readonly StageEvaluation[]
): { phaseKey?: string; clusterKey: string; strippedCore: string } {
  const phaseKey = phaseKeyOf(proposedBrief)
  const strippedCore = stripPhaseCore(proposedBrief)
  if (phaseKey !== undefined) {
    return { phaseKey, clusterKey: `phase:${phaseKey}`, strippedCore }
  }
  for (const s of stages) {
    if ((strippedCore && s.strippedCore === strippedCore) || briefSimilarity(proposedBrief, s.entryTask.prompt) >= BRIEF_SIMILARITY_THRESHOLD) {
      return { phaseKey: s.phaseKey, clusterKey: s.clusterKey, strippedCore }
    }
  }
  return { clusterKey: `proposed:${strippedCore.slice(0, 64) || 'blank'}`, strippedCore }
}

function countTrailingIdleStages(stages: readonly StageEvaluation[]): StageEvaluation[] {
  const trailing: StageEvaluation[] = []
  for (let i = stages.length - 1; i >= 0; i--) {
    const s = stages[i]
    if (!s.concluded) continue
    if (s.hasProgress) break
    trailing.push(s)
  }
  return trailing.reverse()
}

function buildResources(archive: RelayArchive, stages: readonly StageEvaluation[], trailingIdle: readonly StageEvaluation[]): RelayResources {
  const idleTaskIds = new Set<string>()
  for (const s of trailingIdle) {
    for (const t of s.tasks) idleTaskIds.add(t.id)
    for (const c of s.children) idleTaskIds.add(c.id)
  }
  type ModelAcc = {
    model: string; durationMs: number; hasDuration: boolean; tokens: number; hasTokens: boolean
    touchedIdle: boolean; idleMs: number; hasIdleMs: boolean; idleTokens: number; hasIdleTokens: boolean
  }
  const byModel = new Map<string, ModelAcc>()
  const ensure = (model: string): ModelAcc => {
    let acc = byModel.get(model)
    if (!acc) {
      acc = { model, durationMs: 0, hasDuration: false, tokens: 0, hasTokens: false, touchedIdle: false, idleMs: 0, hasIdleMs: false, idleTokens: 0, hasIdleTokens: false }
      byModel.set(model, acc)
    }
    return acc
  }
  const recordTask = (task: Task) => {
    const acc = ensure(modelOfTask(task))
    const dur = taskDurationMs(task)
    if (dur !== undefined) { acc.durationMs += dur; acc.hasDuration = true }
    const tok = taskTokens(task)
    if (tok !== undefined) { acc.tokens += tok; acc.hasTokens = true }
    if (idleTaskIds.has(task.id)) {
      acc.touchedIdle = true
      if (dur !== undefined) { acc.idleMs += dur; acc.hasIdleMs = true }
      if (tok !== undefined) { acc.idleTokens += tok; acc.hasIdleTokens = true }
    }
  }
  for (const s of stages) {
    for (const t of s.tasks) recordTask(t)
    for (const c of s.children) recordTask(c)
  }
  const models: RelayResources['models'] = [...byModel.values()]
    .sort((a, b) => (a.model === UNKNOWN_MODEL ? 1 : 0) - (b.model === UNKNOWN_MODEL ? 1 : 0))
    .map((acc) => ({
      model: acc.model,
      ...(acc.hasDuration ? { durationMs: acc.durationMs } : {}),
      ...(acc.hasTokens ? { tokens: acc.tokens } : {}),
      ...(acc.touchedIdle ? (acc.hasIdleMs ? { idleMs: acc.idleMs } : {}) : { idleMs: 0 }),
      ...(acc.touchedIdle ? (acc.hasIdleTokens ? { idleTokens: acc.idleTokens } : {}) : { idleTokens: 0 })
    }))
  let archiveBytes: number | undefined
  if (typeof archive.snapshotBytes === 'number' && Number.isFinite(archive.snapshotBytes) && archive.snapshotBytes >= 0) {
    archiveBytes = archive.snapshotBytes
  } else if (archive.snapshot) {
    try { archiveBytes = Buffer.byteLength(JSON.stringify(archive.snapshot), 'utf8') } catch { archiveBytes = undefined }
  }
  return { models, ...(archiveBytes !== undefined ? { archiveBytes } : {}), idleStages: trailingIdle.length }
}

function makeFingerprint(decision: RelayGuard['decision'], ruleCode: string, stages: readonly StageEvaluation[], proposedBrief: string | undefined, revisionsCount: number, latestRevisionKey: string): string {
  const digest = createHash('sha256').update(JSON.stringify({
    decision, ruleCode, proposed: proposedBrief !== undefined ? normalizeSpace(proposedBrief) : null, revisionsCount, latestRevisionKey,
    stages: stages.map((s) => ({
      stage: s.stage, clusterKey: s.clusterKey, entryTaskId: s.entryTask.id, headTaskId: s.headTask.id,
      headRunId: s.headTask.runId ?? '', concluded: s.concluded, hasProgress: s.hasProgress,
      evidenceSignature: s.evidenceSignature, attemptTurnSignature: s.attemptTurnSignature,
      children: s.children.map((c) => `${c.id}:${c.status}:${c.deliveryReview?.verdict ?? ''}:${c.deliveryHandoff?.state ?? ''}`)
    }))
  })).digest('hex').slice(0, 16)
  return `${decision}:${ruleCode}:${digest}`
}

function attemptKeyOf(stages: readonly StageEvaluation[], proposedBrief: string | undefined, revisionsCount: number, latestRevisionKey: string): string {
  return createHash('sha256').update(JSON.stringify({
    proposed: proposedBrief !== undefined ? normalizeSpace(proposedBrief) : null, revisionsCount, latestRevisionKey,
    stages: stages.map((s) => ({
      stage: s.stage, headTaskId: s.headTask.id, headRunId: s.headTask.runId ?? '',
      evidenceSignature: s.evidenceSignature, attemptTurnSignature: s.attemptTurnSignature,
      children: s.children.map((c) => `${c.id}:${c.status}:${c.deliveryReview?.verdict ?? ''}:${c.deliveryHandoff?.state ?? ''}`)
    }))
  })).digest('hex').slice(0, 16)
}

function countConsecutiveSameClusterAtTail(stages: readonly StageEvaluation[]): number {
  if (stages.length === 0) return 0
  const tailKey = stages[stages.length - 1].clusterKey
  let count = 0
  for (let i = stages.length - 1; i >= 0; i--) {
    if (stages[i].clusterKey !== tailKey) break
    count++
  }
  return count
}

function hasContextHandoffIncrement(archive: RelayArchive, head: StageEvaluation, proposedBrief: string): boolean {
  const core = stripPhaseCore(proposedBrief)
  const previous = head.headTask.prompt
  if (!core || core === stripPhaseCore(previous) || briefSimilarity(previous, proposedBrief) >= BRIEF_SIMILARITY_THRESHOLD) return false
  const targetPhase = phaseKeyOf(proposedBrief)
  if (targetPhase && head.phaseKey && targetPhase !== head.phaseKey) return false

  return !!contextIncrement(archive, head.headTask.id)
}

/** Return the event location so that the successor can audit the actual delta. */
export function contextIncrement(archive: RelayArchive, sourceId: string) {
  // Only facts belonging to this execution or its descendants can justify a new session.
  // Compare content, not event IDs, sequence numbers or model claims.
  const currentIds = new Set([sourceId])
  const childrenByParent = new Map<string, Task[]>()
  for (const child of archive.children) {
    if (!child.parentTaskId) continue
    const children = childrenByParent.get(child.parentTaskId)
    if (children) children.push(child)
    else childrenByParent.set(child.parentTaskId, [child])
  }
  const queue = [sourceId]
  for (let i = 0; i < queue.length; i++) {
    for (const child of childrenByParent.get(queue[i]) ?? []) {
      if (!currentIds.has(child.id)) { currentIds.add(child.id); queue.push(child.id) }
    }
  }
  const signature = (fact: RelayFact): string | undefined => {
    if (fact.kind === 'edit' && fact.outcome === 'passed' && fact.file) {
      return `edit:${normalizeSpace(fact.file).toLowerCase()}`
    }
    if (fact.kind === 'tool' && fact.verifiesEdit && (fact.outcome === 'passed' || fact.outcome === 'failed')) {
      return `verify:${normalizeVerifyKey(fact)}:${fact.outcome}`
    }
    return undefined
  }
  const previousFacts = new Set<string>()
  const previousEvents = new Set<string>()
  const currentFacts: { key: string; taskId: string; fact: RelayFact }[] = []
  for (const index of archive.snapshot.indexes) {
    for (const fact of index.facts) {
      const key = signature(fact)
      if (!key) continue
      if (currentIds.has(index.taskId)) currentFacts.push({ key, taskId: index.taskId, fact })
      else {
        previousFacts.add(key)
        if (fact.eventId) previousEvents.add(fact.eventId)
      }
    }
  }
  return currentFacts.reverse().find(({ key, fact }) => !previousFacts.has(key)
    && (!fact.eventId || !previousEvents.has(fact.eventId)))
}

function evaluateGuard(
  archive: RelayArchive,
  stages: readonly StageEvaluation[],
  trailingIdle: readonly StageEvaluation[],
  proposedBrief?: string,
  mode: 'phase' | 'context' = 'phase'
): RelayGuard {
  const head = stages.at(-1)
  const latestRev = archive.revisions.at(-1)
  const latestRevisionKey = latestRev ? `${latestRev.taskId}#${latestRev.seq}` : ''
  const revisionsCount = archive.revisions.length
  const currentAttemptKey = attemptKeyOf(stages, proposedBrief, revisionsCount, latestRevisionKey)
  const prevGuard = head?.headTask.relayGuard

  // Helper to check if the current evaluation is an identical replay of headTask.relayGuard,
  // or a brand-new attempt after an earlier 'correct' / 'pause' decision.
  const priorGuardDecision = prevGuard?.decision
  const newAttemptAfterCorrect = priorGuardDecision === 'correct'
    && prevGuard?.fingerprint !== undefined
    && !prevGuard.fingerprint.endsWith(`:${currentAttemptKey}`)
  const priorHadCorrectInStreak = trailingIdle.some((s) => s.tasks.some((t) => t.relayGuard?.decision === 'correct'))
    || newAttemptAfterCorrect

  const finalize = (decision: RelayGuard['decision'], ruleCode: string, reason: string): RelayGuard => {
    // Same exact observation as persisted headTask.relayGuard -> preserve decision & fingerprint deterministically.
    if (
      prevGuard &&
      (prevGuard.decision === 'correct' || prevGuard.decision === 'pause') &&
      prevGuard.fingerprint.endsWith(`:${currentAttemptKey}`) &&
      decision !== 'continue'
    ) {
      return {
        decision: prevGuard.decision,
        reason: prevGuard.reason || reason,
        fingerprint: prevGuard.fingerprint
      }
    }
    const baseFp = makeFingerprint(decision, ruleCode, stages, proposedBrief, revisionsCount, latestRevisionKey)
    return {
      decision,
      reason,
      fingerprint: `${baseFp}:${currentAttemptKey}`
    }
  }

  if (!head) {
    return finalize('continue', 'empty', '暂无执行阶段记录，允许继续推进')
  }

  const idleCount = trailingIdle.length
  if (mode === 'context' && prevGuard?.decision === 'pause') {
    return finalize('pause', 'context_persisted_pause', prevGuard.reason || '施工仍在暂停中')
  }
  if (mode === 'context' && (!proposedBrief || !hasContextHandoffIncrement(archive, head, proposedBrief))) {
    const pause = prevGuard?.decision === 'pause' || priorHadCorrectInStreak || idleCount >= CONSECUTIVE_IDLE_PAUSE_THRESHOLD
    return finalize(pause ? 'pause' : 'correct', pause ? 'context_pause' : 'context_correct',
      '换会话前须有本会话新增的可核实改动或验证结果，并更新同阶段简报和剩余事项')
  }
  const proposedClean = proposedBrief !== undefined ? normalizeSpace(proposedBrief) : undefined
  const proposedInfo = proposedBrief !== undefined ? resolveProposedClusterKey(proposedBrief, stages) : undefined

  // Build full sequence of stage cluster keys including proposed next stage (if provided).
  const seq: Array<{ clusterKey: string; evalNode?: StageEvaluation }> = stages.map((s) => ({
    clusterKey: s.clusterKey,
    evalNode: s
  }))
  if (proposedInfo && mode === 'phase') {
    seq.push({ clusterKey: proposedInfo.clusterKey })
  }

  // 1. Check oscillating cycles such as 3 -> 4 -> 3 -> 4 (A -> B -> A -> B) or A -> B -> C -> A -> B -> C.
  if (seq.length >= 4) {
    const tail4 = seq.slice(-4)
    const isABAB = tail4[0].clusterKey === tail4[2].clusterKey
      && tail4[1].clusterKey === tail4[3].clusterKey
      && tail4[0].clusterKey !== tail4[1].clusterKey
    const tail6 = seq.length >= 6 ? seq.slice(-6) : undefined
    const isABCABC = !!tail6
      && tail6[0].clusterKey === tail6[3].clusterKey
      && tail6[1].clusterKey === tail6[4].clusterKey
      && tail6[2].clusterKey === tail6[5].clusterKey
      && new Set(tail6.slice(0, 3).map((x) => x.clusterKey)).size === 3

    if (isABAB || isABCABC) {
      const cycleNodes = (isABCABC ? tail6!.slice(3) : tail4.slice(2))
        .map((x) => x.evalNode)
        .filter((x): x is StageEvaluation => x !== undefined)
      const cycleHasProgress = cycleNodes.some((s) => s.hasSubstantialProgress || s.hasUserRework)
      if (!cycleHasProgress) {
        const cycleLabel = (isABCABC ? tail6!.slice(0, 3) : tail4.slice(0, 2))
          .map((x) => x.clusterKey.replace(/^phase:/, '阶段').replace(/^stage:/, '阶段'))
          .join(' → ')
        return finalize(
          'pause',
          'cycle_loop',
          `检测到 ${cycleLabel} 重复往返循环且最近周期未产生新改动、验证通过、审核验收、调研发现或用户返工授权，已暂停自动推进`
        )
      }
    }
  }

  // 2. Check bounce-back to an earlier stage (e.g. 3 -> 4 -> 3) on proposedBrief or head.
  if (seq.length >= 3) {
    const tail3 = seq.slice(-3)
    if (tail3[0].clusterKey === tail3[2].clusterKey && tail3[0].clusterKey !== tail3[1].clusterKey) {
      const bridge = tail3[1].evalNode
      const hasBounceEvidence = !!bridge && (
        bridge.hasNewFindingOrRejection
        || bridge.hasUserRework
        || bridge.hasUnblocking
        || bridge.hasOtherToolEvidence
        || (bridge.tasks.some((t) => !t.continuesFrom) ? bridge.hasSubstantialProgress : false)
      )
      if (!hasBounceEvidence) {
        const targetLabel = tail3[2].clusterKey.replace(/^phase:/, '阶段').replace(/^stage:/, '阶段')
        if (priorHadCorrectInStreak || idleCount >= CONSECUTIVE_IDLE_CORRECT_THRESHOLD) {
          return finalize(
            'pause',
            'cycle_bounce_pause',
            `回跳至 ${targetLabel} 前未观察到新调研发现、失败验证、实质改动或用户返工授权，纠偏后仍无进展，已暂停接力`
          )
        }
        return finalize(
          'correct',
          'cycle_bounce_correct',
          `检测到向已执行过的 ${targetLabel} 回跳，但当前阶段缺少新验证/调研发现、失败证据或用户返工授权，请先重新评估方案`
        )
      }
    }
  }

  // 3. Check same-stage repeat (both chain-embedded repeats and proposedBrief repeats).
  const tailSameCount = countConsecutiveSameClusterAtTail(stages)
  const proposingSamePhase = proposedInfo !== undefined && proposedInfo.clusterKey === head.clusterKey
  const proposingExactSameBrief = proposedClean !== undefined && proposedClean === normalizeSpace(head.entryTask.prompt)
  if (mode === 'phase' && (proposingSamePhase || proposingExactSameBrief || tailSameCount >= 2)) {
    if (!head.hasUserRework) {
      const stageLabel = head.phaseKey ? `第 ${head.phaseKey} 阶段` : `第 ${head.stage} 阶段`
      const alreadyRepeated = tailSameCount >= 2 || priorHadCorrectInStreak || idleCount >= CONSECUTIVE_IDLE_CORRECT_THRESHOLD
      if (alreadyRepeated) {
        return finalize(
          'pause',
          'same_stage_pause',
          `同阶段重复交接（${stageLabel}）且缺少上下文接力增量或新实质进展，已暂停接力等待人工确认`
        )
      }
      return finalize(
        'correct',
        'same_stage_correct',
        `同阶段重复交接（${stageLabel}）：未声明上下文接力且缺少实质增量，请在当前会话继续处理或补充实质变更`
      )
    }
  }

  // 4. Check phase-number-only bump or reworded brief without substantive progress.
  if (mode === 'phase' && proposedBrief !== undefined && head.strippedCore.length > 0) {
    const proposedCore = stripPhaseCore(proposedBrief)
    const phaseNumberOnly = proposedCore === head.strippedCore && !head.hasUserRework && !head.hasSubstantialProgress
    const rewordedIdle = !head.hasSubstantialProgress
      && !head.hasUserRework
      && briefSimilarity(head.entryTask.prompt, proposedBrief) >= BRIEF_SIMILARITY_THRESHOLD

    if (phaseNumberOnly || rewordedIdle) {
      const escalate = priorHadCorrectInStreak || idleCount >= CONSECUTIVE_IDLE_CORRECT_THRESHOLD
      const reason = phaseNumberOnly
        ? `仅变更了阶段号或格式，简报核心内容与第 ${head.stage} 阶段一致且无用户返工授权`
        : `第 ${head.stage} 阶段未产生实质进展且新简报仅改写表述`
      if (escalate) {
        return finalize('pause', phaseNumberOnly ? 'phase_only_pause' : 'reworded_idle_pause', `${reason}，纠偏后仍无进展，已暂停接力`)
      }
      return finalize('correct', phaseNumberOnly ? 'phase_only_correct' : 'reworded_idle_correct', `${reason}，请先重新评估方案并补充真实改动或验证证据`)
    }
  }

  // 5. Check consecutive no-progress stages or repeated futile attempts after correction (first correct, then pause).
  if (
    idleCount >= CONSECUTIVE_IDLE_PAUSE_THRESHOLD
    || (idleCount >= CONSECUTIVE_IDLE_CORRECT_THRESHOLD && priorHadCorrectInStreak)
    || (newAttemptAfterCorrect && !head.hasProgress)
  ) {
    return finalize(
      'pause',
      'consecutive_idle_pause',
      `连续 ${Math.max(idleCount, 1)} 个阶段未产生真实文件修改、测试变化/通过、审核验收、新调研发现或解除阻塞，纠偏后仍无进展，已暂停自动推进`
    )
  }

  if (idleCount >= CONSECUTIVE_IDLE_CORRECT_THRESHOLD) {
    return finalize(
      'correct',
      'consecutive_idle_correct',
      `连续 ${idleCount} 个阶段未观察到真实文件修改、测试变化/通过、审核验收、新调研发现或解除阻塞，请先重新评估方案再交接`
    )
  }

  // 6. If headTask was previously paused by guard and still has no progress/rework/unblocking, stay paused.
  if (prevGuard?.decision === 'pause' && !head.hasProgress) {
    return finalize(
      'pause',
      'persisted_pause',
      prevGuard.reason || '此前因防空转已暂停且尚未出现新进展或用户介入，保持暂停'
    )
  }

  // 7. Legitimate continuation: explain observed evidence or normal initial handoff.
  if (head.evidenceLabels.length > 0) {
    return finalize('continue', 'progressed', `检测到实质进展（${head.evidenceLabels.join('、')}），允许继续`)
  }
  if (stages.length === 1) {
    return finalize('continue', 'initial_handoff', '正常首次阶段交接，允许继续推进')
  }
  return finalize('continue', 'normal', '未触发防空转拦截，允许继续推进')
}

/** Snapshot updates only need consumption and trailing idle counts. */
export function relayResourcesForArchive(archive: RelayArchive): RelayResources {
  const stages = buildStageEvaluations(archive, undefined, true)
  return buildResources(archive, stages, countTrailingIdleStages(stages))
}

/** Admission does not need to serialize a resource snapshot. */
export function relayGuardForAdvance(archive: RelayArchive, brief: string, mode: 'phase' | 'context'): RelayGuard {
  const stages = buildStageEvaluations(archive, brief)
  return evaluateGuard(archive, stages, countTrailingIdleStages(stages), brief, mode)
}

export function evaluateRelayWatch(
  archive: RelayArchive,
  proposedBrief?: string,
  mode: 'phase' | 'context' = 'phase'
): { guard: RelayGuard; resources: RelayResources } {
  const stages = buildStageEvaluations(archive, proposedBrief)
  const trailingIdle = countTrailingIdleStages(stages)
  const resources = buildResources(archive, stages, trailingIdle)
  const guard = evaluateGuard(archive, stages, trailingIdle, proposedBrief, mode)
  return { guard, resources }
}
