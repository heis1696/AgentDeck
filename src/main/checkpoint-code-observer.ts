import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Task, TaskEvent } from '../shared/types'
import type { RunClaim } from './execution/identity'
import {
  checkpointDirectory, checkpointHash, checkpointPathKey, isCheckpointText, MAX_CHECKPOINT_FILE,
  readCheckpointFile, safeCheckpointPath, sameFileStamp, type FileRead, type FileStamp
} from './checkpoint-code-files'

type ToolEvent = Omit<TaskEvent, 'seq'>
const observationField = 'hostCheckpointEdit'
const maxObservations = 256
const recordLimit = 2 * MAX_CHECKPOINT_FILE

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function parsedArgs(value: unknown) {
  if (typeof value !== 'string') return asRecord(value)
  try { return asRecord(JSON.parse(value)) } catch { return {} }
}

function relativeFile(root: string, file: unknown) {
  if (typeof file !== 'string' || !file || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(file)) return undefined
  const relative = (path.isAbsolute(file) ? path.relative(root, file) : file).split(path.sep).join('/')
  return safeCheckpointPath(relative) ? relative : undefined
}

function toolIdOf(data: Record<string, unknown>) {
  const value = data.toolId ?? data.toolCallId ?? data.callId
  return typeof value === 'string' && value.length <= 256 && value.length > 0 ? value : undefined
}

export function checkpointToolKey(event: ToolEvent) {
  const id = toolIdOf(asRecord(event.data))
  return id && event.execution?.turnId ? JSON.stringify([event.execution.turnId, id]) : undefined
}

export function unverifiedToolPath(task: Task, event: ToolEvent) {
  const data = asRecord(event.data)
  const args = parsedArgs(data.args)
  return relativeFile(task.workdir, asRecord(data.edit).file ?? args.file_path ?? args.filePath ?? args.path)
}

export function isCheckpointEditTool(event: ToolEvent) {
  const data = asRecord(event.data)
  return !!data.edit || /^(?:write|edit|multiedit|notebookedit|str_replace|apply_patch|patch|replace)$/i.test(event.text ?? '')
}

/** Bind observations to the work directory and its checkout, without running Git on the event path. */
export function checkpointCheckoutKey(root: string) {
  let cursor = root
  for (;;) {
    const dotGit = path.join(cursor, '.git')
    const info = fs.lstatSync(dotGit, { throwIfNoEntry: false })
    if (info) {
      let admin = dotGit
      if (info.isFile() && info.nlink === 1 && info.size <= 4096) {
        const pointer = /^gitdir: (.+)\r?\n?$/.exec(fs.readFileSync(dotGit, 'utf8'))
        if (!pointer) throw new Error('Git 工作树指针无效')
        admin = path.resolve(cursor, pointer[1])
      } else if (!info.isDirectory()) {
        throw new Error('Git 工作树指针包含链接或无效')
      }
      const directory = checkpointDirectory(admin)
      const head = readCheckpointFile(directory.path, 'HEAD').stamp
      if (!head) throw new Error('Git HEAD 不可用')
      return checkpointHash(JSON.stringify([directory.key, head]))
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) return ''
    cursor = parent
  }
}

interface Observation {
  taskId: string
  runId: string
  turnId: string
  toolId: string
  rootKey: string
  checkout: string
  parentKey: string
  name: string
  before: string | null
  beforeStamp: FileStamp | null
  after: FileStamp
}

function evidenceDirectory(taskId: string, create: boolean) {
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(taskId)) throw new Error('任务身份无效')
  // Pure Node hosts can compose turn events without loading Electron.
  const data = (require('electron') as typeof import('electron')).app.getPath('userData')
  const dir = path.join(data, 'tasks', taskId, 'checkpoint-code')
  if (create && !fs.existsSync(dir)) {
    const parent = path.dirname(dir)
    checkpointDirectory(parent)
    try { fs.mkdirSync(dir, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  return checkpointDirectory(dir).path
}

export function readCheckpointObservation(task: Task, event: TaskEvent) {
  const data = asRecord(event.data)
  const id = data[observationField]
  if (data.phase !== 'result' || data.ok !== true || typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) return undefined
  try {
    const file = path.join(evidenceDirectory(task.id, false), `${id}.json`)
    const info = fs.lstatSync(file)
    if (!info.isFile() || info.nlink !== 1 || info.size > recordLimit) return undefined
    const record = JSON.parse(fs.readFileSync(file, 'utf8')) as Observation
    if (record.taskId !== task.id || record.runId !== event.execution?.runId || record.turnId !== event.execution?.turnId
      || !record.runId || !record.turnId || record.toolId !== toolIdOf(data) || !safeCheckpointPath(record.name)) return undefined
    const bytes = record.before === null ? null : Buffer.from(record.before, 'base64')
    if (bytes === null ? record.beforeStamp !== null
      : !record.beforeStamp || !isCheckpointText(bytes) || checkpointHash(bytes) !== record.beforeStamp.hash) return undefined
    if (!record.after || !/^[0-9a-f]{64}$/.test(record.after.hash)) return undefined
    return { ...record, bytes }
  } catch { return undefined }
}

interface PendingEdit {
  key: string
  name: string
  root: ReturnType<typeof checkpointDirectory>
  checkout: string
  before: FileRead
  expected: Buffer
  ambiguous: boolean
}

const inFlight = new Map<string, Set<PendingEdit>>()

function expectedEdit(backend: string, tool: string | undefined, args: Record<string, unknown>, before: FileRead) {
  if (before.bytes !== null && !isCheckpointText(before.bytes)) return undefined
  if (backend === 'claude' && tool === 'Write' && before.bytes === null && typeof args.content === 'string') {
    return Buffer.from(args.content)
  }
  const claude = backend === 'claude' && tool === 'Edit'
  if (!claude && !(backend === 'opencode' && tool === 'edit')) return undefined
  if (before.bytes === null) return undefined
  const oldText = claude ? args.old_string : args.oldString
  const newText = claude ? args.new_string : args.newString
  const all = claude ? args.replace_all : args.replaceAll
  if (typeof oldText !== 'string' || !oldText || typeof newText !== 'string' || oldText === newText
    || (all !== undefined && typeof all !== 'boolean')) return undefined
  const original = before.bytes.toString('utf8')
  const position = original.indexOf(oldText)
  if (position < 0 || (!all && original.indexOf(oldText, position + 1) >= 0)) return undefined
  return Buffer.from(original.split(oldText).join(newText))
}

export function createCheckpointEditObserver(taskOf: () => Task | undefined, claim: RunClaim, turnId: string) {
  const pending = new Map<string, PendingEdit>()
  const opaque = new Set<string>()
  const release = (id: string) => {
    const item = pending.get(id)
    pending.delete(id)
    if (item) {
      const peers = inFlight.get(item.key)
      peers?.delete(item)
      if (!peers?.size) inFlight.delete(item.key)
    }
    return item
  }
  let observed = 0
  return {
    dispose() {
      for (const id of pending.keys()) release(id)
      opaque.clear()
    },
    observe(event: ToolEvent, isCurrent: () => boolean) {
      const data = asRecord(event.data)
      if (observationField in data) {
        const clean = { ...data }
        delete clean[observationField]
        event.data = clean
      }
      const id = toolIdOf(data)
      if (!id || !claim.owner || !['started', 'result'].includes(String(data.phase))) return
      try {
        if (data.phase === 'started') {
          const args = parsedArgs(data.args)
          const task = taskOf()
          if (!task || task.parentTaskId || task.meetingId || task.privateCwd || task.id !== claim.taskId
            || task.runId !== claim.runId || !task.workdir || !['claude', 'opencode'].includes(task.backend)) return
          const name = relativeFile(task.workdir, args.file_path ?? args.filePath)
          if (!isCheckpointEditTool(event) || !name) {
            if (!/^(?:read|glob|grep|ls|webfetch|websearch|todowrite|todoread)$/i.test(event.text ?? '')) {
              if (opaque.size < maxObservations) opaque.add(id)
              for (const item of pending.values()) item.ambiguous = true
            }
            return
          }
          const duplicate = pending.get(id)
          if (duplicate) {
            // OpenCode emits both pending and running with the same call id.
            const expected = expectedEdit(task.backend, event.text, args, duplicate.before)
            duplicate.ambiguous ||= duplicate.name !== name || !expected?.equals(duplicate.expected)
            event.execution = { runId: claim.runId, turnId }
            return
          }
          if (opaque.size || pending.size >= maxObservations || observed >= maxObservations || !isCurrent()) return
          const root = checkpointDirectory(task.workdir)
          const before = readCheckpointFile(root.path, name)
          const expected = expectedEdit(task.backend, event.text, args, before)
          if (!expected || !isCheckpointText(expected)) return
          const key = checkpointPathKey(before.file)
          const peers = inFlight.get(key) ?? new Set<PendingEdit>()
          for (const peer of peers) peer.ambiguous = true
          const item = { name, key, root, before, expected, checkout: checkpointCheckoutKey(root.path), ambiguous: peers.size > 0 }
          peers.add(item)
          inFlight.set(key, peers)
          pending.set(id, item)
          event.execution = { runId: claim.runId, turnId }
          return
        }
        opaque.delete(id)
        const item = release(id)
        if (!item || item.ambiguous || data.ok !== true || !isCurrent()) return
        if (data.edit && unverifiedToolPath({ workdir: item.root.path } as Task, event) !== item.name) return
        const after = readCheckpointFile(item.root.path, item.name)
        if (!after.bytes?.equals(item.expected) || !after.stamp || sameFileStamp(after.stamp, item.before.stamp)
          || (item.before.stamp && after.stamp.mode !== item.before.stamp.mode) || after.parent.key !== item.before.parent.key
          || checkpointDirectory(item.root.path).key !== item.root.key || checkpointCheckoutKey(item.root.path) !== item.checkout) return
        const directory = evidenceDirectory(claim.taskId, true)
        if (fs.readdirSync(directory).length >= maxObservations) return
        const proof: Observation = {
          taskId: claim.taskId, runId: claim.runId, turnId, toolId: id, rootKey: item.root.key, checkout: item.checkout,
          parentKey: after.parent.key, name: item.name, before: item.before.bytes?.toString('base64') ?? null,
          beforeStamp: item.before.stamp, after: after.stamp
        }
        const receipt = randomUUID()
        fs.writeFileSync(path.join(directory, `${receipt}.json`), JSON.stringify(proof), { flag: 'wx', mode: 0o600 })
        observed++
        event.execution = { runId: claim.runId, turnId }
        event.data = { ...asRecord(event.data), [observationField]: receipt }
      } catch { /* Evidence is optional. An unverified edit remains a conflict. */ }
    }
  }
}
