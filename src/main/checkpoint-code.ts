import type { CheckpointFile } from '../shared/checkpoints'
import type { Task } from '../shared/types'
import type { CheckpointScope } from './checkpoint-scope'
import { withWorktreePathLock } from './git/locks'
import {
  checkpointDirectory, checkpointHash, checkpointPathKey, isCheckpointText, publishCheckpointFile, readCheckpointFile,
  sameFileStamp, type FileRead, type FileStamp
} from './checkpoint-code-files'
import {
  checkpointCheckoutKey, checkpointToolKey, isCheckpointEditTool, readCheckpointObservation, unverifiedToolPath
} from './checkpoint-code-observer'
import { checkpointIndex, checkpointIndexStamp, checkpointRepository, workerCheckpointFiles } from './checkpoint-code-delivery'

const maxFiles = 256
type Observation = NonNullable<ReturnType<typeof readCheckpointObservation>>

interface Candidate {
  name: string
  observations: Observation[]
  conflict?: string
  worker?: Task
  workerProof?: string
  expected?: FileStamp | null
  parentKey?: string
  before?: Buffer | null
  mode?: number
}

interface RestoreEntry {
  name: string
  read: FileRead
  before: Buffer | null
  mode: number
  index: string
  worker?: Task
  workerProof?: string
}

/** Earlier completed files stay restored if a later file fails. */
export class CheckpointCodeError extends Error {
  constructor(message: string, readonly restored: string[] = []) {
    super(restored.length ? `${message}。已恢复 ${restored.length} 个文件（${restored.slice(0, 5).join('、')}${restored.length > 5 ? '等' : ''}）` : message)
    this.name = 'CheckpointCodeError'
  }
}

function rollbackDiff(name: string, current: Buffer | null, before: Buffer | null) {
  if ((current && !isCheckpointText(current)) || (before && !isCheckpointText(before))) return undefined
  const lines = (bytes: Buffer | null) => bytes?.toString('utf8').match(/[^\n]*\n|[^\n]+$/g) ?? []
  const from = lines(current)
  const to = lines(before)
  let start = 0
  while (start < from.length && start < to.length && from[start] === to[start]) start++
  let end = 0
  while (end < from.length - start && end < to.length - start && from.at(-1 - end) === to.at(-1 - end)) end++
  const remove = from.slice(start, from.length - end)
  const add = to.slice(start, to.length - end)
  if (!remove.length && !add.length) return undefined
  const render = (prefix: string, line: string) => prefix + line + (line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n')
  const diff = `--- ${current === null ? '/dev/null' : `a/${name}`}\n+++ ${before === null ? '/dev/null' : `b/${name}`}\n`
    + `@@ -${start + (remove.length ? 1 : 0)},${remove.length} +${start + (add.length ? 1 : 0)},${add.length} @@\n`
    + remove.map(line => render('-', line)).join('') + add.map(line => render('+', line)).join('')
  return diff.length <= 4000 ? diff : undefined
}

function buildEditChain(item: Candidate, live: FileRead, rootKey: string, checkout: string) {
  const remaining = [...item.observations]
  let latest = live.stamp
  let earliest: Observation | undefined
  while (remaining.length) {
    const matches = remaining.filter(entry => sameFileStamp(entry.after, latest))
    if (matches.length !== 1) throw new Error('文件在工具编辑后已变化，或多笔编辑的归属不连续')
    earliest = matches[0]
    if (earliest.parentKey !== live.parent.key || earliest.rootKey !== rootKey || earliest.checkout !== checkout) {
      throw new Error('编辑发生时的工作区、检出分支或目录身份已变化')
    }
    remaining.splice(remaining.indexOf(earliest), 1)
    latest = earliest.beforeStamp
  }
  if (!earliest) throw new Error('缺少工具前后的宿主观测')
  return { before: earliest.bytes, mode: earliest.beforeStamp?.mode ?? 0o644 }
}

async function inspect(scope: CheckpointScope) {
  const gaps = new Set<string>()
  const entries = new Map<string, RestoreEntry>()
  const candidates = new Map<string, Candidate>()
  let overflow = false
  const entryFor = (name: string) => {
    const key = checkpointPathKey(name)
    const existing = candidates.get(key)
    if (existing) {
      if (existing.name !== name) existing.conflict = '文件名大小写或 Unicode 形式的归属不明确'
      return existing
    }
    if (candidates.size >= maxFiles) {
      overflow = true
      return undefined
    }
    const entry = { name, observations: [] }
    candidates.set(key, entry)
    return entry as Candidate
  }

  for (const { task, events } of scope.sessions) {
    const tools = events.filter(event => event.kind === 'tool')
    const proved = new Set<string>()
    for (const event of tools) {
      const evidence = !task.parentTaskId && readCheckpointObservation(task, event)
      if (!evidence) continue
      const key = checkpointToolKey(event)
      if (key) proved.add(key)
      const entry = entryFor(evidence.name)
      if (entry && entry.observations.length < maxFiles) entry.observations.push(evidence)
      else if (entry) entry.conflict = '同一路径的编辑记录超过核验上限'
    }
    for (const event of tools) {
      const key = checkpointToolKey(event)
      if ((key && proved.has(key)) || !isCheckpointEditTool(event)) continue
      const name = unverifiedToolPath(task, event)
      if (name) {
        const entry = entryFor(name)
        if (entry) entry.conflict = '工具编辑失败、未受支持或缺少宿主前后字节记录'
      } else gaps.add('范围内有无法核验文件路径的工具编辑')
    }
    if (tools.some(event => /^(?:bash|terminal|shell|exec_command)$/i.test(event.text ?? '') && !isCheckpointEditTool(event))) {
      gaps.add('命令工具可能改动了文件，缺少可归属的编辑记录')
    }
  }

  let root: ReturnType<typeof checkpointDirectory> | undefined
  let repo: Awaited<ReturnType<typeof checkpointRepository>>
  let checkout = ''
  try {
    if (scope.current.privateCwd || !scope.current.workdir) throw new Error()
    root = checkpointDirectory(scope.current.workdir)
    checkout = checkpointCheckoutKey(root.path)
    repo = await checkpointRepository(scope.current, root.path)
  } catch {
    root = undefined
    gaps.add('当前工作区、Git 分支或工作树代次无法安全核验')
  }

  for (const worker of scope.workers) {
    if (!root || !repo) {
      gaps.add('当前目录缺少可核验的 Git 交付目标')
      break
    }
    try {
      const delivery = await workerCheckpointFiles(scope, worker, repo, root.path)
      if (!delivery.files.length) gaps.add(`队员 ${worker.id} 没有独立落盘的文件`)
      for (const file of delivery.files) {
        const entry = entryFor(file.name)
        if (!entry) continue
        if (entry.worker || entry.observations.length || entry.conflict) entry.conflict = '同一路径存在多份证据，无法区分独立归属'
        else if (file.reason) entry.conflict = file.reason
        entry.worker = worker
        entry.workerProof = JSON.stringify(delivery.proof)
        entry.expected = file.after
        entry.parentKey = file.parentKey
        entry.before = file.before
        entry.mode = file.beforeMode
      }
    } catch {
      gaps.add(`队员 ${worker.id} 的落盘快照、基线、来源头、工作树代次或处置无法核验`)
    }
  }
  if (overflow) gaps.add('文件数量超过核验上限，部分路径未列出')

  // A file/directory replacement can be represented by multiple Git paths.
  // Restoring only one side cannot safely reverse that operation.
  for (const [key, item] of candidates) {
    for (let offset = key.lastIndexOf('/'); offset > 0; offset = key.lastIndexOf('/', offset - 1)) {
      const parent = candidates.get(key.slice(0, offset))
      if (parent) item.conflict = parent.conflict = '恢复路径与另一项存在文件和目录重叠'
    }
  }
  const files: CheckpointFile[] = []
  const versions: unknown[] = []
  for (const [key, item] of [...candidates].sort(([left], [right]) => left.localeCompare(right))) {
    const id = checkpointHash(JSON.stringify([scope.point.id, key]))
    const base = { id, path: item.name }
    let fingerprint: unknown
    try {
      if (item.conflict) throw new Error(item.conflict)
      if (!root || overflow) throw new Error('当前恢复范围无法安全核验')
      const index = await checkpointIndex(repo, root.path, item.name)
      let live: FileRead
      try { live = readCheckpointFile(root.path, item.name) }
      catch { throw new Error('文件缺失、存在链接或无法安全读取') }
      fingerprint = [live.stamp, live.parent.key, index]
      let before: Buffer | null
      let mode: number
      if (item.worker) {
        if (item.before === undefined || item.expected === undefined || item.parentKey !== live.parent.key
          || !sameFileStamp(item.expected, live.stamp)) throw new Error('文件在队员交付后已变化或缺少落盘证据')
        before = item.before
        mode = item.mode ?? 0o644
      } else {
        ({ before, mode } = buildEditChain(item, live, root.key, checkout))
      }
      if (before === null ? live.bytes === null : live.bytes?.equals(before) && live.stamp?.mode === mode) {
        throw new Error('文件已处于检查点状态')
      }
      const diff = rollbackDiff(item.name, live.bytes, before)
      files.push({ ...base, restorable: true, reason: '文件与可核验的落盘记录一致', ...(diff ? { diff } : {}) })
      entries.set(id, { name: item.name, read: live, before, mode, index, worker: item.worker, workerProof: item.workerProof })
      versions.push([id, fingerprint, before && checkpointHash(before), mode, item.workerProof])
    } catch (error) {
      const reason = error instanceof Error ? error.message : '文件归属无法核验'
      files.push({ ...base, restorable: false, reason })
      versions.push([id, fingerprint, reason, item.workerProof])
    }
  }
  const repoKey = JSON.stringify(repo)
  const revision = checkpointHash(JSON.stringify([scope.digest, scope.point, scope.current.id, scope.current.runId,
    scope.current.workVersion, root?.key, checkout, repoKey, versions, [...gaps]]))
  return { preview: { files, revision, gaps: [...gaps] }, entries, root, repoKey, checkout }
}

export async function previewCheckpointCode(scope: CheckpointScope): Promise<{ files: CheckpointFile[]; revision: string; gaps: string[] }> {
  return (await inspect(scope)).preview
}

export async function restoreCheckpointCode(scope: CheckpointScope, revision: string, fileIds: string[], assertCurrent: () => void): Promise<string[]> {
  if (!fileIds.length || fileIds.length > maxFiles || fileIds.length !== new Set(fileIds).size) {
    throw new CheckpointCodeError('请选择有效且不重复的文件')
  }
  const locked = () => {
    try { assertCurrent() }
    catch { throw new CheckpointCodeError('任务恢复锁失效，请重新预览') }
  }
  return withWorktreePathLock(scope.current.workdir, async () => {
    locked()
    const { preview, entries, root, checkout, repoKey } = await inspect(scope)
    if (revision !== preview.revision) throw new CheckpointCodeError('代码恢复预览已过期，请重新预览')
    if (!root || fileIds.some(id => !entries.has(id))) throw new CheckpointCodeError('所选文件缺少可安全恢复的证据')
    const restored: string[] = []
    for (const id of fileIds) {
      const entry = entries.get(id)!
      try {
        const repo = await checkpointRepository(scope.current, root.path)
        const indexStamp = checkpointIndexStamp(repo)
        if (JSON.stringify(repo) !== repoKey || await checkpointIndex(repo, root.path, entry.name) !== entry.index) {
          throw new CheckpointCodeError('Git 分支、工作树或文件暂存状态已变化')
        }
        if (entry.worker) {
          if (!repo) throw new CheckpointCodeError('交付仓库已变化')
          const delivery = await workerCheckpointFiles(scope, entry.worker, repo, root.path)
          const file = delivery.files.find(file => file.name === entry.name)
          if (JSON.stringify(delivery.proof) !== entry.workerProof || !file || file.reason || file.after === undefined
            || !sameFileStamp(file.after, entry.read.stamp)) throw new CheckpointCodeError('队员交付证据已变化')
        }
        const validate = () => {
          locked()
          if (checkpointDirectory(root.path).key !== root.key || checkpointCheckoutKey(root.path) !== checkout) {
            throw new CheckpointCodeError('工作区目录或检出分支已变化')
          }
          if (checkpointIndexStamp(repo) !== indexStamp) throw new CheckpointCodeError('Git 文件暂存状态已变化')
        }
        publishCheckpointFile(root.path, entry.name, entry.read, entry.before, entry.mode, validate)
        restored.push(entry.name)
      } catch (error) {
        const detail = error instanceof CheckpointCodeError ? error.message : error instanceof Error
          && error.message.startsWith('工作区发生并发变化，原文件保存在 ') ? error.message : '文件、归属证据或工作区在写入前发生变化'
        throw new CheckpointCodeError(`恢复 ${entry.name} 失败。${detail}`, restored)
      }
    }
    return restored
  })
}
