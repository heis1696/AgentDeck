import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-meeting-public-ipc-'))
const handlers = new Map()
globalThis.meetingPublicIpcHandlers = handlers
let count = 0
const check = (condition, label) => {
  count++
  console.log(`  ${condition ? 'OK' : 'FAIL'} ${label}`)
  if (!condition) process.exitCode = 1
}
const rejects = (callback) => { try { callback(); return false } catch { return true } }
try {
  const outfile = path.join(temporary, 'ipc.cjs')
  await build({ entryPoints: [path.resolve('src/main/ipc/meetings.ts')], outfile, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent', plugins: [{ name: 'fixture-electron', setup(plugin) {
    plugin.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'fixture-electron' }))
    plugin.onLoad({ filter: /.*/, namespace: 'fixture-electron' }, () => ({ contents: 'export const ipcMain = { handle: (channel, handler) => globalThis.meetingPublicIpcHandlers.set(channel, handler) }', loader: 'js' }))
  } }] })
  const { parseMeetingRoomCreate, parseMeetingAction, parseMeetingExportTarget, parseMeetingTurnQuery, registerMeetingIpc } = await import(pathToFileURL(outfile).href)
  check(Object.keys(parseMeetingTurnQuery(undefined)).length === 0, 'missing optional query becomes a default page')
  const query = { afterSequence: 0, afterVersion: 7, limit: 2, cursor: 'cursor' }
  check(JSON.stringify(parseMeetingTurnQuery(query)) === JSON.stringify(query), 'validated query preserves the incremental and pagination parameters')
  for (const input of [null, [], 'query', { body: true }, { afterVersion: -1 }, { afterVersion: 1.5 }, { afterSequence: Number.MAX_SAFE_INTEGER + 1 }, { limit: 0 }, { limit: 501 }, { limit: NaN }, { cursor: '' }, { cursor: 7 }, { cursor: 'x'.repeat(2049) }]) {
    check(rejects(() => parseMeetingTurnQuery(input)), `invalid public-query shape rejected: ${JSON.stringify(input)?.slice(0, 80)}`)
  }
  // v3 create & action IPC DTO validation
  const base = { issueId: 'iss', kind: 'idea', topic: ' 议题 ', participants: [{ agentId: 'alpha', focus: ' 架构 ' }, { agentId: 'beta' }] }
  const created = parseMeetingRoomCreate(base)
  check(created.topic === '议题' && created.participants[0].focus === '架构' && !('sources' in created), 'create DTO trims and keeps only known fields')
  const review = parseMeetingRoomCreate({ ...base, kind: 'review', worry: '联机', sources: [{ type: 'path', path: 'C:/a.md', directory: false }, { type: 'changes', scope: 'branch', base: 'main' }, { type: 'text', title: '稿', text: '内容' }, { type: 'meeting', meetingId: 'm', title: '会' }, { type: 'description', text: '功能' }, { type: 'image', title: '图', dataUrl: 'data:image/png;base64,AAAA' }] })
  check(review.sources.length === 6 && review.worry === '联机', 'create DTO accepts every source type')
  for (const bad of [
    null, { ...base, extra: 1 }, { ...base, kind: 'chat' }, { ...base, topic: ' ' }, { ...base, topic: 'x'.repeat(501) },
    { ...base, participants: [{ agentId: 'a' }] }, { ...base, participants: ['a', 'b', 'c', 'd', 'e'].map((agentId) => ({ agentId })) },
    { ...base, participants: [{ agentId: 'a' }, { agentId: 'a' }] }, { ...base, participants: [{ agentId: 'a', role: 'host' }, { agentId: 'b' }] },
    { ...base, participants: [{ agentId: 'a', focus: 'x'.repeat(501) }, { agentId: 'b' }] },
    { ...base, kind: 'review' }, { ...base, sources: Array(11).fill({ type: 'description', text: 'x' }) },
    { ...base, sources: [{ type: 'url', url: 'x' }] }, { ...base, sources: [{ type: 'path', path: 'C:/a', directory: 'yes' }] },
    { ...base, sources: [{ type: 'changes', scope: 'all' }] }, { ...base, sources: [{ type: 'image', title: 't' }] },
    { ...base, sources: [{ type: 'description', text: 'x'.repeat(4001) }] }, { ...base, sources: [{ type: 'text', title: 't', text: 'x', extra: 1 }] }
  ]) {
    check(rejects(() => parseMeetingRoomCreate(bad)), `invalid create DTO rejected: ${JSON.stringify(bad)?.slice(0, 90)}`)
  }
  for (const action of [
    { type: 'answer', answers: [{ id: 'ask_a', text: '' }] }, { type: 'skip_questions' }, { type: 'confirm_scope', note: '补一句' }, { type: 'say', text: '话' },
    { type: 'continue', laps: 3 }, { type: 'wrap_up' }, { type: 'end' }, { type: 'reopen' }, { type: 'keep_waiting', agentId: 'a' }, { type: 'skip_waiting' },
    { type: 'retry_member', agentId: 'a' }, { type: 'replace_member', agentId: 'a', withAgentId: 'b' }, { type: 'add_entry', title: 't', text: 'x' },
    { type: 'edit_entry', entryId: 'E1', version: 1, title: 't', text: 'x' }, { type: 'decide_entry', entryId: 'E1', version: 1, option: 'current' },
    { type: 'shelve_entry', entryId: 'E1', version: 1 }, { type: 'restore_entry', entryId: 'E1' }, { type: 'revert_entry', entryId: 'E1', toVersion: 1 }, { type: 'discuss_entry', entryId: 'E1' }
  ]) {
    check(parseMeetingAction(action).type === action.type, `action accepted: ${action.type}`)
  }
  for (const bad of [
    null, {}, { type: 'toString' }, { type: 'end', extra: 1 }, { type: 'say', text: '  ' }, { type: 'say', text: 'x'.repeat(20001) },
    { type: 'continue', laps: 0 }, { type: 'continue', laps: 4 }, { type: 'continue', laps: 1.5 }, { type: 'answer', answers: 'x' },
    { type: 'answer', answers: [{ id: 'a', text: 'x', extra: 1 }] }, { type: 'edit_entry', entryId: 'E1', version: 0, title: 't', text: 'x' },
    { type: 'add_entry', area: 'other', title: 't', text: 'x' }, { type: 'replace_member', agentId: 'a' }, { type: 'revert_entry', entryId: 'E1', toVersion: '1' }
  ]) {
    check(rejects(() => parseMeetingAction(bad)), `invalid action rejected: ${JSON.stringify(bad)?.slice(0, 90)}`)
  }
  check(parseMeetingExportTarget('file') === 'file' && parseMeetingExportTarget('project') === 'project' && rejects(() => parseMeetingExportTarget('C:/x')), 'export target is a closed enum')
  const calls = []
  const page = { meetingId: 'meeting_fixture', turns: [], latestVersion: 9, hasMore: false }
  const controller = {
    readTurns: (...args) => { calls.push(['read', ...args]); return page },
    getTurn: (...args) => { calls.push(['detail', ...args]); return null },
    memberExecutions: (...args) => { calls.push(['member', ...args]); return null },
    retryMirrors: (...args) => { calls.push(['mirror', ...args]); return { ok: false, error: 'retained mirror failure', meeting: { body: 'must not broadcast' } } },
    createRoom: async (...args) => { calls.push(['create', ...args]); return { id: 'meeting_fixture' } },
    getDoc: (...args) => { calls.push(['doc', ...args]); return null },
    act: async (...args) => { calls.push(['act', ...args]); return { ok: true, meeting: { id: 'meeting_fixture' } } },
    exportDoc: async (...args) => { calls.push(['export', ...args]); return { ok: false, cancelled: true } }
  }
  registerMeetingIpc({ meetingController: controller, getWindow: () => null })
  check(handlers.get('meetings:read-turns')(null, 'meeting_fixture', { afterVersion: 7, limit: 2 }) === page && calls.at(-1)[2].afterVersion === 7, 'public page route forwards the validated version query and returned watermark')
  check(handlers.get('meetings:get-turn')(null, 'meeting_fixture', 'speech_fixture') === null && calls.at(-1).join() === 'detail,meeting_fixture,speech_fixture', 'detail route keeps both meeting and source-turn identity')
  check(handlers.get('meetings:member-executions')(null, 'meeting_fixture', 'alpha') === null && calls.at(-1).join() === 'member,meeting_fixture,alpha', 'member execution route forwards meeting-scoped identity')
  const mirrorResult = handlers.get('meetings:retry-mirrors')(null, 'meeting_fixture')
  check(mirrorResult.ok === false && mirrorResult.error === 'retained mirror failure' && !('meeting' in mirrorResult), 'mirror retry returns honest status without broadcasting authority bodies')
  await handlers.get('meetings:create-room')(null, base)
  check(calls.at(-1)[0] === 'create' && calls.at(-1)[1].topic === '议题', 'meetings:create-room forwards the validated input')
  check(handlers.get('meetings:get-doc')(null, 'meeting_fixture') === null && calls.at(-1).join() === 'doc,meeting_fixture', 'meetings:get-doc forwards meetingId')
  const acted = await handlers.get('meetings:act')(null, 'meeting_fixture', { type: 'continue', laps: 2 })
  check(acted.ok === true && !('meeting' in acted) && calls.at(-1)[2].laps === 2, 'meetings:act forwards the validated action and returns status only')
  const exported = await handlers.get('meetings:export-doc')(null, 'meeting_fixture', 'project')
  check(exported.cancelled === true && calls.at(-1)[2] === 'project', 'meetings:export-doc forwards the target')
  check(['meetings:create', 'meetings:rule', 'meetings:adopt', 'meetings:approve-action'].every((channel) => !handlers.has(channel)), 'the removed v2 channels are no longer registered')
  check(rejects(() => handlers.get('meetings:read-turns')(null, 7, {})), 'page route rejects a non-string meeting id')
  check(rejects(() => handlers.get('meetings:get-turn')(null, 'meeting_fixture', '')), 'detail route rejects an empty turn id')
  check(rejects(() => handlers.get('meetings:member-executions')(null, 'meeting_fixture', null)), 'member route rejects an invalid agent id')
  console.log(`${process.exitCode ? 'FAIL' : 'PASS'} public meeting IPC: ${count} checks`)
} finally {
  delete globalThis.meetingPublicIpcHandlers
  const resolved = path.resolve(temporary)
  if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith('agentdeck-meeting-public-ipc-')) throw new Error('unsafe fixture cleanup')
  fs.rmSync(resolved, { recursive: true, force: true })
}
