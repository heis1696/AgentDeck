// 团队会议 v3 冒烟夹具：真实 MeetingController + 真实 MeetingStore + 真实 TaskStore，成员发言由脚本模拟。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '../..')

export async function createRoomKit(prefix) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const bundle = async (source, name) => {
    const outfile = path.join(temporary, `${name}.cjs`)
    await build({ entryPoints: [path.join(root, source)], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'], logLevel: 'silent' })
    return import(pathToFileURL(outfile).href)
  }
  const [{ MeetingController }, { MeetingStore }, { TaskStore }, { TaskService }, shared] = await Promise.all([
    bundle('src/main/meeting-controller.ts', 'controller'), bundle('src/main/meeting-store.ts', 'meetings'),
    bundle('src/main/store.ts', 'tasks'), bundle('src/main/task-service.ts', 'service'),
    bundle('src/shared/meeting-room.ts', 'shared-room')
  ])

  let failures = 0
  let total = 0
  const check = (condition, label) => {
    total++
    console.log(`  ${condition ? 'OK' : 'FAIL'} ${label}`)
    if (!condition) { failures++; process.exitCode = 1 }
  }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const until = async (predicate, label, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`waitFor timeout: ${label}`)
      await sleep(2)
    }
  }
  const defer = () => {
    let resolve
    const promise = new Promise((done) => { resolve = done })
    return { promise, resolve }
  }

  const ALL_AGENTS = [
    { id: 'ag_a', name: '阿尔法大小姐', backend: 'fake', role: '队长' },
    { id: 'ag_b', name: '贝塔老师', backend: 'fake', role: '队长' },
    { id: 'ag_c', name: 'Gamma基米', backend: 'fake', role: '队长' },
    { id: 'ag_d', name: '德尔塔', backend: 'fake', role: '工程师' },
    { id: 'ag_e', name: '艾普西龙', backend: 'fake', role: '工程师' },
    { id: 'ag_dsh', name: 'Harness', backend: 'dsh', role: '工程师' }
  ]

  /** 提示里的段标题 → { kind, n } */
  const sectionOf = (prompt) => {
    const title = /【系统·会议·(?:点子会|评审会)·(.+?)】/.exec(prompt)?.[1]
    if (title === '先问你') return { kind: 'questions', n: 1 }
    if (title === '确认审的是什么') return { kind: 'scope', n: 1 }
    if (title === '第一轮') return { kind: 'first', n: 1 }
    const lap = /^第 (\d+) 圈$/.exec(title ?? '')
    if (lap) return { kind: 'lap', n: Number(lap[1]) }
    return { kind: 'final', n: 1 }
  }

  const speech = (text, data = { ops: [] }) => `${text}\n<meeting-data>${JSON.stringify(data)}</meeting-data>`
  const defaultRespond = (call) => call.section.kind === 'questions'
    ? speech(`我想先问清楚。`, { question: `${call.agentId} 想知道给谁玩？` })
    : speech(`${call.agentId} 第 ${call.index} 次发言：没有补充。`)

  function fixture(options = {}) {
    const directory = fs.mkdtempSync(path.join(temporary, 'data-'))
    const tasks = new TaskStore(directory)
    const service = new TaskService({ store: tasks })
    const state = {
      directory, tasks, service,
      agents: ALL_AGENTS.map((agent) => ({ ...agent })),
      calls: [], cancelled: [], released: [], comments: [], saved: [], dialogs: [], deleted: [],
      pendingByTask: new Map(), maxInFlight: 0, inFlight: 0,
      respond: options.respond ?? defaultRespond,
      workdir: options.workdir ?? '',
      chosenPath: undefined
    }
    const memberTask = (agentId, meetingId) => tasks.list().find((task) => task.officeAgentId === agentId && task.meetingId === meetingId && task.meetingTaskRole === 'member') ?? null
    const offices = {
      get: (agentId, meetingId) => memberTask(agentId, meetingId),
      invalidateSession(agentId, meetingId) {
        const task = memberTask(agentId, meetingId)
        return task ? tasks.update(task.id, { sessionId: undefined }) : null
      },
      async followUp(agentId, prompt, opts) {
        const member = memberTask(agentId, opts.meetingId) ?? service.createTask({
          title: `${agentId} member`, prompt: 'office', workdir: opts.workdir, agentId, officeAgentId: agentId,
          suppressIssue: true, meetingId: opts.meetingId, meetingTaskRole: 'member'
        })
        const sessionId = member.sessionId ?? `session_${member.id}`
        tasks.update(member.id, { status: 'running', sessionId })
        const call = { agentId, prompt, opts, taskId: member.id, section: sectionOf(prompt), index: state.calls.filter((item) => item.agentId === agentId).length + 1 }
        state.calls.push(call)
        state.inFlight++
        state.maxInFlight = Math.max(state.maxInFlight, state.inFlight)
        opts.onExecution?.({ taskId: member.id, runId: `run_${state.calls.length}`, turnId: `exec_${state.calls.length}` })
        const stopped = defer()
        state.pendingByTask.set(member.id, stopped)
        try {
          const output = await Promise.race([Promise.resolve().then(() => state.respond(call)), stopped.promise])
          const current = tasks.get(member.id)
          if (current?.status === 'running') tasks.update(member.id, { status: 'done' })
          if (output && typeof output === 'object') return { ...output, taskId: member.id }
          return { ok: true, finalText: output, taskId: member.id }
        } finally {
          state.inFlight--
          state.pendingByTask.delete(member.id)
        }
      }
    }
    const controllerOptions = {
      offices,
      getAgents: () => state.agents,
      taskStore: tasks,
      issueExists: () => true,
      getIssueTask: () => state.workdir ? { id: 'container', workdir: state.workdir, status: 'queued', prompt: '' } : undefined,
      addIssueComment: (issueId, content, authorId, meetingId, sourceTurnId) => state.comments.push({ issueId, content, authorId, meetingId, sourceTurnId }),
      async cancelTask(taskId) {
        state.cancelled.push(taskId)
        const task = tasks.get(taskId)
        if (task && (task.status === 'running' || task.status === 'queued')) tasks.update(taskId, { status: 'cancelled' })
        state.pendingByTask.get(taskId)?.resolve({ ok: false, error: 'cancelled by host' })
        return { ok: true }
      },
      async releaseSession(taskId) {
        state.released.push(taskId)
        return { ok: true }
      },
      async deleteTaskData(meeting, owned) {
        for (const task of owned) state.deleted.push(task.id)
        return { ok: true }
      },
      deleteMeetingComments: () => {},
      async showSaveDialog(defaultPath) {
        state.dialogs.push(defaultPath)
        return state.chosenPath === undefined ? path.join(directory, 'export.md') : state.chosenPath
      },
      async writeFile(file, content) {
        state.saved.push({ file, content })
      },
      stopTimeoutMs: 300,
      seatThrottleMs: 5,
      ...(options.quietMs ? { quietMs: options.quietMs } : {})
    }
    state.options = controllerOptions
    state.open = () => {
      state.store = new MeetingStore(directory)
      state.controller = new MeetingController({ ...controllerOptions, store: state.store })
      return state.controller
    }
    state.open()

    let issues = 0
    state.create = (input = {}) => state.controller.createRoom({
      issueId: `iss_${++issues}`,
      kind: 'idea',
      topic: '做一个联机肉鸽',
      participants: ['ag_a', 'ag_b', 'ag_c'].map((agentId) => ({ agentId })),
      ...input
    })
    state.get = (id) => state.controller.get(id)
    state.doc = (id) => state.controller.getDoc(id)
    state.turns = (id) => state.controller.readTurns(id, { limit: 500 }).turns
    state.speeches = (id) => state.turns(id).filter((turn) => turn.purpose === 'speech')
    state.seat = (id, agentId) => state.get(id).room.seats.find((item) => item.agentId === agentId)
    state.settle = async (id) => {
      await until(() => state.get(id).status !== 'active' && !state.controller.running.has(id), `meeting ${id} to stop (status=${state.get(id)?.status})`)
      return state.get(id)
    }
    state.act = async (id, action) => {
      const result = await state.controller.act(id, action)
      if (!result.ok) throw new Error(`act ${action.type} failed: ${result.error}`)
      return result
    }
    /** 操作并等到停下 */
    state.step = async (id, action) => {
      await state.act(id, action)
      return state.settle(id)
    }
    /** 开场一路走到第一次「聊完一圈」 */
    state.toTalk = async (input = {}) => {
      const meeting = await state.create(input)
      await state.controller.start(meeting.id)
      if (state.get(meeting.id).room.waiting === 'answers') await state.step(meeting.id, { type: 'skip_questions' })
      return meeting.id
    }
    return state
  }

  const finish = async (label) => {
    // 让在途的后台收尾落完再清目录
    await sleep(30)
    const resolved = path.resolve(temporary)
    if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith(prefix)) throw new Error('unsafe temporary cleanup path')
    try { fs.rmSync(resolved, { recursive: true, force: true }) } catch {}
    if (failures) {
      console.log(`\nFAIL ${label}: ${failures}/${total}`)
      process.exit(1)
    }
    console.log(`\nPASS ${label}: ${total} checks`)
    process.exit(0)
  }

  return { temporary, bundle, shared, MeetingController, MeetingStore, check, sleep, until, defer, speech, defaultRespond, sectionOf, fixture, finish }
}
