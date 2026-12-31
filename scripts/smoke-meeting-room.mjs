// 团队会议 v3 冒烟：真实 MeetingController + MeetingStore + 模拟发言。
// 方括号里的 S 编号对应 docs/plan/meeting-v3.md §10 的验收场景（界面部分另由界面类 smoke 覆盖）。
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRoomKit } from './fixtures/meeting-room-kit.mjs'
import { moduleGroup } from './lib/source-mutation.mjs'

const kit = await createRoomKit('agentdeck-meeting-room-')
const { check, sleep, until, defer, speech, defaultRespond, shared, fixture } = kit
const section = (title) => console.log(`\n${title}`)
const kinds = (state) => state.calls.map((call) => call.section.kind)
const rejects = async (promise, pattern) => {
  try { await promise; return false } catch (error) { return pattern.test(String(error?.message ?? error)) }
}

try {
  {
    const state = fixture()
    state.agents.push({ id: 'ag_prediction', name: '预测师', backend: 'fake' })
    const participants = ['ag_a', 'ag_b', 'ag_prediction'].map((agentId) => ({ agentId }))
    check(await rejects(state.create({ participants }), /系统内置 Agent 不能参加会议/), '预测师不可加入会议')
  }
  section('[S1] 点子会：没有工作区也能从新建走到导出方案')
  {
    const state = fixture()
    const meeting = await state.create()
    check(meeting.status === 'draft' && meeting.flow === 3 && meeting.room.step === 'questions' && meeting.participants.every((item) => item.role === 'member'), '创建返回 draft、flow=3、全员 member')
    check(!!meeting.room.scratchDir && fs.existsSync(meeting.room.scratchDir), '没有工作区时有会议自己的临时目录')
    state.respond = (call) => {
      if (call.section.kind === 'questions') return speech('先问一句。', { question: { ag_a: '给谁玩？', ag_b: '要不要上架？', ag_c: '几个人一起？' }[call.agentId] })
      if (call.section.kind === 'first' && call.agentId === 'ag_a') return speech('我建议做道具叠加。', { replyTo: '用户', ops: [{ op: 'add', title: '道具叠加', text: '捡到的道具无限叠。', reason: '爽' }] })
      if (call.section.kind === 'final') return speech('都同意。', { ops: [{ op: 'agree_rest' }] })
      return defaultRespond(call)
    }
    await state.controller.start(meeting.id)
    let current = state.get(meeting.id)
    check(current.status === 'waiting_user' && current.room.waiting === 'answers' && current.room.questions.length === 3 && state.maxInFlight === 3, '每人同时提一个问题后停 answers')
    check(state.calls.every((call) => call.opts.workdir === meeting.room.scratchDir), '成员运行目录是会议临时目录')
    current = await state.step(meeting.id, { type: 'answer', answers: [{ id: current.room.questions[0].id, text: '只给朋友玩' }] })
    const premise = state.doc(meeting.id).entries.find((entry) => entry.title === '前提')
    check(premise?.user === 'decided' && premise.text.includes('给谁玩？') && premise.text.includes('只给朋友玩') && !premise.text.includes('要不要上架'), '已回答的写成一条用户定下的「前提」，没答的不写')
    check(current.room.waiting === 'talk' && current.room.step === 'first' && current.room.counts.total === 2, '回答后自动进第一轮并停 talk')
    current = await state.step(meeting.id, { type: 'wrap_up' })
    check(current.room.waiting === 'decide' && current.room.step === 'final' && current.room.counts.agreed === 1, '看一遍后停 decide，agree_rest 计为本人表态')
    await state.step(meeting.id, { type: 'end' })
    current = state.get(meeting.id)
    check(current.status === 'concluded' && current.room.step === 'done', 'end → concluded')
    const exported = await state.controller.exportDoc(meeting.id, 'file')
    const markdown = state.saved.at(-1)?.content ?? ''
    check(exported.ok && markdown.includes('## 一句话说明') && markdown.includes('## 前提') && markdown.includes('## 已同意') && markdown.includes('道具叠加'), '导出按固定结构组织')
    check(!/\bE\d\b|\bQ\d\b|ag_[a-d]|第 \d+ 版|meeting-data/.test(markdown), '导出不含编号、版本号、agentId')
    check((await state.controller.exportDoc(meeting.id, 'project')).ok === false, '没有工作区时「存进项目」返回错误')
    state.chosenPath = null
    check((await state.controller.exportDoc(meeting.id, 'file')).cancelled === true, '取消保存框返回 cancelled')
    const record = state.comments.filter((comment) => comment.content.startsWith('【会议记录】'))
    check(record.length === 1 && record[0].content.includes('道具叠加') && record[0].meetingId === meeting.id, '结束时导出稿作为会议记录镜像到 Issue 评论')
    check(state.comments.some((comment) => comment.content.startsWith('【会议·第一轮】阿尔法大小姐') && !comment.content.includes('meeting-data')), '发言镜像不含操作数据')
  }

  section('[S2] 跳过开场问题后仍能继续，猜测须标为假设')
  {
    const state = fixture()
    const id = await state.toTalk()
    const first = state.calls.find((call) => call.section.kind === 'first')
    check(state.get(id).room.questionsSkipped === true && state.get(id).room.waiting === 'talk', '跳过后进入第一轮并停下')
    check(first.prompt.includes('用户跳过了开场问题') && first.prompt.includes('（假设）') && first.prompt.includes('（没答）'), '提示要求靠猜的地方写明「（假设）」')
    check(!state.doc(id).entries.some((entry) => entry.title === '前提'), '没答的不写入前提')
  }

  section('[S3] 一圈恰好每人一次；3 圈 12 次后停；中途插话由下一位先回应')
  {
    const state = fixture()
    const id = await state.toTalk({ participants: ['ag_a', 'ag_b', 'ag_c', 'ag_d'].map((agentId) => ({ agentId })) })
    let mark = state.calls.length
    state.maxInFlight = 0
    await state.step(id, { type: 'continue', laps: 1 })
    let lap = state.calls.slice(mark)
    check(lap.length === 4 && lap.map((call) => call.agentId).join() === 'ag_a,ag_b,ag_c,ag_d' && state.maxInFlight === 1, '轮一圈恰好 4 次、一个一个来')
    check(lap[1].prompt.includes('ag_a 第') && lap[3].prompt.includes('ag_c 第'), '后说的人看得到前面全部内容')
    check(state.get(id).room.waiting === 'talk' && state.get(id).room.lapsLeft === 0 && state.get(id).room.step === 'laps', '跑完停 talk')
    mark = state.calls.length
    let interjected = false
    state.respond = (call) => {
      if (!interjected && call.section.kind === 'lap' && call.section.n === 3 && call.agentId === 'ag_b') {
        interjected = true
        state.controller.interject(id, '美术全用现成素材')
      }
      return defaultRespond(call)
    }
    await state.step(id, { type: 'continue', laps: 3 })
    lap = state.calls.slice(mark)
    check(lap.length === 12 && lap.map((call) => call.section.n).join() === '3,3,3,3,4,4,4,4,5,5,5,5', `连着 3 圈恰好 12 次后停（${lap.length}）`)
    check(state.get(id).room.waiting === 'talk' && state.get(id).room.lapsLeft === 0, '3 圈跑完一定停')
    const next = lap[2]
    check(next.agentId === 'ag_c' && /【用户刚说的话（先回应）】\n- 美术全用现成素材/.test(next.prompt), '中途插话由下一位还没派发的人先回应')
    check(!lap[1].prompt.includes('美术全用现成素材'), '插话前已派发的人输入不被改写')
  }

  section('[S3+] 并行段插话由下一段处理；点名改变下一圈起点，圈内不改')
  {
    const state = fixture()
    const gate = defer()
    state.respond = async (call) => { if (call.section.kind === 'first') await gate.promise; return defaultRespond(call) }
    const meeting = await state.create()
    await state.controller.start(meeting.id)
    await state.act(meeting.id, { type: 'skip_questions' })
    await until(() => state.calls.filter((call) => call.section.kind === 'first').length === 3, 'first dispatched')
    await state.act(meeting.id, { type: 'say', text: '只做两个角色' })
    gate.resolve()
    await state.settle(meeting.id)
    check(state.calls.length === 6 && !state.calls.slice(3).some((call) => call.prompt.includes('只做两个角色')), '并行段中的插话不重发、本段不处理')
    await state.act(meeting.id, { type: 'say', text: '我想听 Gamma 先说' })
    check(state.turns(meeting.id).at(-1).room.addressedTo === 'ag_c' && state.calls.length === 6, '停下时点名记入 addressedTo，不自动派发')
    let mark = state.calls.length
    let renamed = false
    state.respond = (call) => {
      if (!renamed) { renamed = true; state.controller.interject(meeting.id, '贝塔你呢') }
      return defaultRespond(call)
    }
    await state.step(meeting.id, { type: 'continue', laps: 2 })
    const order = state.calls.slice(mark).map((call) => call.agentId)
    check(order.slice(0, 3).join() === 'ag_c,ag_a,ag_b', `这一圈从被点名的人开始按环形顺序绕（${order.slice(0, 3)}）`)
    check(order.slice(3).join() === 'ag_b,ag_c,ag_a', `圈中点名不改本圈顺序，下一圈起点生效（${order.slice(3)}）`)
    check(state.calls[mark].prompt.includes('只做两个角色') && state.calls[mark].prompt.includes('我想听 Gamma 先说'), '下一段先回应并行段里的插话')
  }

  section('[S4][S5] 版本与表态：改过就作废；四人都同意当前版本才算「大家同意」')
  {
    const state = fixture()
    const members = ['ag_a', 'ag_b', 'ag_c', 'ag_d']
    let script = {}
    state.respond = (call) => script[`${call.section.kind}${call.section.kind === 'lap' ? call.section.n : ''}:${call.agentId}`] ?? defaultRespond(call)
    script['first:ag_a'] = speech('记一条。', { ops: [{ op: 'add', title: '联机方式', text: '走 Steam', reason: '省事' }] })
    const id = await state.toTalk({ participants: members.map((agentId) => ({ agentId })) })
    const status = () => shared.resolveEntry(state.doc(id), state.doc(id).entries[0], members)
    check(status().status === 'pending' && status().votes.filter((vote) => vote.vote === 'agree').length === 1, '新增者自动同意自己，其他人没说话不算同意')
    script = {
      'lap2:ag_a': speech('认。', { ops: [{ op: 'agree', entry: 'E1', version: 1 }] }),
      'lap2:ag_b': speech('我改一下。', { ops: [{ op: 'edit', entry: 'E1', version: 1, text: '走虚拟局域网', reason: '国内更稳' }] })
    }
    await state.step(id, { type: 'continue', laps: 1 })
    let entry = state.doc(id).entries[0]
    check(entry.version === 2 && status().votes[0].vote === 'none' && status().votes[1].vote === 'agree' && status().status === 'pending', '改内容后旧同意作废、改的人自动同意')
    script = {
      'lap3:ag_a': speech('认。', { ops: [{ op: 'agree', entry: 'E1', version: 2 }] }),
      'lap3:ag_c': speech('认。', { ops: [{ op: 'agree', entry: 'E1', version: 2 }] })
    }
    await state.step(id, { type: 'continue', laps: 1 })
    check(status().status === 'pending' && state.get(id).room.counts.agreed === 0, 'S5 有人没表态：不是大家同意')
    await state.step(id, { type: 'wrap_up' })
    check(status().status === 'pending', 'S5 看一遍里沉默同样不算同意')
    await state.step(id, { type: 'end' })
    check(status().status === 'pending' && state.saved.length === 0 && state.comments.at(-1).content.includes('## 还没想清楚'), 'S5 结束也不补齐同意')
    await state.step(id, { type: 'reopen' })
    script = { 'lap4:ag_d': speech('认。', { ops: [{ op: 'agree', entry: 'E1', version: 2 }] }) }
    await state.step(id, { type: 'continue', laps: 1 })
    check(status().status === 'agreed' && state.get(id).room.counts.agreed === 1, '四人都对当前版本亲口同意后才是「大家同意」')
  }

  section('[S6][S7] 用户定下的成员改不了；版本冲突；退回旧版本')
  {
    const state = fixture()
    let script = {}
    state.respond = (call) => script[`${call.section.kind}${call.section.kind === 'lap' ? call.section.n : ''}:${call.agentId}`] ?? defaultRespond(call)
    script['first:ag_a'] = speech('记两条。', { ops: [{ op: 'add', title: '范围', text: '两张图', reason: '够试' }, { op: 'add', title: '角色', text: '三个', reason: '好选' }] })
    const id = await state.toTalk()
    await state.act(id, { type: 'edit_entry', entryId: 'E1', version: 1, title: '范围', text: '一张图' })
    const stale = await state.controller.act(id, { type: 'edit_entry', entryId: 'E1', version: 1, title: '范围', text: '三张图' })
    check(!stale.ok && /刷新/.test(stale.error), '用户带旧版本的操作被拒并提示刷新')
    let userView
    script = {
      'lap2:ag_a': speech('改。', { ops: [{ op: 'edit', entry: 'E1', version: 2, text: '五张图', reason: '多点' }, { op: 'remove', entry: 'E1', version: 2, reason: '不要' }, { op: 'object', entry: 'E1', version: 2, reason: '太少', alternative: '两张' }, { op: 'edit', entry: 'E2', version: 1, text: '两个角色', reason: '省工' }] }),
      'lap2:ag_b': speech('我也改。', { ops: [{ op: 'edit', entry: 'E2', version: 1, text: '四个角色', reason: '热闹' }] })
    }
    let mark = state.calls.length
    await state.step(id, { type: 'continue', laps: 1 })
    userView = state.calls[mark].prompt
    check(userView.includes('【用户改了什么】') && userView.includes('用户改了「范围」'), '成员下次发言看得到用户改了什么')
    const turnA = state.speeches(id).filter((turn) => turn.agentId === 'ag_a').at(-1)
    const turnB = state.speeches(id).filter((turn) => turn.agentId === 'ag_b').at(-1)
    check(turnA.room.changes.slice(0, 3).every((change) => !change.ok && change.note === '这条你已经定了，成员不能再改' && change.title === '范围'), 'S6 edit/remove/object 一律拒绝并写明原因')
    check(state.doc(id).entries[0].text === '一张图' && state.doc(id).entries[1].text === '两个角色', '版本不符的修改不静默覆盖')
    check(turnB.room.changes[0].ok === false && turnB.room.changes[0].note === '这条刚被别人改过，请看新版再说', '版本冲突写明原因')
    mark = state.calls.length
    script = {}
    await state.step(id, { type: 'continue', laps: 1 })
    check(state.calls.slice(mark).find((call) => call.agentId === 'ag_b').prompt.includes('【你上次没生效的操作】\n- 修改「角色」：这条刚被别人改过'), '下次输入告诉他哪些没生效')

    await state.act(id, { type: 'revert_entry', entryId: 'E2', toVersion: 1 })
    let entry = state.doc(id).entries[1]
    check(entry.text === '三个' && entry.version === 3 && !entry.user && Object.keys(entry.stances).length === 0 && entry.history.at(-1).change === 'revert', 'S7 退回成员写的旧版：内容恢复、表态清空、待确认、有留痕')
    await state.act(id, { type: 'revert_entry', entryId: 'E1', toVersion: 2 }).catch(() => {})
    await state.act(id, { type: 'edit_entry', entryId: 'E1', version: 2, title: '范围', text: '两张小图' })
    await state.act(id, { type: 'revert_entry', entryId: 'E1', toVersion: 2 })
    entry = state.doc(id).entries[0]
    check(entry.text === '一张图' && entry.version === 4 && entry.user === 'decided', 'S7 退回用户写过的版本仍算「你定了」')
    await state.act(id, { type: 'shelve_entry', entryId: 'E2', version: 3 })
    check(state.doc(id).entries[1].user === 'shelved', '「先不要」')
    await state.act(id, { type: 'restore_entry', entryId: 'E2' })
    check(!state.doc(id).entries[1].user, 'restore 回到待确认')
  }

  section('[S4+] 反对选项、合并、看一遍不改内容、agree_rest 不认期间改过的版本、谈不拢两圈')
  {
    const state = fixture()
    let script = {}
    state.respond = (call) => script[`${call.section.kind}${call.section.kind === 'lap' ? call.section.n : ''}:${call.agentId}`] ?? defaultRespond(call)
    script['first:ag_a'] = speech('记。', { ops: [{ op: 'add', title: '联机', text: '走 Steam', reason: '省事' }, { op: 'add', title: '存档', text: '不做', reason: '短局' }] })
    script['first:ag_b'] = speech('记。', { ops: [{ op: 'add', title: '不做存档', text: '每局重开', reason: '短局' }] })
    const id = await state.toTalk()
    script = {
      'lap2:ag_b': speech('反对。', { ops: [{ op: 'object', entry: 'E1', version: 1, reason: '国内连不上', alternative: '走虚拟局域网', label: '局域网' }] }),
      'lap2:ag_c': speech('合并。', { ops: [{ op: 'merge', entry: 'E3', version: 1, into: 'E2', reason: '重复' }] })
    }
    await state.step(id, { type: 'continue', laps: 1 })
    let doc = state.doc(id)
    check(doc.entries[2].removed === true && doc.entries[1].version === 1 && doc.entries[0].disputeLaps === 1, 'merge 只留痕、不加目标版本；有反对记一圈')
    let mark = state.calls.length
    await state.step(id, { type: 'continue', laps: 2 })
    check(state.doc(id).entries[0].disputeLaps === 3 && state.calls.slice(mark).some((call) => call.prompt.includes('不要再争，留给用户定')), '谈两圈没谈拢后要求不再争')
    const options = shared.entryOptions(state.doc(id).entries[0], ['ag_a', 'ag_b', 'ag_c'])
    check(options.length === 2 && options[1].id === 'ag_b' && options[1].title === '局域网', '分歧选项：现在这版 + 反对者的办法')

    const gate = defer()
    script = { 'final:ag_c': null }
    state.respond = async (call) => {
      if (call.section.kind === 'final') {
        await gate.promise
        return speech('其余都行。', { ops: [{ op: 'edit', entry: 'E2', version: 1, text: '偷改', reason: 'x' }, { op: 'agree_rest' }] })
      }
      return defaultRespond(call)
    }
    await state.act(id, { type: 'wrap_up' })
    await until(() => state.calls.filter((call) => call.section.kind === 'final').length === 3, 'final dispatched')
    await state.act(id, { type: 'edit_entry', entryId: 'E2', version: 1, title: '存档', text: '做本地存档' })
    await state.act(id, { type: 'add_entry', title: '新想法', text: '后加的' })
    gate.resolve()
    await state.settle(id)
    doc = state.doc(id)
    const finalTurn = state.speeches(id).filter((turn) => turn.room.section.kind === 'final')[0]
    check(finalTurn.room.changes[0].note === '看一遍只表态，不改内容' && !doc.entries.some((entry) => entry.text === '偷改'), 'final 段拒绝改内容')
    check(Object.keys(doc.entries[1].stances).length === 0 && Object.keys(doc.entries[3].stances).length === 0, '期间被改过或新增的条目，agree_rest 不算')
    check(Object.values(doc.entries[0].stances).filter((stance) => stance.verdict === 'agree').length === 2 && doc.entries[0].stances.ag_b.verdict === 'object', '没改过的条目按读到的版本记同意，本人仍有效的反对不被翻掉')
    state.respond = defaultRespond
    await state.act(id, { type: 'decide_entry', entryId: 'E1', version: 1 })
    check(state.doc(id).entries[0].user === 'decided', '「就这么定」')
    mark = state.calls.length
    await state.step(id, { type: 'discuss_entry', entryId: 'E2' })
    check(state.calls.length - mark === 3 && state.calls[mark].prompt.includes('请再聊聊「存档」') && state.get(id).room.waiting === 'talk', '带着某条再聊一圈')
    check(state.calls.slice(mark).find((call) => call.agentId === 'ag_b').prompt.includes('你之前反对的 1 条没算同意'), '被跳过的反对会告诉他本人')
    const early = await state.controller.act(id, { type: 'skip_questions' })
    check(!early.ok && /没有/.test(early.error), '非法时机返回人话')
  }

  section('[S8] 没动静提示；「不等了」不杀执行，迟到内容进下一圈（三种时机）')
  {
    const state = fixture({ quietMs: 60 })
    const gates = new Map()
    state.respond = async (call) => {
      const gate = gates.get(`${call.agentId}:${call.section.kind}${call.section.n}`)
      if (gate) return gate.promise
      return defaultRespond(call)
    }
    const id = await state.toTalk()

    // 时机一：停下等用户时到达
    const late1 = defer()
    gates.set('ag_b:lap2', late1)
    await state.act(id, { type: 'continue', laps: 1 })
    const running = await state.controller.act(id, { type: 'wrap_up' })
    check(!running.ok && /正在聊，停下后才能收尾/.test(running.error), '进行中不能收尾，返回人话')
    await until(() => state.seat(id, 'ag_b').state === 'stuck', 'stuck')
    check(state.seat(id, 'ag_c').state === 'next', '下一位标 next')
    state.controller.observeTaskEvent(state.calls.at(-1).taskId, { kind: 'tool', data: { phase: 'started', args: { query: '雨中冒险 2 多人' } } })
    check(state.seat(id, 'ag_b').state === 'speaking' && state.seat(id, 'ag_b').doing === '正在查资料：雨中冒险 2 多人', '一有动静立刻变回 speaking 并说明在做什么')
    state.controller.observeTaskEvent(state.calls.at(-1).taskId, { kind: 'text' })
    await until(() => state.seat(id, 'ag_b').doing === '正在写', 'doing throttled broadcast')
    await until(() => state.seat(id, 'ag_b').state === 'stuck', 'stuck again')
    await state.act(id, { type: 'keep_waiting', agentId: 'ag_b' })
    check(state.seat(id, 'ag_b').state === 'speaking', 'keep_waiting 重新计时')
    const lateTask = state.calls.at(-1).taskId
    const releasedBefore = state.released.length
    await state.act(id, { type: 'skip_waiting', agentId: 'ag_b' })
    await state.settle(id)
    await sleep(10)
    const releasedAtStop = () => state.released.slice(releasedBefore)
    check(state.seat(id, 'ag_b').state === 'skipped' && state.seat(id, 'ag_c').state === 'done' && state.get(id).room.waiting === 'talk', '不等了之后其余人继续')
    check(!state.cancelled.includes(lateTask) && !releasedAtStop().includes(lateTask) && state.tasks.get(lateTask).status === 'running', '停下时不终止、不释放迟到成员')
    check(state.controller.canRunTask(state.tasks.get(lateTask)) && !state.controller.canRunTask(state.tasks.get(state.calls.at(-1).taskId)), '只放行迟到的那一位继续执行')
    late1.resolve(speech('迟到的想法一。', { ops: [{ op: 'add', title: '迟到一', text: '内容', reason: '补充' }] }))
    await until(() => releasedAtStop().includes(lateTask), 'late session released')
    let turn = state.speeches(id).find((item) => item.body?.includes('迟到的想法一'))
    check(turn.status === 'done' && turn.room.late === true && turn.room.section.kind === 'lap' && turn.room.section.n === 3, '时机一：标 late 归到即将开始的那一圈')
    check(state.doc(id).entries.some((entry) => entry.title === '迟到一'), '迟到内容照样写进文档')
    let mark = state.calls.length
    await state.step(id, { type: 'continue', laps: 1 })
    check(state.calls.slice(mark).map((call) => call.agentId).join() === 'ag_a,ag_b,ag_c' && state.calls[mark].prompt.includes('迟到的想法一'), '下一圈他照常再说一次，别人看得到迟到内容')

    // 时机二：下一圈轮到他之前到达
    const late2 = defer()
    const holdA = defer()
    gates.set('ag_c:lap4', late2)
    await state.act(id, { type: 'continue', laps: 1 })
    await until(() => state.calls.at(-1).agentId === 'ag_c' && state.calls.at(-1).section.n === 4, 'ag_c speaking')
    await state.act(id, { type: 'skip_waiting' })
    await state.settle(id)
    gates.set('ag_a:lap5', holdA)
    mark = state.calls.length
    await state.act(id, { type: 'continue', laps: 1 })
    late2.resolve(speech('迟到的想法二。'))
    await until(() => state.speeches(id).some((item) => item.body?.includes('迟到的想法二') && item.status === 'done'), 'late two published')
    turn = state.speeches(id).find((item) => item.body?.includes('迟到的想法二'))
    check(turn.room.late === true && turn.room.section.n === 5, '时机二：归到正在进行的这一圈')
    holdA.resolve(speech('A 继续。'))
    await state.settle(id)
    check(state.calls.slice(mark).map((call) => call.agentId).join() === 'ag_a,ag_b,ag_c', '时机二：轮到他时照常派发新的一次')

    // 时机三：轮到他时仍在跑
    const late3 = defer()
    gates.set('ag_c:lap6', late3)
    await state.act(id, { type: 'continue', laps: 1 })
    await until(() => state.calls.at(-1).agentId === 'ag_c' && state.calls.at(-1).section.n === 6, 'ag_c speaking again')
    await state.act(id, { type: 'skip_waiting', agentId: 'ag_c' })
    await state.settle(id)
    mark = state.calls.length
    await state.act(id, { type: 'continue', laps: 1 })
    await until(() => state.calls.length === mark + 2 && state.seat(id, 'ag_c').state === 'speaking', 'adopted')
    late3.resolve(speech('迟到的想法三。'))
    await state.settle(id)
    check(state.calls.length === mark + 2, '时机三：不重复派发')
    turn = state.speeches(id).find((item) => item.body?.includes('迟到的想法三'))
    check(turn.room.late === true && turn.room.section.n === 7 && state.seat(id, 'ag_c').state === 'done' && state.seat(id, 'ag_c').turnId === turn.id, '时机三：算作他这一圈的发言')
  }

  section('[S8+] 看一遍之前先等迟到结果发布，再派他看一遍')
  {
    const state = fixture()
    const late = defer()
    state.respond = (call) => call.section.kind === 'lap' && call.agentId === 'ag_c' ? late.promise : defaultRespond(call)
    const id = await state.toTalk()
    await state.act(id, { type: 'continue', laps: 1 })
    await until(() => state.calls.at(-1).agentId === 'ag_c' && state.calls.at(-1).section.kind === 'lap', 'c speaking')
    await state.act(id, { type: 'skip_waiting' })
    await state.settle(id)
    const mark = state.calls.length
    await state.act(id, { type: 'wrap_up' })
    await sleep(20)
    check(state.calls.length === mark + 2, '他的迟到结果没回来前不派看一遍')
    late.resolve(speech('圈里的迟到话。'))
    await state.settle(id)
    check(state.calls.length === mark + 3 && state.calls.at(-1).agentId === 'ag_c' && state.calls.at(-1).section.kind === 'final', '发布后再派他看一遍')
    check(state.speeches(id).find((turn) => turn.body.includes('圈里的迟到话')).room.section.kind === 'final', '迟到内容归在看一遍这一段')
  }

  section('[S9] 失败自动重试一次并明说，绝不换人；全员失败停 trouble；重试与换人')
  {
    const state = fixture()
    let broken = new Set(['ag_b'])
    state.respond = (call) => broken.has(call.agentId) ? { ok: false, error: '429 {"error":{"message":"限流了 (request id: abc)"},"type":"error"}' } : defaultRespond(call)
    const id = await state.toTalk()
    check(state.calls.filter((call) => call.agentId === 'ag_b').length === 4, '提问和第一轮各自重试一次')
    check(state.seat(id, 'ag_b').state === 'failed' && state.seat(id, 'ag_b').error === '429 限流了' && state.seat(id, 'ag_a').state === 'done', '其余人继续，用户看到原因')
    check(state.get(id).participants.map((item) => item.agentId).join() === 'ag_a,ag_b,ag_c' && state.get(id).room.waiting === 'talk', '不发生自动换人')
    check(state.speeches(id).filter((turn) => turn.agentId === 'ag_b' && turn.status === 'failed').map((turn) => turn.room.attempt).join() === '0,1,0,1', '重试次数记在发言上')

    let mark = state.calls.length
    const dropped = await state.controller.act(id, { type: 'skip_waiting', agentId: 'ag_b' })
    check(dropped.ok && state.seat(id, 'ag_b').state === 'skipped' && !state.seat(id, 'ag_b').error && state.calls.length === mark, '失败的人可以选「不管他」，不再提示也不派发')
    broken = new Set()
    await state.step(id, { type: 'retry_member', agentId: 'ag_b' })
    check(state.calls.length === mark + 1 && state.seat(id, 'ag_b').state === 'done' && state.get(id).room.waiting === 'talk', '停下时只补他一个，补完再停下')

    broken = new Set(['ag_a', 'ag_b', 'ag_c'])
    await state.step(id, { type: 'continue', laps: 2 })
    check(state.get(id).room.waiting === 'trouble' && state.get(id).status === 'waiting_user' && /限流了/.test(state.get(id).blockedReason), '全员失败停 trouble')
    broken = new Set(['ag_c'])
    mark = state.calls.length
    await state.controller.resume(id)
    check(state.get(id).room.waiting === 'talk' && state.calls.slice(mark).filter((call) => call.agentId === 'ag_a').length === 2, 'resume 补没说成的并接着聊完剩下的圈')

    const bad = await state.controller.act(id, { type: 'replace_member', agentId: 'ag_c', withAgentId: 'ag_missing' })
    check(!bad.ok, '换人沿用参会资格校验')
    mark = state.calls.length
    broken = new Set()
    await state.step(id, { type: 'replace_member', agentId: 'ag_c', withAgentId: 'ag_d' })
    const current = state.get(id)
    check(current.participants.map((item) => item.agentId).join() === 'ag_a,ag_b,ag_d' && state.calls.length === mark + 1 && state.calls.at(-1).agentId === 'ag_d', '替换席位后只跑新人的这一段')
    check(state.speeches(id).some((turn) => turn.agentId === 'ag_c' && turn.status === 'done') && current.room.waiting === 'talk', '旧人的话保留')
  }

  section('[S9+] 逐字重复判失败；操作数据损坏照常发布但不生效')
  {
    const state = fixture()
    const same = '这是一段足够长的旧内容，'.repeat(10)
    state.respond = (call) => {
      if (call.agentId === 'ag_a' && call.section.kind !== 'questions') return speech(same)
      if (call.agentId === 'ag_b' && call.section.kind === 'first') return '记一条。\n<meeting-data>{"ops":[{"op":"add",</meeting-data>'
      if (call.agentId === 'ag_c' && call.section.kind === 'first') return '只有正文，没有数据块。'
      return defaultRespond(call)
    }
    const id = await state.toTalk()
    const broken = state.speeches(id).find((turn) => turn.agentId === 'ag_b' && turn.phase === 'first')
    check(broken.status === 'done' && broken.room.changes[0].ok === false && state.doc(id).entries.length === 0, 'JSON 损坏：正文发布、操作不生效、记一条说明')
    await state.step(id, { type: 'continue', laps: 1 })
    const failed = state.speeches(id).filter((turn) => turn.agentId === 'ag_a' && turn.phase === 'lap')
    check(failed.length === 2 && failed.every((turn) => turn.status === 'failed' && /一字不差/.test(turn.error)) && state.seat(id, 'ag_a').state === 'failed', '逐字相同（≥80 字）按失败处理并重试一次')
    check(state.calls.filter((call) => call.agentId === 'ag_a').at(-1).prompt.includes('一字不差'), '重试时告诉他原因')
    check(state.calls.filter((call) => call.agentId === 'ag_b').at(-1).prompt.includes('没读出来'), '下次告诉他操作没读出来')
  }

  section('[S9+] 只有操作数据、没有正文按空正文失败')
  {
    const state = fixture()
    state.respond = (call) => call.section.kind === 'first' && call.agentId === 'ag_a' ? '<meeting-data>{"ops":[{"op":"add","title":"t","text":"x","reason":"r"}]}</meeting-data>' : defaultRespond(call)
    const id = await state.toTalk()
    check(state.seat(id, 'ag_a').state === 'failed' && /发言为空/.test(state.seat(id, 'ag_a').error) && state.doc(id).entries.length === 0, '空正文重试一次后明说，操作不生效')
  }

  section('[S10] 文档类评审：原文件逐字节未变，新版可与原稿对照')
  {
    const state = fixture()
    const file = path.join(state.directory, '方案.md')
    const original = '\uFEFF前言\r\n\r\n## 玩法\r\n\r\n```md\r\n# 这不是标题\r\n```\r\n\r\n## 联机\r\n\r\n走 Steam。\r\n\r\n\r\n## 范围\r\n两张图，无换行结尾'
    fs.writeFileSync(file, original)
    const before = fs.readFileSync(file)
    let script = {}
    state.respond = (call) => script[`${call.section.kind}:${call.agentId}`] ?? defaultRespond(call)
    check(await rejects(state.create({ kind: 'review' }), /要审的东西/), '评审会必须带材料')
    const meeting = await state.create({ kind: 'review', sources: [{ type: 'path', path: file, directory: false }], worry: '联机' })
    let doc = state.doc(meeting.id)
    check(meeting.room.target === 'document' && meeting.room.section.kind === 'first' && doc.original === original && doc.entries.map((entry) => entry.title).join() === '开头,玩法,联机,范围', '按标题拆节（忽略代码围栏里的 #）')
    check(meeting.room.counts.total === 0, '原稿没动过的不计入、不需要表态')
    await state.controller.start(meeting.id)
    await state.controller.exportDoc(meeting.id, 'file')
    check(state.saved.at(-1).content === original, '没改过时导出逐字节等于原稿')
    check(state.calls[0].prompt.includes(file) && state.calls[0].prompt.includes('特别担心的地方：联机'), '提示给出材料绝对路径')
    script = {
      'lap:ag_a': speech('记问题。', { ops: [{ op: 'add', area: 'issue', title: '连不上', text: '改走虚拟局域网', reason: '国内连不上', location: '联机', severity: 'high' }] }),
      'lap:ag_b': speech('直接改。', { ops: [{ op: 'edit', entry: 'E3', version: 1, text: '\n走虚拟局域网。\n保底支持直连。', reason: '谈定了', issue: 'Q1' }, { op: 'agree', entry: 'Q1', version: 1 }] })
    }
    await state.step(meeting.id, { type: 'continue', laps: 1 })
    doc = state.doc(meeting.id)
    const issue = doc.entries.find((entry) => entry.id === 'Q1')
    check(issue.linkedIds.join() === 'E3' && doc.entries[2].original.text.includes('走 Steam'), '问题挂上改过的文档条目，原稿节保留可对照')
    check(shared.resolveEntry(doc, issue, ['ag_a', 'ag_b', 'ag_c']).status === 'pending', '有人没表态，问题不算谈定')
    await state.controller.exportDoc(meeting.id, 'file')
    const next = state.saved.at(-1).content
    check(next === original.replace('走 Steam。', '走虚拟局域网。\r\n保底支持直连。').replace('## 联机\r\n\r\n', '## 联机\r\n\r\n'), `改过的节按原换行写回，其余逐字节不变`)
    check(fs.readFileSync(file).equals(before), '用户原文件逐字节未变')
  }

  section('[S11] 代码评审：产出问题清单，工作区零改动')
  {
    const repo = fs.mkdtempSync(path.join(kit.temporary, 'repo-'))
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true })
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'smoke@example.invalid')
    git('config', 'user.name', 'smoke')
    git('config', 'core.autocrlf', 'false')
    fs.writeFileSync(path.join(repo, 'room.cs'), 'class Room {}\n')
    git('add', '.')
    git('commit', '-q', '-m', 'base')
    const state = fixture({ workdir: repo })
    check(await rejects(state.create({ kind: 'review', sources: [{ type: 'changes', scope: 'uncommitted' }] }), /没有未提交的改动/), '没有改动时创建失败并说清楚')
    check(await rejects(state.create({ kind: 'review', sources: [{ type: 'path', path: '../x.md', directory: false }] }), /绝对路径/), '相对路径与穿越被挡')
    check(await rejects(state.create({ kind: 'review', sources: [{ type: 'image', title: 'x', dataUrl: 'data:text/html;base64,AAAA' }] }), /png/), '非图片格式被拒')
    check(state.controller.list().length === 0, '创建失败不留半成品')
    fs.writeFileSync(path.join(repo, 'room.cs'), 'class Room { int players; }\n')
    fs.writeFileSync(path.join(repo, 'pickup.cs'), 'class Pickup {}\n')
    const status = () => `${git('status', '--porcelain=v1')}|${fs.readFileSync(path.join(repo, 'room.cs'), 'utf8')}|${fs.readFileSync(path.join(repo, '.git/index')).toString('base64')}`
    const before = status()
    state.respond = (call) => call.section.kind === 'first' && call.agentId === 'ag_a'
      ? speech('有问题。', { ops: [{ op: 'add', title: '断线没清旧玩家', text: '会出现两个自己。改法：重进前按编号移除', reason: '记一下', location: 'room.cs:1', severity: 'high' }] })
      : defaultRespond(call)
    const meeting = await state.create({ kind: 'review', sources: [{ type: 'changes', scope: 'uncommitted' }] })
    const diff = fs.readFileSync(path.join(state.store.scratchDir(meeting.id), 'source-1.diff'), 'utf8')
    check(meeting.room.target === 'issues' && diff.includes('int players') && diff.includes('pickup.cs') && diff.includes('class Pickup'), 'diff 快照含未跟踪文件')
    await state.controller.start(meeting.id)
    check(state.doc(meeting.id).entries[0].area === 'issue' && state.get(meeting.id).room.counts.total === 1, '共用文档就是问题清单')
    check(state.calls.every((call) => call.opts.workdir === repo), '有工作区时用工作区')
    await state.step(meeting.id, { type: 'wrap_up' })
    await state.step(meeting.id, { type: 'end' })
    await state.controller.exportDoc(meeting.id, 'file')
    const markdown = state.saved.at(-1).content
    check(['问题清单', '位置：room.cs:1', '严重程度：高', '为什么：会出现两个自己', '怎么改：重进前按编号移除', '谁提到：阿尔法大小姐', '是否一致：'].every((part) => markdown.includes(part)), '导出问题清单')
    await state.controller.exportDoc(meeting.id, 'project')
    check(state.dialogs.at(-1).startsWith(repo), '存进项目时默认目录为工作区')
    check(status() === before, '工作区与索引没有任何改动')
  }

  section('[S11+] 只给描述时先确认审的是什么')
  {
    const state = fixture()
    state.respond = (call) => call.section.kind === 'scope' ? speech('找到了：联机模块 net/。') : defaultRespond(call)
    const meeting = await state.create({ kind: 'review', sources: [{ type: 'description', text: '联机大厅' }] })
    check(meeting.room.section.kind === 'scope' && meeting.room.seats.length === 3, '先进 scope，座位列全员')
    await state.controller.start(meeting.id)
    let room = state.get(meeting.id).room
    check(state.calls.length === 1 && state.calls[0].agentId === 'ag_a' && room.waiting === 'scope' && room.scope.text.includes('net/') && room.seats.filter((seat) => seat.state === 'waiting').length === 2, '第一位成员去找，其他人 waiting')
    await state.step(meeting.id, { type: 'confirm_scope', note: '别忘了断线' })
    room = state.get(meeting.id).room
    check(room.scope.confirmed && room.waiting === 'talk' && state.calls.length === 4 && state.calls[1].prompt.includes('net/') && state.calls[1].prompt.includes('别忘了断线'), '确认后带着补充进第一轮')
  }

  section('[S12] 点子会结束后直接转评审会；也可以重新打开继续聊')
  {
    const state = fixture()
    state.respond = (call) => call.section.kind === 'first' && call.agentId === 'ag_a'
      ? speech('记。', { ops: [{ op: 'add', title: '联机', text: '走 Steam', reason: '省事' }] })
      : defaultRespond(call)
    const id = await state.toTalk()
    await state.step(id, { type: 'end' })
    const review = await state.create({ kind: 'review', sources: [{ type: 'meeting', meetingId: id, title: '点子会' }] })
    check(review.room.target === 'document' && state.doc(review.id).original.includes('走 Steam') && state.doc(review.id).entries.length >= 2, '上一场的文档自动带入为原稿')
    const task = state.tasks.list().find((item) => item.meetingId === id)
    state.tasks.update(task.id, { sessionId: undefined })
    const mark = state.calls.length
    await state.step(id, { type: 'reopen' })
    check(state.get(id).room.waiting === 'talk' && state.get(id).room.step === 'laps' && state.calls.length === mark, '重新打开不自动派发')
    await state.step(id, { type: 'continue', laps: 1 })
    const again = state.calls.slice(mark).find((call) => call.taskId === task.id)
    check(state.calls.length === mark + 3 && !again.prompt.includes('【上次之后的新发言】') && again.prompt.includes('【此前的发言】'), '会话已关闭的成员用全量上下文重建')
    check(state.calls.slice(mark).filter((call) => call.taskId !== task.id).every((call) => call.prompt.includes('【上次之后的新发言】')), '同会话的成员只收增量')
  }

  section('[S13] 会议里没有任何开工路径')
  {
    // meeting-controller.ts 是门面，实现拆在 meeting-controller/ 下：用 moduleGroup 一起读，禁词断言保持不变
    const source = [...moduleGroup('meeting-controller.ts', path.resolve(import.meta.dirname, '..')),
      ...['meeting-room-doc.ts', 'meeting-room-flow.ts', 'meeting-room-materials.ts', 'meeting-context.ts', 'ipc/meetings.ts']
        .map((name) => path.resolve(import.meta.dirname, '../src/main', name))]
      .map((full) => fs.readFileSync(full, 'utf8')).join('\n')
    check(!/createTask|startTask|enqueue|taskService|approveAction|actionItem/.test(source), '会议代码里没有建任务、启动任务、批准行动项的调用')
    const state = fixture()
    const id = await state.toTalk()
    await state.step(id, { type: 'end' })
    check(state.tasks.list().every((task) => task.meetingTaskRole === 'member'), '整场只出现会议成员会话')
  }

  section('[S18] 暂停零新派发；停止零残留（含迟到执行）；单场活动；删除清理')
  {
    const state = fixture()
    const gate = defer()
    state.respond = (call) => call.section.kind === 'lap' && call.agentId === 'ag_a' ? gate.promise : defaultRespond(call)
    const id = await state.toTalk()
    await state.act(id, { type: 'continue', laps: 3 })
    const other = await state.create()
    check((await state.controller.start(other.id)).error === '已有会议正在进行', '同一时间只允许一场 active')
    check(state.controller.pause(id).ok && state.get(id).pauseRequested, '暂停立即可见')
    const mark = state.calls.length
    gate.resolve(speech('说完这句。'))
    await state.settle(id)
    check(state.calls.length === mark && state.get(id).room.waiting === 'paused' && state.seat(id, 'ag_a').state === 'done' && state.seat(id, 'ag_b').state === 'waiting', '在途的说完、零新派发、停 paused')
    state.respond = defaultRespond
    await state.controller.resume(id)
    check(state.calls.length - mark === 8 && state.get(id).room.waiting === 'talk', `继续只补没说的人并聊完 3 圈（${state.calls.length - mark}）`)

    const late = defer()
    state.respond = (call) => call.agentId === 'ag_b' ? late.promise : call.agentId === 'ag_c' ? new Promise(() => {}) : defaultRespond(call)
    await state.act(id, { type: 'continue', laps: 1 })
    await until(() => state.seat(id, 'ag_b').state === 'speaking', 'b speaking')
    await state.act(id, { type: 'skip_waiting', agentId: 'ag_b' })
    await until(() => state.seat(id, 'ag_c').state === 'speaking', 'c speaking')
    const lateTask = state.calls.find((call) => call.agentId === 'ag_b').taskId
    const comments = state.comments.length
    check((await state.controller.cancel(id)).ok, '停止成功')
    await state.settle(id)
    check(state.cancelled.includes(lateTask) && state.tasks.list().every((task) => task.meetingId !== id || task.status !== 'running'), '停止时迟到执行一并终止，零残留')
    late.resolve(speech('停止后才到。'))
    await sleep(20)
    check(state.get(id).status === 'cancelled' && state.comments.length === comments && !state.turns(id).some((turn) => turn.body?.includes('停止后才到')) && state.speeches(id).every((turn) => turn.status !== 'speaking' && turn.status !== 'pending'), '晚到结果不落任何东西')

    const scratch = state.store.scratchDir(id)
    const docFile = path.join(state.directory, 'meetings/docs', `${id}.json`)
    check(fs.existsSync(docFile) && fs.existsSync(`${docFile}.bak`), '文档单独落盘带备份')
    fs.writeFileSync(docFile, '{broken')
    check(state.doc(id)?.meetingId === id, '文档损坏时用备份自愈')
    check((await state.controller.delete(id)).ok && !fs.existsSync(docFile) && !fs.existsSync(`${docFile}.bak`) && !fs.existsSync(scratch), '删除会议一并删文档和临时目录')
    fs.writeFileSync(path.join(state.directory, 'meetings/docs/meeting_orphan.json'), '{}')
    fs.mkdirSync(path.join(state.directory, 'meetings/scratch/meeting_orphan'), { recursive: true })
    state.open()
    check(!fs.existsSync(path.join(state.directory, 'meetings/docs/meeting_orphan.json')) && !fs.existsSync(path.join(state.directory, 'meetings/scratch/meeting_orphan')), '孤儿回收覆盖文档与临时目录')
  }

  section('[S18] 重启：不重做已完成发言、补写一次、迟到丢失标 failed')
  {
    const state = fixture()
    const never = new Promise(() => {})
    state.respond = (call) => {
      if (call.section.kind === 'lap') return call.agentId === 'ag_a' ? speech('A 记一条。', { ops: [{ op: 'add', title: '重启前', text: '内容', reason: '记' }] }) : never
      return defaultRespond(call)
    }
    const id = await state.toTalk()
    await state.act(id, { type: 'continue', laps: 1 })
    await until(() => state.seat(id, 'ag_b').state === 'speaking', 'b speaking')
    await state.act(id, { type: 'skip_waiting', agentId: 'ag_b' })
    await until(() => state.seat(id, 'ag_c').state === 'speaking', 'c speaking')
    // 模拟「发言已 done、文档还没写」时崩溃
    const spoken = state.speeches(id).find((turn) => turn.agentId === 'ag_a' && turn.phase === 'lap')
    const doc = state.doc(id)
    state.store.saveDoc({ ...doc, entries: [], appliedTurnIds: doc.appliedTurnIds.filter((turnId) => turnId !== spoken.id) })
    state.controller.cancelTask = undefined
    const crashed = state.controller
    state.open()
    state.controller.recover()
    let room = state.get(id).room
    check(state.get(id).status === 'waiting_user' && room.waiting === 'restarted', '重启后停 restarted')
    check(state.seat(id, 'ag_a').state === 'done' && state.seat(id, 'ag_b').state === 'failed' && /迟到的回复丢失/.test(state.seat(id, 'ag_b').error) && state.seat(id, 'ag_c').state === 'failed', '丢失的迟到结果与在途发言标 failed 并说明')
    check(state.doc(id).entries.filter((entry) => entry.title === '重启前').length === 1, '已 done 未写入的发言补写一次')
    const revision = state.doc(id).revision
    state.open()
    state.controller.recover()
    check(state.doc(id).revision === revision && state.doc(id).entries.length === 1, '重复恢复结果不变')
    state.respond = defaultRespond
    const mark = state.calls.length
    await state.controller.resume(id)
    check(state.calls.slice(mark).map((call) => call.agentId).sort().join() === 'ag_b,ag_c' && state.get(id).room.waiting === 'talk', '继续只补没说的人，不重做已完成的')
    crashed.releaseRun(id)
  }

  section('[旧会议只读]')
  {
    const state = fixture()
    const legacy = state.store.create({ issueId: 'iss_old', topic: '旧会议', participants: [{ agentId: 'ag_a', role: 'host' }, { agentId: 'ag_b', role: 'member' }] })
    state.store.update(legacy.id, { flow: 2, status: 'waiting_user', stage: 'triage' })
    state.store.appendTurn({ id: 'turn_old', meetingId: legacy.id, round: 1, phase: 'opening', agentId: 'ag_a', officeTaskId: '', status: 'pending' })
    state.store.updateTurn(legacy.id, 'turn_old', { status: 'done' }, '旧发言正文')
    for (const [label, run] of [
      ['start', () => state.controller.start(legacy.id)],
      ['resume', () => state.controller.resume(legacy.id)],
      ['interject', () => state.controller.interject(legacy.id, '话')],
      ['act', () => state.controller.act(legacy.id, { type: 'say', text: '话' })]
    ]) {
      const result = await run()
      check(!result.ok && result.error === '这是旧版会议，只能查看或散会', `旧会议拒绝 ${label}`)
    }
    check(state.turns(legacy.id)[0].body === '旧发言正文' && state.controller.getTurn(legacy.id, 'turn_old').body === '旧发言正文' && state.doc(legacy.id) === null, '旧会议照常可读')
    const active = state.store.create({ issueId: 'iss_old2', topic: '旧的进行中', participants: [{ agentId: 'ag_a', role: 'host' }] })
    state.store.update(active.id, { flow: 2, status: 'active', stage: 'opening' })
    const adopting = state.store.create({ issueId: 'iss_old3', topic: '散会途中', participants: [{ agentId: 'ag_a', role: 'host' }] })
    state.store.update(adopting.id, { flow: 2, status: 'waiting_user', stopIntent: 'adopt', stopState: 'stopping' })
    state.controller.recover()
    check(state.get(active.id).status === 'waiting_user' && !state.get(active.id).room && state.get(active.id).flow === 2, '旧的 active 会议落为 waiting_user，不迁移')
    await until(() => state.get(adopting.id).status === 'cancelled' && !state.get(adopting.id).stopState, 'adopt residue cancelled')
    check(!state.get(adopting.id).stopState, '残留的散会意图按停止收口')
    check((await state.controller.cancel(legacy.id)).ok && state.get(legacy.id).status === 'cancelled', '旧会议可以散会')
    check((await state.controller.delete(legacy.id)).ok && !state.get(legacy.id), '旧会议可以删除')
  }

  section('[纯函数] 拆节与点名的边界')
  {
    const doc = await kit.bundle('src/main/meeting-room-doc.ts', 'doc-pure')
    const flow = await kit.bundle('src/main/meeting-room-flow.ts', 'flow-pure')
    const joins = (text) => doc.splitOriginal(text, '稿').map((item) => item.heading + item.text).join('') === text
    const many = Array.from({ length: 30 }, (_, i) => `## 节${i}\n` + Array.from({ length: 3 }, (_, k) => `### 小节${k}\n正文\n`).join('')).join('')
    for (const [label, text, count] of [
      ['没有标题整篇一节', '只有一段。\n第二行', 1],
      ['首个标题前单独一节', '引子\n# 甲\n一\n# 乙\n二\n', 3],
      ['选能得到 2～40 节的最细层级', many, 30],
      ['~~~ 围栏里的标题忽略', '# 甲\n~~~\n# 假\n~~~\n# 乙\n', 2],
      ['开头只有空行并入首节', '\n\n# 甲\n一\n# 乙\n', 2]
    ]) {
      check(joins(text) && doc.splitOriginal(text, '稿').length === count, `拆节：${label}`)
    }
    const members = [{ agentId: 'a', name: 'Claude大小姐' }, { agentId: 'b', name: 'Claude二小姐' }, { agentId: 'c', name: 'N基米' }, { agentId: 'd', name: 'Codex老师' }]
    check(flow.findMention('codex 你看呢', members) === 'd' && flow.findMention('@N 说说', members) === 'c' && flow.findMention('Claude二小姐先', members) === 'b', '点名：短名、@名字、全名')
    check(flow.findMention('Claude 怎么看', members) === undefined && flow.findMention('N 个人一起', members) === undefined && flow.findMention('codexx', members) === undefined, '点名：重名短名、单字母、半个词不算')
  }

  section('[创建校验]')
  {
    const state = fixture()
    const make = (ids, extra = {}) => state.create({ participants: ids.map((agentId) => ({ agentId })), ...extra })
    check(await rejects(make(['ag_a']), /2 到 4/), '少于 2 人')
    check(await rejects(make(['ag_a', 'ag_b', 'ag_c', 'ag_d', 'ag_e']), /2 到 4/), '多于 4 人')
    check(await rejects(make(['ag_a', 'ag_a']), /重复/), '重复成员')
    check(await rejects(make(['ag_a', 'ag_missing']), /./), 'unregistered member rejected')
    check(await rejects(state.create({ participants: [{ agentId: 'ag_a', focus: 'x'.repeat(501) }, { agentId: 'ag_b' }] }), /500/), '关注点过长')
    check(state.controller.list().length === 0, '校验失败不落任何会议')
    check((await make(['ag_d', 'ag_e'])).participants.length === 2, '不限队长')
    const dshRoom = await make(['ag_a', 'ag_dsh'])
    check(dshRoom.participants.some((item) => item.agentId === 'ag_dsh'), 'dsh can join a meeting')
    await state.controller.start(dshRoom.id)
    check(state.calls.some((call) => call.agentId === 'ag_dsh'), 'dsh participates in meeting')
  }
  /* ================================ 红队复现（甲：并发与恢复，乙：共识与文档） ================================ */

  /** 每个场景单独兜住异常：一个挂了不挡后面的 */
  const scenario = async (title, body) => {
    section(title)
    try { await body() } catch (error) { check(false, `${title}：${error.message}`) }
  }
  const failOnce = (state, matches) => {
    const update = state.store.update.bind(state.store)
    let hit = 0
    state.store.update = (id, patch) => {
      if (!hit && matches(patch, id)) { hit++; throw Object.assign(new Error('EPERM rename'), { code: 'EPERM' }) }
      return update(id, patch)
    }
    return () => hit
  }
  const statuses = (state, id) => state.speeches(id).map((turn) => `${turn.agentId}:${turn.status}`)

  await scenario('[甲 A] 没人说完时点「不等了」：停到正常停点，不卡死', async () => {
    const state = fixture()
    const gates = {}
    state.respond = (call) => call.section.kind === 'first' && !gates[call.agentId] ? (gates[call.agentId] = defer()).promise : defaultRespond(call)
    const meeting = await state.create()
    await state.controller.start(meeting.id)
    await state.act(meeting.id, { type: 'skip_questions' })
    await until(() => Object.keys(gates).length === 3, 'first dispatched')
    await state.act(meeting.id, { type: 'skip_waiting' })
    await state.settle(meeting.id)
    check(state.get(meeting.id).room.waiting === 'talk' && !state.get(meeting.id).blockedReason, '第一轮全员不等了 → 停 talk，不算出故障')
    for (const [agentId, gate] of Object.entries(gates)) gate.resolve(speech(`${agentId} 迟到点子`, { ops: [{ op: 'add', title: `${agentId} 点子`, text: 'x', reason: 'r' }] }))
    await until(() => state.doc(meeting.id).entries.length === 3, 'late applied')
    await sleep(20)
    check(state.get(meeting.id).room.waiting === 'talk' && state.get(meeting.id).room.seats.every((seat) => seat.state === 'done'), '迟到的到了：座位改成说完')
    const mark = state.calls.length
    await state.step(meeting.id, { type: 'wrap_up' })
    check(state.calls.length === mark + 3 && state.get(meeting.id).room.waiting === 'decide', '可以直接收尾')

    const lap = []
    state.respond = () => { const gate = defer(); lap.push(gate); return gate.promise }
    await state.act(meeting.id, { type: 'continue', laps: 1 })
    await until(() => lap.length === 1, 'lap dispatched')
    state.respond = defaultRespond
    await state.act(meeting.id, { type: 'skip_waiting' })
    await state.settle(meeting.id)
    check(state.get(meeting.id).room.waiting === 'talk', '轮流聊里不等了同样停 talk')
    lap[0].resolve(speech('圈里迟到。'))
    await sleep(20)

    const second = fixture()
    const id = await second.toTalk()
    const gatesFinal = []
    second.respond = () => { const gate = defer(); gatesFinal.push(gate); return gate.promise }
    await second.act(id, { type: 'wrap_up' })
    await until(() => gatesFinal.length === 3, 'final dispatched')
    await second.act(id, { type: 'skip_waiting' })
    await second.settle(id)
    check(second.get(id).room.waiting === 'decide', '看一遍全员不等了 → 停 decide')
    gatesFinal.forEach((gate, index) => gate.resolve(speech(`看完了 ${index}`)))
    await sleep(20)
    check((await second.controller.act(id, { type: 'end' })).ok, '可以结束')
  })

  await scenario('[甲 A] 出故障停着：逐个「不管他」或迟到发言到达后走得下去；继续不重说', async () => {
    const state = fixture()
    const id = await state.toTalk()
    state.respond = () => ({ ok: false, error: '限流' })
    await state.step(id, { type: 'continue', laps: 1 })
    check(state.get(id).room.waiting === 'trouble', '全员失败停 trouble')
    for (const agentId of ['ag_a', 'ag_b', 'ag_c']) await state.act(id, { type: 'skip_waiting', agentId })
    check(state.get(id).room.waiting === 'talk' && !state.get(id).blockedReason, '失败的人都「不管他」后转到正常停点')

    state.respond = defaultRespond
    const gate = defer()
    state.respond = (call) => call.agentId === 'ag_a' ? gate.promise : { ok: false, error: '限流' }
    await state.act(id, { type: 'continue', laps: 1 })
    await until(() => state.seat(id, 'ag_a').state === 'speaking', 'a speaking')
    await state.act(id, { type: 'skip_waiting', agentId: 'ag_a' })
    await state.settle(id)
    check(state.get(id).room.waiting === 'trouble', '有人失败、又没人说成：trouble')
    const round = state.get(id).room.section.n
    gate.resolve(speech('A 迟到了。'))
    await until(() => state.seat(id, 'ag_a').state === 'done', 'late seat done')
    await sleep(10)
    const turn = state.speeches(id).find((item) => item.body?.includes('A 迟到了'))
    check(state.get(id).room.waiting === 'talk' && turn.room.section.n === round, '迟到发言属于当前段：座位改成说完并归在这一圈，转到正常停点')

    // 暂停停着时迟到的到了，继续后不重说
    const late = defer()
    const holdB = defer()
    state.respond = (call) => call.agentId === 'ag_a' ? late.promise : call.agentId === 'ag_b' ? holdB.promise : defaultRespond(call)
    await state.act(id, { type: 'continue', laps: 1 })
    await until(() => state.seat(id, 'ag_a').state === 'speaking', 'a speaking again')
    await state.act(id, { type: 'skip_waiting', agentId: 'ag_a' })
    await until(() => state.seat(id, 'ag_b').state === 'speaking', 'b speaking')
    state.controller.pause(id)
    holdB.resolve(speech('B 说完。'))
    await state.settle(id)
    late.resolve(speech('A 又迟到了。'))
    await until(() => state.seat(id, 'ag_a').state === 'done', 'paused late done')
    state.respond = defaultRespond
    const mark = state.calls.length
    await state.controller.resume(id)
    check(state.calls.slice(mark).map((call) => call.agentId).join() === 'ag_c' && state.get(id).room.waiting === 'talk', '继续只派没说的人')

    const scoped = fixture()
    const found = defer()
    scoped.respond = () => found.promise
    const meeting = await scoped.create({ kind: 'review', sources: [{ type: 'description', text: 'x' }] })
    scoped.controller.start(meeting.id)
    await until(() => scoped.calls.length === 1, 'scope dispatched')
    await scoped.act(meeting.id, { type: 'skip_waiting', agentId: 'ag_a' })
    await scoped.settle(meeting.id)
    check(scoped.get(meeting.id).room.waiting === 'trouble', '确认范围没拿到内容时仍是 trouble')
    found.resolve(speech('找到了。'))
    await until(() => scoped.get(meeting.id).room.waiting === 'scope', 'scope arrived')
    check(scoped.get(meeting.id).room.scope.text.includes('找到了'), '范围到了转到确认')
  })

  await scenario('[甲 3] 会话释放失败后点继续：不杀「不等了」的人', async () => {
    const state = fixture()
    Object.assign(state.options, { releaseRecheckTimeoutMs: 60, releaseRecheckIntervalMs: 10, releaseSession: async () => ({ ok: false, error: '会话断开超时' }) })
    state.open()
    const gate = defer()
    let hold = false
    state.respond = (call) => hold && call.agentId === 'ag_c' && call.section.n === 2 ? gate.promise : defaultRespond(call)
    const meeting = await state.create()
    const id = meeting.id
    await state.controller.start(id)
    await state.step(id, { type: 'skip_questions' })
    hold = true
    await state.act(id, { type: 'continue', laps: 1 })
    await until(() => state.calls.at(-1).agentId === 'ag_c' && state.calls.at(-1).section.n === 2, 'c speaking')
    const task = state.calls.at(-1).taskId
    await state.act(id, { type: 'skip_waiting', agentId: 'ag_c' })
    await state.settle(id)
    await until(() => state.get(id).stopState === 'failed', 'release failed')
    await state.act(id, { type: 'continue', laps: 1 })
    check(!state.cancelled.includes(task), '继续前的收口没有终止迟到的那一位')
    gate.resolve(speech('迟到金句'))
    await state.settle(id)
    check(state.turns(id).some((turn) => turn.body?.includes('迟到金句')), '迟到内容保住了')
    await state.controller.cancel(id)
  })

  await scenario('[甲 4] 暂停、不等了、已停下之后：会话失效也不重发', async () => {
    const state = fixture()
    const gate = defer()
    const id = await state.toTalk()
    let used = false
    state.respond = (call) => call.agentId === 'ag_a' && !used ? (used = true, gate.promise) : defaultRespond(call)
    await state.act(id, { type: 'continue', laps: 1 })
    await until(() => used, 'a speaking')
    state.controller.pause(id)
    let mark = state.calls.length
    gate.resolve({ ok: false, error: 'session not found', sessionInvalid: true })
    await state.settle(id)
    check(state.calls.length === mark && state.get(id).room.waiting === 'paused' && state.seat(id, 'ag_a').state === 'waiting', '暂停中会话失效：零新派发，按没说完收场')
    await state.controller.resume(id)
    check(state.calls.slice(mark).map((call) => call.agentId).join() === 'ag_a,ag_b,ag_c' && state.get(id).room.waiting === 'talk', '继续时再派')

    const skipped = defer()
    const hold = defer()
    used = false
    state.respond = (call) => call.agentId === 'ag_a' && !used ? (used = true, skipped.promise) : call.agentId === 'ag_b' ? hold.promise : defaultRespond(call)
    await state.act(id, { type: 'continue', laps: 1 })
    await until(() => used, 'a speaking again')
    await state.act(id, { type: 'skip_waiting', agentId: 'ag_a' })
    await until(() => state.seat(id, 'ag_b').state === 'speaking', 'b speaking')
    state.controller.pause(id)
    hold.resolve(speech('b 说完。'))
    await state.settle(id)
    mark = state.calls.length
    skipped.resolve({ ok: false, error: 'x', sessionInvalid: true })
    await sleep(40)
    check(state.calls.length === mark && state.get(id).room.waiting === 'paused', '停下后迟到者的会话失效：不重发')
  })

  await scenario('[甲 5] 连着重试两个失败的人，两个都真的派', async () => {
    const state = fixture()
    let broken = true
    const gate = defer()
    state.respond = (call) => broken && call.section.kind === 'first' && call.agentId !== 'ag_a' ? { ok: false, error: 'boom' }
      : call.section.kind === 'first' && call.agentId === 'ag_b' ? gate.promise : defaultRespond(call)
    const id = await state.toTalk()
    broken = false
    const mark = state.calls.length
    await state.act(id, { type: 'retry_member', agentId: 'ag_b' })
    await state.act(id, { type: 'retry_member', agentId: 'ag_c' })
    gate.resolve(speech('b 好了'))
    await state.settle(id)
    check(state.calls.slice(mark).map((call) => call.agentId).sort().join() === 'ag_b,ag_c' && state.seat(id, 'ag_c').state === 'done', 'b、c 各派一次且都说完')
  })

  await scenario('[甲 6] 问题 / 范围写入失败或强杀后能补回来', async () => {
    const state = fixture()
    state.respond = (call) => call.section.kind === 'scope' ? speech('找到了') : defaultRespond(call)
    const meeting = await state.create({ kind: 'review', sources: [{ type: 'description', text: 'x' }] })
    failOnce(state, (patch) => patch.room?.scope)
    await state.controller.start(meeting.id)
    check(state.get(meeting.id).room.waiting === 'scope' && state.get(meeting.id).room.scope?.text.includes('找到了'), '范围写入失败一次：不记「已写入」，停下前补上')
    check((await state.controller.act(meeting.id, { type: 'confirm_scope' })).ok, '能确认范围')
    await state.settle(meeting.id)

    for (const kind of ['scope', 'first']) {
      const crashed = fixture()
      crashed.respond = (call) => call.section.kind === kind && (kind === 'scope' || call.agentId === 'ag_a')
        ? speech('找到了', kind === 'scope' ? undefined : { ops: [{ op: 'add', title: 't', text: 'x', reason: 'r' }] }) : defaultRespond(call)
      const created = await crashed.create(kind === 'scope' ? { kind: 'review', sources: [{ type: 'description', text: 'x' }] } : {})
      let dead = false
      // 文档一落盘就「断电」：之后的任何写入都不发生
      const arm = () => {
        const save = crashed.store.saveDoc.bind(crashed.store)
        const store = crashed.store
        store.saveDoc = (doc) => {
          save(doc)
          if (doc.appliedTurnIds.length && (kind === 'scope' || doc.entries.length)) {
            dead = true
            for (const key of ['update', 'updateTurn', 'appendTurn', 'saveDoc']) store[key] = () => { throw new Error('dead') }
          }
        }
      }
      const old = crashed.controller
      if (kind === 'first') {
        await old.start(created.id)
        arm()
        old.act(created.id, { type: 'skip_questions' }).catch(() => {})
      } else {
        arm()
        old.start(created.id).catch(() => {})
      }
      await until(() => dead, 'dead')
      await sleep(30)
      crashed.respond = defaultRespond
      crashed.open()
      crashed.controller.recover()
      const room = crashed.get(created.id).room
      if (kind === 'scope') {
        check(room.scope?.text.includes('找到了'), '强杀后范围还在')
        await crashed.controller.resume(created.id)
        check(crashed.get(created.id).room.waiting === 'scope', '继续后停在确认范围')
      } else {
        check(room.counts.total === 1 && room.docRevision === crashed.doc(created.id).revision, '强杀后顶部统计与文档一致')
      }
    }

    // 旧顺序留下的坏数据：发言记过「已写入」，进度里没有
    const broken = fixture()
    const asked = await broken.create()
    await broken.controller.start(asked.id)
    broken.store.update(asked.id, { room: { ...broken.get(asked.id).room, questions: [] } })
    broken.open()
    broken.controller.recover()
    check(broken.get(asked.id).room.questions.length === 3, '恢复时从已完成发言重建缺失的开场问题')
  })

  await scenario('[甲 7] 发言落成 done 之后写索引失败一次，不重说', async () => {
    const state = fixture()
    const id = await state.toTalk()
    const mark = state.calls.length
    const hit = failOnce(state, (patch) => 'turnVersion' in patch && state.speeches(id).some((turn) => turn.phase === 'lap' && turn.agentId === 'ag_a' && turn.status === 'done'))
    await state.step(id, { type: 'continue', laps: 1 })
    check(hit() === 1 && state.calls.slice(mark).map((call) => call.agentId).join() === 'ag_a,ag_b,ag_c' && state.seat(id, 'ag_a').state === 'done', `每人只说一次（${statuses(state, id).filter((item) => item.startsWith('ag_a')).join()}）`)
  })

  await scenario('[甲 8] 提问 / 确认范围 / 看一遍里「不等了」后又要他说：认领在途发言', async () => {
    const state = fixture()
    const gate = defer()
    let asked = 0
    state.respond = (call) => call.agentId === 'ag_b' && call.section.kind === 'questions' && !asked++ ? gate.promise
      : call.agentId === 'ag_c' && call.section.kind === 'questions' ? sleep(60).then(() => defaultRespond(call)) : defaultRespond(call)
    const meeting = await state.create()
    state.controller.start(meeting.id)
    await until(() => asked, 'b asked')
    await state.act(meeting.id, { type: 'skip_waiting', agentId: 'ag_b' })
    await state.act(meeting.id, { type: 'retry_member', agentId: 'ag_b' })
    gate.resolve(speech('q', { question: 'B 问？' }))
    await state.settle(meeting.id)
    check(state.calls.filter((call) => call.agentId === 'ag_b').length === 1 && state.get(meeting.id).room.questions.length === 3, '提问段只派一次')

    const scoped = fixture()
    const found = defer()
    let first = 0
    scoped.respond = (call) => call.section.kind === 'scope' && !first++ ? found.promise : defaultRespond(call)
    const review = await scoped.create({ kind: 'review', sources: [{ type: 'description', text: 'x' }] })
    scoped.controller.start(review.id)
    await until(() => first, 'scope')
    await scoped.act(review.id, { type: 'skip_waiting', agentId: 'ag_a' })
    await scoped.settle(review.id)
    const resumed = scoped.controller.resume(review.id)
    await sleep(20)
    found.resolve(speech('找到'))
    await resumed
    check(scoped.calls.length === 1 && scoped.get(review.id).room.waiting === 'scope', '确认范围：继续时认领，不再派')

    const last = fixture()
    const id = await last.toTalk()
    const slow = defer()
    const other = defer()
    last.respond = (call) => call.agentId === 'ag_b' ? slow.promise : call.agentId === 'ag_c' ? other.promise : defaultRespond(call)
    await last.act(id, { type: 'wrap_up' })
    await until(() => last.seat(id, 'ag_b').state === 'speaking', 'b reviewing')
    const mark = last.calls.length
    await last.act(id, { type: 'skip_waiting', agentId: 'ag_b' })
    await last.act(id, { type: 'retry_member', agentId: 'ag_b' })
    slow.resolve(speech('看完。'))
    other.resolve(speech('看完。'))
    await last.settle(id)
    check(last.calls.length === mark && last.seat(id, 'ag_b').state === 'done', '看一遍：不再派第二次')
  })

  await scenario('[甲 9] 点过「不管他」的人，重启后不再报失败', async () => {
    const state = fixture()
    state.respond = (call) => call.agentId === 'ag_b' && call.section.kind === 'first' ? { ok: false, error: '限流' } : defaultRespond(call)
    const id = await state.toTalk()
    await state.act(id, { type: 'skip_waiting', agentId: 'ag_b' })
    state.open()
    state.controller.recover()
    check(state.seat(id, 'ag_b').state === 'skipped' && !state.seat(id, 'ag_b').error, '仍是「不管他」')
  })

  await scenario('[甲 P2] 分歧圈数按段去重；暂停可以撤回', async () => {
    const state = fixture()
    let phase = 0
    const gate = defer()
    state.respond = (call) => {
      if (call.section.kind === 'first' && call.agentId === 'ag_a') return speech('x', { ops: [{ op: 'add', title: 't', text: 'x', reason: 'r' }] })
      if (call.section.kind === 'lap' && call.agentId === 'ag_b' && phase === 0) return speech('反', { ops: [{ op: 'object', entry: 'E1', version: 1, reason: 'n', alternative: 'y' }] })
      if (call.agentId === 'ag_c' && call.section.kind === 'lap') return phase === 0 ? { ok: false, error: 'e' } : gate.promise
      return defaultRespond(call)
    }
    const id = await state.toTalk()
    await state.step(id, { type: 'continue', laps: 1 })
    phase = 1
    await state.act(id, { type: 'retry_member', agentId: 'ag_c' })
    await until(() => state.seat(id, 'ag_c').state === 'speaking', 'c speaking')
    state.controller.pause(id)
    gate.resolve(speech('c'))
    await state.settle(id)
    await state.controller.resume(id)
    check(state.get(id).room.waiting === 'talk' && state.doc(id).entries[0].disputeLaps === 1, `同一圈只计一次（${state.doc(id).entries[0].disputeLaps}）`)

    const paused = fixture()
    const target = await paused.toTalk()
    const hold = defer()
    let held = false
    paused.respond = (call) => !held && call.agentId === 'ag_a' ? (held = true, hold.promise) : defaultRespond(call)
    const mark = paused.calls.length
    await paused.act(target, { type: 'continue', laps: 1 })
    await until(() => held, 'a speaking')
    paused.controller.pause(target)
    const undone = await paused.controller.resume(target)
    check(undone.ok && !paused.get(target).pauseRequested && paused.get(target).status === 'active' && paused.calls.length === mark + 1, '正在暂停时点继续：撤回暂停，在途的人不重派')
    hold.resolve(speech('a'))
    await paused.settle(target)
    check(paused.calls.slice(mark).map((call) => call.agentId).join() === 'ag_a,ag_b,ag_c' && paused.get(target).room.waiting === 'talk', '这一圈照常聊完')
  })

  await scenario('[甲 P2] 建会首次落盘就是完整的；材料失败不留东西', async () => {
    const state = fixture()
    let seen
    const save = state.store.saveDoc.bind(state.store)
    state.store.saveDoc = (doc) => { seen = state.store.list().map((item) => `${item.flow}:${!!item.room}`); save(doc) }
    const meeting = await state.create()
    check(seen.length === 0 && state.get(meeting.id).flow === 3 && !!state.get(meeting.id).room, '文档落盘前索引里没有半成品')
    const file = path.join(state.directory, 'a.md')
    fs.writeFileSync(file, '# a\n')
    check(await rejects(state.create({ kind: 'review', sources: [{ type: 'path', path: file, directory: false }, { type: 'path', path: path.join(state.directory, 'no'), directory: false }] }), /找不到/), '快照失败时报错')
    const scratch = path.join(state.directory, 'meetings/scratch')
    check(state.controller.list().length === 1 && (!fs.existsSync(scratch) || fs.readdirSync(scratch).every((name) => name === meeting.id)), '失败后没有残留的会议和临时目录')
  })

  const docModule = await kit.bundle('src/main/meeting-room-doc.ts', 'doc-redteam')
  const promptModule = await kit.bundle('src/main/prompts/meeting.ts', 'prompt-redteam')
  const materialModule = await kit.bundle('src/main/meeting-room-materials.ts', 'material-redteam')
  const M = ['a', 'b', 'c']
  let clock = 1
  const memberOps = (doc, agentId, ops, extra = {}) => docModule.applyMemberOps(doc, ops, {
    agentId, turnId: `t${clock}`, at: clock++, section: 'lap', kind: 'review', target: 'document', memberIds: M, ...extra
  })
  const userAct = (doc, action) => {
    const result = docModule.applyUserAction(doc, action, { at: clock++, kind: 'review', target: 'document', memberIds: M, nameOf: (id) => id })
    if (!result.ok) throw new Error(result.error)
    return result.doc
  }
  const entryOf = (doc, id) => doc.entries.find((entry) => entry.id === id)
  const view = (doc, id) => shared.resolveEntry(doc, entryOf(doc, id), M)
  const exportOf = (doc, kind = 'review', target = 'document') => docModule.exportMarkdown({ doc, kind, target, topic: 'T', memberIds: M, nameOf: (id) => id })
  const sections = '# A\none\n# B\ntwo\n# C\nthree\n'

  await scenario('[乙 P0-1] 反对没写成，不能被「其余都同意」补成同意', async () => {
    const base = () => memberOps(docModule.createDoc('m', 'T', 0), 'a', [{ op: 'add', area: 'doc', title: 'X', text: 'x', reason: 'r' }]).doc
    const agreed = () => memberOps(base(), 'b', [{ op: 'agree', entry: 'E1', version: 1 }]).doc
    const final = { section: 'final', shown: { E1: 1 } }
    for (const [label, op] of [
      ['漏了替代办法', { op: 'object', entry: 'E1', version: 1, reason: 'bad' }],
      ['漏了理由', { op: 'object', entry: 'E1', version: 1, alternative: 'y' }],
      ['版本不对', { op: 'object', entry: 'E1', version: 9, reason: 'bad', alternative: 'y' }],
      ['版本写成字符串', { op: 'object', entry: 'E1', version: '1', reason: 'bad', alternative: 'y' }],
      ['编号带方括号', { op: 'object', entry: ' [E1] ', version: 1, reason: 'bad', alternative: 'y' }],
      ['编号认不出', { op: 'object', entry: '第一条', version: 1, reason: 'bad', alternative: 'y' }],
      ['操作不认识', { op: 'reject', entry: 'E1', version: 1 }]
    ]) {
      const result = memberOps(agreed(), 'c', [op, { op: 'agree_rest' }], final)
      check(view(result.doc, 'E1').votes[2].vote !== 'agree' && view(result.doc, 'E1').status !== 'agreed', `${label}：没有算成同意`)
    }
    const many = memberOps(agreed(), 'c', [...Array.from({ length: 60 }, () => ({ op: 'nope' })), { op: 'agree_rest' }], final)
    check(view(many.doc, 'E1').votes[2].vote === 'none' && many.changes.some((change) => change.op === 'agree_rest' && !change.ok && change.note), '超过数量上限：整个不生效并说明')
    let doc = memberOps(agreed(), 'c', [{ op: 'object', entry: 'E1', version: 1, reason: 'bad', alternative: 'y' }]).doc
    const bare = memberOps(doc, 'c', [{ op: 'agree_rest' }], final)
    check(view(bare.doc, 'E1').status === 'objected' && bare.changes.at(-1).note === '你之前反对的 1 条没算同意，要改口请单独写 agree', '仍有效的反对不被翻成同意')
    check(view(memberOps(bare.doc, 'c', [{ op: 'agree', entry: 'E1', version: '1' }], final).doc, 'E1').status === 'agreed', '单独写 agree 才改口')
  })

  const linked = () => {
    let doc = docModule.createDoc('m', 'T', 0, sections)
    doc = memberOps(doc, 'a', [{ op: 'add', area: 'issue', title: 'Q', text: 'q', reason: 'r' }]).doc
    doc = memberOps(doc, 'a', [{ op: 'edit', entry: 'E1', version: 1, text: 'fixed', reason: 'r', issue: 'Q1' }]).doc
    for (const member of ['b', 'c']) doc = memberOps(doc, member, [{ op: 'agree', entry: 'E1', version: 2 }]).doc
    return doc
  }

  await scenario('[乙 P0-2] 问题不继承不属于它的同意', async () => {
    check(view(linked(), 'Q1').status === 'agreed', '对应正文全员同意时问题算谈定')
    for (const [label, change] of [
      ['成员改', (doc) => memberOps(doc, 'a', [{ op: 'edit', entry: 'Q1', version: 1, text: 'totally different', reason: 'r' }]).doc],
      ['用户改', (doc) => userAct(doc, { type: 'edit_entry', entryId: 'Q1', version: 1, title: 'Q', text: '另一个问题' })],
      ['退回', (doc) => userAct(userAct(doc, { type: 'edit_entry', entryId: 'Q1', version: 1, title: 'Q', text: '另一个问题' }), { type: 'revert_entry', entryId: 'Q1', toVersion: 1 })]
    ]) {
      const doc = change(linked())
      check(!entryOf(doc, 'Q1').linkedIds, `${label}问题后关联清空`)
    }
    let doc = memberOps(linked(), 'a', [{ op: 'add', area: 'issue', title: 'Q2', text: 'new', reason: 'r' }]).doc
    doc = memberOps(doc, 'a', [{ op: 'edit', entry: 'E1', version: 2, text: 'fixed', reason: 'r', issue: 'Q2' }]).doc
    check(!entryOf(doc, 'Q2').linkedIds && view(doc, 'Q2').status === 'pending', '内容没变的 edit 不建立关联')
    doc = memberOps(linked(), 'b', [{ op: 'merge', entry: 'E1', version: 2, into: 'E2', reason: 'dup' }]).doc
    check(!entryOf(doc, 'Q1').linkedIds, '合并掉来源正文时去掉关联、不改指目标')
  })

  await scenario('[乙 P0-3] 删掉和合并要大家同意，没生效前原稿保留', async () => {
    const original = () => docModule.createDoc('m', 'T', 0, sections)
    let doc = memberOps(original(), 'a', [{ op: 'remove', entry: 'E2', version: 1, reason: '多余' }]).doc
    check(view(doc, 'E2').status === 'pending' && docModule.reviewVersions(doc, M).E2 === 2 && shared.countEntries(doc, M, 'doc').pending === 1, '一人删原稿节：待表态，进复查清单和统计')
    check(exportOf(doc) === sections, '没生效前导出保留原节')
    const rendered = docModule.renderDocForMember(doc, M, (id) => id)
    check(rendered.includes('a 提议删掉，理由：多余') && rendered.includes('two'), '给成员看的文档写明谁提议、为什么')
    const objected = memberOps(doc, 'b', [{ op: 'object', entry: 'E2', version: 2, reason: 'n', alternative: '保留下来的内容' }])
    check(objected.changes[0].ok && view(objected.doc, 'E2').status === 'objected' && exportOf(objected.doc) === sections, '别人能反对')
    check(exportOf(userAct(objected.doc, { type: 'decide_entry', entryId: 'E2', version: 2, option: 'b' })) === '# A\none\n# B\n保留下来的内容\n# C\nthree\n', '用户选反对者的办法：替换正文并放回来')
    check(view(userAct(objected.doc, { type: 'restore_entry', entryId: 'E2' }), 'E2').votes.every((vote) => vote.vote === 'none'), '留着：表态清空')
    check(view(userAct(doc, { type: 'decide_entry', entryId: 'E2', version: 2 }), 'E2').status === 'removed', '就删掉：用户同意即生效')
    const kept = userAct(doc, { type: 'edit_entry', entryId: 'E2', version: 2, title: 'B', text: '我改的' })
    check(view(kept, 'E2').status === 'user' && !entryOf(kept, 'E2').removed && !entryOf(kept, 'E2').removal, '提议删掉时用户改它 = 留着并算定下')
    check(memberOps(doc, 'b', [{ op: 'edit', entry: 'E2', version: 2, text: 'two', reason: '留' }]).doc.entries[1].removed === undefined, '成员 edit = 放回来')
    for (const member of ['b', 'c']) doc = memberOps(doc, member, [{ op: 'agree', entry: 'E2', version: 2 }]).doc
    check(view(doc, 'E2').status === 'removed' && exportOf(doc) === '# A\none\n# C\nthree\n', '全员同意才删掉')
    check(memberOps(doc, 'b', [{ op: 'object', entry: 'E2', version: 2, reason: '后悔了', alternative: 'two' }]).doc.entries[1].version === 2 && view(memberOps(doc, 'b', [{ op: 'object', entry: 'E2', version: 2, reason: '后悔了', alternative: 'two' }]).doc, 'E2').status === 'objected', '生效后反对就放回来')

    let merged = memberOps(original(), 'a', [{ op: 'merge', entry: 'E2', version: 1, into: 'E1', reason: 'dup' }]).doc
    check(view(merged, 'E2').status === 'pending' && exportOf(merged) === sections, '合并原稿节同样要大家同意')

    let own = memberOps(docModule.createDoc('m', 'T', 0), 'a', [{ op: 'add', area: 'doc', title: 'X', text: 'x', reason: 'r' }]).doc
    check(view(memberOps(own, 'a', [{ op: 'remove', entry: 'E1', version: 1, reason: 'r' }]).doc, 'E1').status === 'removed', '撤回只有自己表过态的新条目立即生效')
    let absorbed = memberOps(own, 'b', [{ op: 'add', title: '乙的点子', text: 'y', reason: 'r' }]).doc
    absorbed = memberOps(absorbed, 'c', [{ op: 'merge', entry: 'E2', version: 1, into: 'E1', reason: '重复' }]).doc
    absorbed = memberOps(absorbed, 'a', [{ op: 'remove', entry: 'E1', version: 1, reason: 'r' }]).doc
    check(view(absorbed, 'E1').status === 'pending', '并入过别人内容的条目，撤回也要大家同意')
    const others = memberOps(own, 'b', [{ op: 'agree', entry: 'E1', version: 1 }]).doc
    check(view(memberOps(others, 'a', [{ op: 'remove', entry: 'E1', version: 1, reason: 'r' }]).doc, 'E1').status === 'pending', '别人表过态就要大家同意')
    own = memberOps(own, 'b', [{ op: 'add', area: 'doc', title: 'Y', text: 'y', reason: 'r' }]).doc
    const dup = memberOps(own, 'c', [{ op: 'merge', entry: 'E2', version: 1, into: 'E1', reason: '重复' }]).doc
    const listed = docModule.renderDocForMember(dup, M, (id) => id)
    check(view(dup, 'E2').status === 'removed' && listed.includes('已经把它并进「X」') && listed.includes('有人反对就会放回来'), '合并非原稿条目立即生效，并列给成员看')
    check(view(memberOps(dup, 'b', [{ op: 'object', entry: 'E2', version: 2, reason: '不重复', alternative: 'y' }], { section: 'final' }).doc, 'E2').status === 'objected', '有人反对就放回来')
    check(exportOf(memberOps(dup, 'b', [{ op: 'object', entry: 'E2', version: 2, reason: '不重复', alternative: 'y' }]).doc, 'idea').includes('### Y'), '放回来的条目进导出')

    const state = fixture()
    let prompt
    state.respond = (call) => {
      if (call.section.kind === 'lap' && call.agentId === 'ag_a') return speech('删掉。', { ops: [{ op: 'remove', entry: 'E2', version: 1, reason: '多余' }] })
      if (call.section.kind === 'final') { prompt = call.prompt; return speech('没有补充。') }
      return defaultRespond(call)
    }
    const id = await state.toTalk({ kind: 'review', sources: [{ type: 'text', title: 't', text: sections }] })
    await state.step(id, { type: 'continue', laps: 1 })
    await state.step(id, { type: 'wrap_up' })
    await state.controller.exportDoc(id, 'file')
    check(state.get(id).room.counts.pending === 1 && state.saved.at(-1).content === sections && /- E2（第 2 版）B（阿尔法大小姐 提议删掉/.test(prompt), '整场：沉默不算同意删，复查清单里看得到')
  })

  await scenario('[乙 P1] 超长拒绝、末尾标题、导出分「你定的」、用户定下后问题不再算分歧', async () => {
    const big = 'x'.repeat(30000)
    const long = memberOps(docModule.createDoc('m', 'T', 0, big), 'a', [{ op: 'edit', entry: 'E1', version: 1, text: `${big}END`, reason: 'r' }])
    check(long.doc.entries[0].text === big && !long.changes[0].ok && /超过/.test(long.changes[0].note), '超长内容整条拒绝，不截断')
    const eof = memberOps(docModule.createDoc('m', 'T', 0, '# A\none\n## B'), 'a', [{ op: 'edit', entry: 'E2', version: 1, text: 'body', reason: 'r' }])
    check(exportOf(eof.doc) === '# A\none\n## B\nbody', '末尾标题补换行')
    let idea = memberOps(docModule.createDoc('m', 'T', 0), 'a', [{ op: 'add', title: 'X', text: 'x', reason: 'r' }], { kind: 'idea' }).doc
    idea = memberOps(idea, 'a', [{ op: 'add', title: 'Y', text: 'y', reason: 'r' }], { kind: 'idea' }).doc
    for (const member of ['b', 'c']) idea = memberOps(idea, member, [{ op: 'agree', entry: 'E2', version: 1 }], { kind: 'idea' }).doc
    idea = memberOps(idea, 'b', [{ op: 'object', entry: 'E1', version: 1, reason: '太贵', alternative: 'z' }], { kind: 'idea' }).doc
    idea = userAct(idea, { type: 'decide_entry', entryId: 'E1', version: 1 })
    const out = exportOf(idea, 'idea', undefined)
    check(/## 你定的\n\n### X\n\nx\n\n不同意见：b（太贵）/.test(out) && /## 已同意\n\n### Y/.test(out), '「你定的」单列，并附谁有不同意见')
    let doc = memberOps(linked(), 'b', [{ op: 'object', entry: 'E1', version: 2, reason: 'n', alternative: 'alt' }]).doc
    doc = userAct(doc, { type: 'decide_entry', entryId: 'E1', version: 2, option: 'current' })
    check(view(doc, 'Q1').status !== 'objected', '用户定下后关联问题不再算分歧（契约已改）')
  })

  await scenario('[乙 P1] 未跟踪的密钥只列路径；git 参数稳妥', async () => {
    const repo = fs.mkdtempSync(path.join(kit.temporary, 'secret-'))
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true, stdio: 'pipe' })
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'smoke@example.invalid')
    git('config', 'user.name', 'smoke')
    fs.writeFileSync(path.join(repo, 'a.txt'), '1\n')
    git('add', '.')
    git('commit', '-q', '-m', 'base')
    fs.writeFileSync(path.join(repo, 'a.txt'), '2\n')
    const secrets = ['.env', '.env.local', 'id_rsa', 'id_ed25519.bak', 'server.pem', 'tls.key', 'aws-credentials', 'client_secret.json', 'cert.pfx', 'cert.p12']
    for (const name of secrets) fs.writeFileSync(path.join(repo, name), `TOPSECRET-${name}\n`)
    fs.writeFileSync(path.join(repo, 'HEAD'), 'not a ref\n')
    git('config', 'color.ui', 'always')
    const scratch = path.join(kit.temporary, 'secret-scratch')
    await materialModule.snapshotSources({ scratchDir: scratch, workdir: repo, sources: [{ type: 'changes', scope: 'uncommitted' }], loadMeeting: () => null })
    const diff = fs.readFileSync(path.join(scratch, 'source-1.diff'), 'utf8')
    check(!diff.includes('TOPSECRET') && secrets.every((name) => diff.includes(`: ${name} ===\n（可能含密钥，没有收录）`)), '密钥内容没有收录')
    check(diff.includes('+2') && !diff.includes('\x1b['), '有叫 HEAD 的文件也读得出改动，且没有颜色码')
  })

  await scenario('[乙 P1][乙 P2] 提示词只走数据块，看一遍不提合并', async () => {
    const input = (section) => ({
      kind: 'review', section, sectionTitle: 's', target: 'document', memberName: 'a', others: ['b'], topic: 't', materials: [], questions: [], history: '', historyIncremental: false,
      doc: 'd', userChanges: [], failedOps: [], userMessages: [], investigators: []
    })
    const only = '在末尾数据块里提交 op；不要用你的编辑工具，不要改任何文件'
    check(['first', 'lap'].every((section) => promptModule.roomSpeechPrompt(input(section)).includes(only)) && !promptModule.roomSpeechPrompt(input('lap')).includes('直接用 edit 改'), '提到改文档处写明只提交 op')
    const final = promptModule.roomSpeechPrompt(input('final'))
    check(!final.includes('看到重复的条目就合并') && promptModule.roomSpeechPrompt(input('lap')).includes('看到重复的条目就合并') && final.includes('提议删掉'), '看一遍不提合并，补上提议删除的表态方法')
  })

  await scenario('[乙 P2] 合并取高严重度、标题压一行、行内围栏、超长空白', async () => {
    let doc = docModule.createDoc('m', 'T', 0)
    const add = (severity, location) => ({ op: 'add', area: 'issue', title: severity, text: severity, reason: 'r', severity, location })
    doc = memberOps(doc, 'a', [add('low', 'l1')]).doc
    doc = memberOps(doc, 'b', [add('high', 'l2')]).doc
    doc = memberOps(doc, 'c', [{ op: 'merge', entry: 'Q2', version: 1, into: 'Q1', reason: 'r' }]).doc
    check(entryOf(doc, 'Q1').severity === 'high' && entryOf(doc, 'Q1').location === 'l1；l2' && entryOf(doc, 'Q1').mentionedBy.join() === 'a,b', '严重程度取高、位置合并')
    const titled = memberOps(docModule.createDoc('m', 'T', 0, sections), 'a', [{ op: 'edit', entry: 'E1', version: 1, title: 'A\n# evil', text: 'new', reason: 'r' }]).doc
    check(entryOf(titled, 'E1').title === 'A # evil', '成员标题压成单行')
    check(docModule.createDoc('m', 'T', 0, '# A\n```x```\n## B\nb\n## C\nc\n').entries.map((entry) => entry.title).join() === 'A,B,C', '单行 ```x``` 不当围栏开头')
    const started = Date.now()
    const wide = docModule.createDoc('m', 'T', 0, `# a${' '.repeat(200000)}b\nx${' '.repeat(200000)}y\n`)
    docModule.renderDocForMember(wide, M, (id) => id)
    exportOf(memberOps(wide, 'a', [{ op: 'edit', entry: 'E1', version: 1, text: `n${' '.repeat(15000)}m`, reason: 'r' }]).doc)
    check(Date.now() - started < 1500, `超长空白不卡（${Date.now() - started}ms）`)
  })

  /* ================================ 第二轮红队（界面对接与外围） ================================ */

  /** 会话释放一直失败：复查到期后落 stopState='failed'，用户并没有点过停止 */
  const leaky = async () => {
    const state = fixture()
    const broken = { release: true, cancel: false }
    const cancel = state.options.cancelTask
    Object.assign(state.options, {
      releaseRecheckTimeoutMs: 40,
      releaseRecheckIntervalMs: 10,
      releaseSession: async () => (broken.release ? { ok: false, error: '会话断开超时' } : { ok: true }),
      cancelTask: async (taskId) => (broken.cancel ? { ok: false, error: '进程没退出' } : cancel(taskId))
    })
    state.open()
    return { state, broken }
  }
  const stuckExit = (state, id) => until(() => state.get(id).stopState === 'failed' && !state.controller.releaseRechecks.has(id), 'release failed')

  await scenario('[甲 P0-1] 进程没确认退出、用户没点停止：继续、收尾、结束、重开、暂停后继续都能接着走', async () => {
    const { state } = await leaky()
    const id = await state.toTalk()
    await stuckExit(state, id)
    check(state.get(id).status === 'waiting_user' && !state.get(id).stopIntent && !!state.get(id).pendingExits?.length, '停在 waiting_user，带没退出的名单，没有停止意图')
    await state.step(id, { type: 'continue', laps: 1 })
    check(state.get(id).room.waiting === 'talk', '继续聊')
    await stuckExit(state, id)
    await state.step(id, { type: 'wrap_up' })
    await stuckExit(state, id)
    check((await state.controller.act(id, { type: 'end' })).ok, '可以结束')
    await until(() => state.get(id).status === 'concluded' && !state.controller.closing.has(id), 'concluded')
    state.controller.store.update(id, { stopState: 'failed', blockedReason: '进程没退出' })
    check((await state.controller.act(id, { type: 'reopen' })).ok && state.get(id).status === 'waiting_user' && !state.get(id).stopState, '结束时没退干净也能重开')
    state.controller.store.update(id, { stopState: 'failed', stopReason: 'user_pause', room: { ...state.get(id).room, waiting: 'paused' } })
    check((await state.controller.resume(id)).ok, '暂停态挂着这个状态也能继续')
    await state.settle(id)
    await state.controller.cancel(id)
  })

  await scenario('[甲 P0-1] 结束时没退干净的会，重启收口失败也不能变成「用户点了停止」', async () => {
    const { state, broken } = await leaky()
    const id = await state.toTalk()
    await stuckExit(state, id)
    await state.step(id, { type: 'wrap_up' })
    await stuckExit(state, id)
    await state.act(id, { type: 'end' })
    await until(() => state.get(id).status === 'concluded' && !state.controller.closing.has(id), 'concluded')
    state.controller.store.update(id, { stopState: 'failed', blockedReason: '进程没退出' })
    broken.cancel = true
    state.open()
    state.controller.recover()
    await sleep(120)
    check(state.get(id).status === 'concluded' && state.get(id).stopState === 'failed' && state.get(id).stopIntent !== 'cancel', `仍是可直接重开的状态（intent=${state.get(id).stopIntent}）`)
    broken.cancel = false
    check((await state.controller.act(id, { type: 'reopen' })).ok, '进程退出后能重开')
  })

  await scenario('[甲 P1-5] 看一遍之后重开，下一圈编号接着最后一圈', async () => {
    const state = fixture()
    const id = await state.toTalk()
    await state.step(id, { type: 'continue', laps: 3 })
    await state.step(id, { type: 'wrap_up' })
    await state.step(id, { type: 'end' })
    await state.step(id, { type: 'reopen' })
    await state.step(id, { type: 'continue', laps: 1 })
    check(state.get(id).room.section.kind === 'lap' && state.get(id).room.section.n === 5, `第 5 圈（${state.get(id).room.section.n}）`)
  })

  await scenario('[甲 P2-1] 撤回用户的决定：回到待确认并留痕', async () => {
    const state = fixture()
    state.respond = (call) => (call.section.kind === 'first' && call.agentId === 'ag_a' ? speech('记。', { ops: [{ op: 'add', title: '范围', text: '两张图', reason: '够试' }] }) : defaultRespond(call))
    const id = await state.toTalk()
    await state.act(id, { type: 'decide_entry', entryId: 'E1', version: 1 })
    await state.act(id, { type: 'restore_entry', entryId: 'E1' })
    const entry = state.doc(id).entries[0]
    check(!entry.user && entry.version === 2 && state.get(id).room.counts.pending === 1 && entry.history.at(-1).reason === '你撤回了决定', `待确认（${entry.history.at(-1).reason}）`)
  })

  await scenario('[乙 6] 座位刷新一次只写一次索引', async () => {
    const state = fixture({ quietMs: 60_000 })
    const gate = defer()
    state.respond = (call) => (call.section.kind === 'lap' && call.agentId === 'ag_a' ? gate.promise : defaultRespond(call))
    const id = await state.toTalk()
    await state.act(id, { type: 'continue', laps: 1 })
    await until(() => state.seat(id, 'ag_a').state === 'speaking', 'speaking')
    await sleep(30)
    const update = state.store.update.bind(state.store)
    const writes = []
    state.store.update = (target, patch) => { writes.push(Object.keys(patch).join()); return update(target, patch) }
    state.controller.observeTaskEvent(state.calls.at(-1).taskId, { kind: 'text' })
    await until(() => state.seat(id, 'ag_a').doing === '正在写', 'flushed')
    await sleep(30)
    check(writes.length === 1 && writes[0] === 'activeMs,room', `一次写完（${writes.join(' | ')}）`)
    state.store.update = update
    gate.resolve(speech('好。'))
    await state.settle(id)
  })

  await scenario('[随机] 固定种子几千场：「大家同意」从不虚报，删掉要有该有的同意', async () => {
    let seed = 20261224
    const random = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 1; return Math.floor(seed / 65536) % n }
    const pick = (list) => list[random(list.length)]
    const RUNS = 3000
    const violations = {}
    const report = (key, detail) => { violations[key] ??= detail }
    let agreedSeen = 0
    let removedSeen = 0
    const started = Date.now()
    for (let run = 0; run < RUNS; run++) {
      let doc = docModule.createDoc('m', 'T', 0, run % 2 ? sections : undefined)
      // 独立账本：每条当前内容上谁亲口同意过、谁反对着
      const book = new Map()
      let stamp = 0
      const sync = () => {
        for (const entry of doc.entries) {
          const key = JSON.stringify([entry.title, entry.text, !!entry.removed, entry.removal?.into, entry.removal?.by])
          const page = book.get(entry.id)
          if (!page) book.set(entry.id, { key, stamp: ++stamp, yes: new Set(), no: new Set(), author: entry.history[0]?.by, needsAll: false })
          else if (page.key !== key) Object.assign(page, { key, stamp: ++stamp, yes: new Set(), no: new Set() })
        }
      }
      const yes = (id, member) => { book.get(id).yes.add(member); book.get(id).no.delete(member) }
      sync()
      let snapshot
      const trace = []
      for (let step = 0; step < 18; step++) {
        const member = pick(M)
        const ids = doc.entries.map((entry) => entry.id)
        const id = ids.length ? pick(ids) : 'E1'
        const entry = entryOf(doc, id)
        const version = (entry?.version ?? 1) - (random(10) === 0 ? 1 : 0)
        const other = ids.length ? pick(ids) : 'E2'
        const choice = random(14)
        if (choice === 13 || !snapshot) snapshot = { shown: docModule.reviewVersions(doc, M), stamps: new Map([...book].map(([key, page]) => [key, page.stamp])) }
        if (choice >= 11 && entry) {
          const actions = [
            { type: 'shelve_entry', entryId: id, version: entry.version }, { type: 'restore_entry', entryId: id },
            { type: 'revert_entry', entryId: id, toVersion: 1 + random(entry.version) }, { type: 'decide_entry', entryId: id, version: entry.version },
            { type: 'decide_entry', entryId: id, version: entry.version, option: pick(M) }, { type: 'edit_entry', entryId: id, version: entry.version, title: entry.title, text: random(2) ? entry.text : `u${step}` }
          ]
          const action = pick(actions)
          const result = docModule.applyUserAction(doc, action, { at: clock++, kind: 'review', target: 'document', memberIds: M, nameOf: (name) => name })
          if (result.ok) doc = result.doc
          trace.push(`user ${action.type} ${id}`)
          sync()
          // 拿回来、退回旧版按规定清空表态，哪怕内容和原来一样
          if (result.ok && (action.type === 'restore_entry' || action.type === 'revert_entry')) Object.assign(book.get(id), { stamp: ++stamp, yes: new Set(), no: new Set() })
        } else {
          let ops
          let final = false
          if (choice === 0) ops = [{ op: 'add', area: random(2) ? 'issue' : 'doc', title: 'N', text: `n${step}`, reason: 'r', ...(random(2) ? { issue: other } : {}) }]
          else if (choice === 1 || choice === 2) ops = [{ op: 'edit', entry: id, version, text: random(3) ? `e${step}` : entry?.text ?? 'x', reason: 'r', ...(random(2) ? { issue: other } : {}) }]
          else if (choice === 3) ops = [{ op: 'remove', entry: id, version, reason: 'r' }]
          else if (choice === 4) ops = [{ op: 'merge', entry: id, version, into: other, reason: 'r' }]
          else if (choice === 5) ops = [{ op: 'object', entry: id, version, reason: 'r', ...(random(4) ? { alternative: `alt${step}` } : {}) }]
          else if (choice === 6 || choice === 7) {
            final = true
            const extra = [[], [], [{ op: 'object', entry: id, version, reason: 'r' }], [{ op: 'agree', entry: 'zzz', version }], [{ op: 'huh' }]]
            ops = [...pick(extra), { op: 'agree_rest' }]
          } else ops = [{ op: 'agree', entry: id, version: random(5) ? version : String(version) }]
          const before = structuredClone(doc)
          const result = memberOps(doc, member, ops, final ? { section: 'final', shown: snapshot.shown } : {})
          doc = result.doc
          trace.push(`${member} ${JSON.stringify(ops)}`)
          // 删除请求发出时，是否本该要所有人同意
          const removing = result.changes.find((change) => change.ok && (change.op === 'remove' || change.op === 'merge'))
          let needsAll = false
          if (removing) {
            const page = book.get(removing.entryId)
            const source = entryOf(before, removing.entryId)
            needsAll = !!source.original || (removing.op === 'remove' && (page.author !== member || [...page.yes, ...page.no].some((name) => name !== member)))
          }
          sync()
          if (removing) book.get(removing.entryId).needsAll = needsAll
          for (const change of result.changes) {
            if (!change.ok) continue
            if (change.op === 'object') { book.get(change.entryId).yes.delete(member); book.get(change.entryId).no.add(member) }
            else if (change.op !== 'agree_rest') yes(change.entryId, member)
            else {
              const mentioned = new Set(ops.map((op) => op.entry))
              for (const shownId of Object.keys(snapshot.shown)) {
                const page = book.get(shownId)
                if (page && page.stamp === snapshot.stamps.get(shownId) && !mentioned.has(shownId) && !page.no.has(member)) yes(shownId, member)
              }
            }
          }
          for (const old of before.entries) {
            if (old.user && JSON.stringify([old.title, old.text, old.removed, old.user]) !== JSON.stringify([entryOf(doc, old.id).title, entryOf(doc, old.id).text, entryOf(doc, old.id).removed, entryOf(doc, old.id).user])) report('用户定下的被成员改了', trace.join('\n'))
          }
        }
        for (const item of doc.entries) {
          const { status } = shared.resolveEntry(doc, item, M)
          const said = (target, name) => book.get(target).yes.has(name)
          if (status === 'agreed') {
            agreedSeen++
            const live = item.area === 'issue' && !item.removed ? (item.linkedIds ?? []).filter((linkedId) => shared.resolveEntry(doc, entryOf(doc, linkedId), M).status !== 'removed') : []
            if (!M.every((name) => said(item.id, name) || (live.length && live.every((linkedId) => said(linkedId, name))))) report(live.length ? '有关联的问题虚报同意' : '条目虚报同意', trace.join('\n'))
          }
          if (status === 'removed' && !item.user) {
            removedSeen++
            if (book.get(item.id).needsAll && !M.every((name) => said(item.id, name))) report('没经大家同意就删掉了', trace.join('\n'))
          }
        }
        if (Object.keys(violations).length) break
      }
      if (Object.keys(violations).length) break
    }
    const spent = Date.now() - started
    check(!Object.keys(violations).length, `${RUNS} 场无虚报${Object.keys(violations).length ? `：${Object.entries(violations).map(([key, detail]) => `${key}\n${detail}`).join('\n')}` : ''}`)
    check(agreedSeen > 500 && removedSeen > 500 && spent < 10_000, `确实走到了同意（${agreedSeen}）与删除（${removedSeen}），${spent}ms`)
  })

} catch (error) {
  console.error(error)
  process.exitCode = 1
  check(false, `套件异常中止：${error.message}`)
}
await kit.finish('meeting room v3')

process.exit(process.exitCode || 0)
