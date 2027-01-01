/**
 * 真实规模合成数据（perf-runtime.mjs --scale real）。只写调用方给的临时目录。
 *
 * 对照用户实际规模：
 *   tasks.json      ~48MB（735 个任务，约 500 个带 ~80KB diff）
 *   issues/index.json ~14MB（650 issue / 1180 run / 1900 评论）
 *   任务日志        缩到约 50MB（用户实际约 200MB，单个最大 8MB 保留，常见 1MB 以上）
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const TASK_A = 'task_perf_a'
export const TASK_B = 'task_perf_b'
export const MARKER_A = 'PERFMARK-ALPHA'
export const MARKER_B = 'PERFMARK-BRAVO'

const COUNT = { tasks: 735, diffs: 500, issues: 650, runs: 1180, comments: 1900, today: 35 }
const KB = 1024
const MB = 1024 * 1024
const DAY = 86_400_000

const pad = (n, width = 4) => String(n).padStart(width, '0')

function textOfSize(bytes, salt) {
  const lines = []
  let size = 0
  for (let i = 1; size < bytes; i++) {
    const line = i % 9 === 0
      ? `- 第 ${i} 项：\`src/module-${pad(i % 25, 2)}.ts\` 的缓存命中率为 ${90 + (i % 10)}%（样本 ${salt}-${i}）`
      : `Checked boundary ${salt}.${i}: serialization shape unchanged, no regression in the batched path.`
    lines.push(line)
    size += Buffer.byteLength(line) + 1
  }
  return lines.join('\n')
}

function diffOfSize(bytes, salt) {
  const chunks = []
  let size = 0
  for (let f = 1; size < bytes; f++) {
    const file = `src/feature-${salt}/module-${pad(f, 2)}.ts`
    const lines = [`diff --git a/${file} b/${file}`, 'index 1111111..2222222 100644', `--- a/${file}`, `+++ b/${file}`, '@@ -1,40 +1,46 @@']
    for (let l = 1; l <= 40; l++) {
      lines.push(` export const item_${salt}_${f}_${l} = ${l * f}`)
      if (l % 5 === 0) {
        lines.push(`-export function legacy_${f}_${l}(value: number) { return value + ${l} }`)
        lines.push(`+export function optimized_${f}_${l}(value: number, factor = ${f}) { return value * factor + ${l} }`)
      }
    }
    const chunk = lines.join('\n')
    size += Buffer.byteLength(chunk) + 1
    chunks.push(chunk)
  }
  return chunks.join('\n')
}

/** 写一份接近目标大小的事件日志；每回合 = 追问 + 工具调用 + Markdown 正文 + usage。返回事件数。 */
function writeEvents(file, { bytes, marker, baseTs, turns }) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const lines = []
  let seq = 0
  let ts = baseTs
  let size = 0
  const push = (event) => {
    const line = JSON.stringify({ v: 1, version: 1, seq: ++seq, ts: (ts += 7), ...event })
    size += Buffer.byteLength(line) + 1
    lines.push(line)
  }
  const perTurn = bytes / turns
  for (let t = 1; t <= turns; t++) {
    push({ kind: 'user', text: `${marker} 回合 ${t}：检查 \`src/module-${pad(t % 25, 2)}.ts\` 的性能并给出结论。` })
    const target = size + perTurn
    for (let k = 1; size < target - 2500; k++) {
      const targetFile = `src/module-${pad((t + k) % 25, 2)}.ts`
      const edit = k % 6 === 0
      push({ kind: 'tool', text: `${edit ? 'Edit' : 'Read'} ${targetFile}`, data: { phase: 'call', tool: edit ? 'edit' : 'read', file: targetFile } })
      push({ kind: 'tool', text: textOfSize(600, `${t}-${k}`), data: { phase: 'result', durationMs: 10 + (k % 20), ok: true } })
      if (k % 4 === 0) push({ kind: 'text', text: `已核对 \`${targetFile}\`：调用点 ${k} 处，未发现重复扫描。\n` })
    }
    push({
      kind: 'text',
      text: [`### 回合 ${t} 结论`, '', `- 批量缓存命中率 **98.${t % 10}%**`, '- 未发现回归', '', '| 指标 | 之前 | 之后 |', '| --- | ---: | ---: |', `| 延迟 | ${40 + (t % 10)} ms | ${8 + (t % 3)} ms |`, '', '```ts', `export function batchTurn${t}(items: readonly number[]): number {`, '  return items.reduce((acc, item) => acc + item, 0)', '}', '```', ''].join('\n')
    })
    push({ kind: 'usage', text: '', data: { inputTokens: 1900 + t, outputTokens: 340 + t, totalTokens: 2240 + 2 * t, durationMs: 900 + t } })
    push({ kind: 'status', text: `回合 ${t} 完成`, data: { status: t === turns ? 'done' : 'running' } })
  }
  fs.writeFileSync(file, `${lines.join('\n')}\n`)
  return { events: seq, bytes: size }
}

/** 与 src/main/task-index-io.ts 的落盘形态一致 */
function detachDiff(tasksDir, task) {
  if (!task.gitDiff) return task
  const { gitDiff, ...rest } = task
  const sha256 = createHash('sha256').update(gitDiff).digest('hex')
  fs.writeFileSync(path.join(tasksDir, task.id, `git-diff-${sha256}.patch`), gitDiff)
  return { ...rest, gitDiffRef: { sha256, bytes: Buffer.byteLength(gitDiff) } }
}

export function seedRealDataset({ userDataDir, sharedDir, workspaceDir, logMB = 50, migrated = false }) {
  const tasksDir = path.join(userDataDir, 'tasks')
  for (const dir of [tasksDir, sharedDir, path.join(userDataDir, 'issues'), path.join(workspaceDir, 'src')]) fs.mkdirSync(dir, { recursive: true })
  for (let i = 0; i < 25; i++) fs.writeFileSync(path.join(workspaceDir, 'src', `module-${pad(i, 2)}.ts`), `export const value${i} = ${i}\n`)

  fs.writeFileSync(path.join(userDataDir, 'settings.json'), JSON.stringify({
    theme: 'dark', skin: 'deck', calmEffects: false, sharedDir, mode: 'auto', concurrency: 2, workerConcurrency: 4,
    notifyOnDone: false, autoMergeToBase: false, uiFontSize: 14
  }, null, 2))

  const now = Date.now()
  const midnight = new Date(now).setHours(0, 0, 0, 0)
  const todayAt = (i) => Math.max(midnight + 1000 + i, now - 600_000 - i * 1000)
  const backends = ['claude', 'codex', 'zcode', 'opencode', 'agy']

  /* ---- 日志：A/B 各 1.5MB，1 个 8MB，若干 ~1.1MB，其余小日志，合计 ≈ logMB ---- */
  const smallBytes = 12 * KB
  const mediumCount = Math.max(0, Math.round((logMB * MB - 3 * MB - 8 * MB - (COUNT.tasks - 31) * smallBytes) / (1.1 * MB)))
  let logBytes = 0

  /* ---- 任务 ---- */
  const tasks = []
  let diffBytes = 0
  for (let i = 0; i < COUNT.tasks; i++) {
    const big = i === 0 ? { id: TASK_A, marker: MARKER_A } : i === 1 ? { id: TASK_B, marker: MARKER_B } : null
    const id = big?.id ?? `task_real_${pad(i)}`
    const today = i < COUNT.today
    const createdAt = today ? todayAt(i) : now - (1 + (i % 24)) * DAY - (i % 500) * 60_000
    const status = big ? 'done' : i % 29 === 0 ? 'failed' : i % 31 === 0 ? 'cancelled' : i % 97 === 0 ? 'queued' : 'done'
    const runId = `run_${id}`
    const usage = { inputTokens: 4000 + i, outputTokens: 900 + i, totalTokens: 4900 + 2 * i, costUsd: 0.03, durationMs: 30_000 }

    const logSize = big ? 1.5 * MB : i === 2 ? 8 * MB : i < 3 + mediumCount ? 1.1 * MB : smallBytes
    const log = writeEvents(path.join(tasksDir, id, 'events.jsonl'), {
      bytes: logSize, marker: big?.marker ?? `任务 ${i}`, baseTs: createdAt, turns: big ? 45 : i === 2 ? 120 : logSize > smallBytes ? 30 : 2
    })
    logBytes += log.bytes

    const task = {
      id,
      title: big ? `${big.marker} 大任务（1.5MB 日志）` : `历史任务 #${i} — 模块审计`,
      prompt: `${big?.marker ?? `任务 ${i}`}：${textOfSize(4 * KB, `prompt-${i}`)}`,
      workdir: workspaceDir,
      backend: big ? 'claude' : backends[i % backends.length],
      trigger: 'assignment',
      status,
      createdAt,
      eventCount: log.events,
      usage
    }
    if (status === 'queued') task.parked = true
    else Object.assign(task, { runId, sessionId: `sess_${id}`, startedAt: createdAt + 500, endedAt: createdAt + 30_500 })
    if (status === 'done') task.result = textOfSize(big ? 6 * KB : 5 * KB, `result-${i}`)
    if (status === 'failed') task.error = `Synthetic failure at step ${i}`
    if (i < COUNT.diffs) {
      task.gitStat = ' 12 files changed, 320 insertions(+), 96 deletions(-)'
      task.gitDiff = diffOfSize(80 * KB, String(i))
      diffBytes += task.gitDiff.length
    }
    // 735 任务 → 650 issue：尾部 85 个任务是早先 issue 的续跑。
    if (i >= COUNT.issues) task.issueId = `iss_${tasks[i - COUNT.issues + 40].id}`
    tasks.push(task)
  }
  const tasksFile = path.join(tasksDir, 'tasks.json')
  const ordered = [...tasks].sort((a, b) => b.createdAt - a.createdAt)
  // migrated：diff 已移出索引的稳态；默认是升级前的内联形态，头几次写入会带上迁移开销。
  fs.writeFileSync(tasksFile, JSON.stringify(migrated
    ? { schemaVersion: 1, gitDiffRefs: 1, tasks: ordered.map((task) => detachDiff(tasksDir, task)) }
    : { schemaVersion: 1, tasks: ordered }))

  /* ---- Issue / Run / 评论：与投影规则对齐，启动时不需要大改写 ---- */
  const issueStatus = { done: 'in_review', failed: 'blocked', cancelled: 'cancelled', queued: 'todo' }
  const runStatus = { done: 'completed', failed: 'error', cancelled: 'cancelled', queued: 'running' }
  const byIssue = new Map()
  for (const task of tasks) {
    const key = task.issueId ?? `iss_${task.id}`
    const current = byIssue.get(key)
    if (!current || task.createdAt >= current.createdAt) byIssue.set(key, task)
  }
  const issues = []
  let number = 1
  for (const [issueId, task] of byIssue) {
    issues.push({
      id: issueId, identifier: `YOU-${number++}`, title: task.title, description: task.prompt, status: issueStatus[task.status],
      priority: 'none', labels: [], position: task.createdAt, createdBy: 'user', createdAt: task.createdAt,
      updatedAt: task.endedAt ?? task.createdAt, taskId: task.id
    })
  }
  const runs = []
  const comments = []
  const report = (task, issueId) => {
    if (task.status !== 'done' && task.status !== 'failed') return
    comments.push({
      id: `com_report_${task.id}`, issueId, author: { type: 'agent', id: task.backend },
      content: task.status === 'done' ? task.result.trim() : `Agent execution error: ${task.error}`,
      reactions: [], runId: task.runId, createdAt: task.endedAt
    })
  }
  for (const task of tasks) {
    const issueId = task.issueId ?? `iss_${task.id}`
    if (task.status !== 'queued') {
      runs.push({
        id: task.runId, issueId, taskId: task.id, trigger: task.trigger, prompt: task.prompt, status: runStatus[task.status],
        startedAt: task.startedAt, finishedAt: task.endedAt, durationMs: 30_000, usage: task.usage, transcriptEventCount: task.eventCount
      })
    }
    report(task, issueId)
  }
  for (let i = 0; runs.length < COUNT.runs; i++) {
    const task = tasks[i % tasks.length]
    runs.push({
      id: `run_${task.id}_prev${i}`, issueId: task.issueId ?? `iss_${task.id}`, taskId: task.id, trigger: 'assignment',
      prompt: task.prompt, status: 'completed', startedAt: task.createdAt - 60_000, finishedAt: task.createdAt - 30_000,
      durationMs: 30_000, transcriptEventCount: 12
    })
  }
  const issuesFile = path.join(userDataDir, 'issues', 'index.json')
  const baseSize = Buffer.byteLength(JSON.stringify({ issues, runs, comments }))
  const extraComments = COUNT.comments - comments.length
  const extraBytes = Math.max(200, Math.floor((14 * MB - baseSize) / extraComments) - 200)
  for (let i = 0; i < extraComments; i++) {
    // 大任务的 Issue 各带 20 条评论，其余均匀散布。
    const issue = i < 20 ? issues.find((item) => item.taskId === TASK_A) : i < 40 ? issues.find((item) => item.taskId === TASK_B) : issues[i % issues.length]
    comments.push({
      id: `com_note_${i}`, issueId: issue.id, author: { type: i % 3 ? 'agent' : 'user', id: i % 3 ? 'claude' : 'user' },
      content: textOfSize(extraBytes, `note-${i}`), reactions: [], createdAt: issue.createdAt + i
    })
  }
  fs.writeFileSync(issuesFile, JSON.stringify({ issues, runs, comments, nextIdentifier: number }))

  const mb = (bytes) => Number((bytes / MB).toFixed(1))
  return {
    tasks: tasks.length,
    tasksWithDiff: Math.min(COUNT.diffs, tasks.length),
    diffMB: mb(diffBytes),
    tasksJsonMB: mb(fs.statSync(tasksFile).size),
    issuesJsonMB: mb(fs.statSync(issuesFile).size),
    issues: issues.length,
    runs: runs.length,
    comments: comments.length,
    logsMB: mb(logBytes),
    logsMBRealUser: 200,
    maxLogMB: 8,
    taskALogMB: mb(fs.statSync(path.join(tasksDir, TASK_A, 'events.jsonl')).size),
    taskBLogMB: mb(fs.statSync(path.join(tasksDir, TASK_B, 'events.jsonl')).size),
    taskAEvents: tasks[0].eventCount,
    taskBEvents: tasks[1].eventCount,
    todayTasks: COUNT.today
  }
}
