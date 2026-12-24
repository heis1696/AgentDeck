import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-meeting-history-'))
let total = 0
const failures = []
const check = (condition, label) => {
  total++
  console.log(`  ${condition ? 'OK' : 'FAIL'} ${label}`)
  if (!condition) {
    process.exitCode = 1
    failures.push(label)
  }
}

try {
  const outfile = path.join(temporary, 'meeting-context.cjs')
  await build({ entryPoints: [path.join(root, 'src/main/meeting-context.ts')], outfile, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'silent' })
  const { assembleRoomHistory, chairTurnIds, publicTurns, publicVersion } = await import(pathToFileURL(outfile).href)
  const storeOut = path.join(temporary, 'meeting-store.cjs')
  await build({ entryPoints: [path.join(root, 'src/main/meeting-store.ts')], outfile: storeOut, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'silent' })
  const { MeetingStore } = await import(pathToFileURL(storeOut).href)
  const meeting = { id: 'meeting_history_fixture' }
  const options = (extra = {}) => ({ kind: 'idea', nameOf: (id) => id, ...extra })
  const makeFixture = (details) => {
    const byId = new Map(details.map((turn) => [turn.id, turn]))
    const index = details.map(({ body, bodyError, ...turn }) => turn)
    const store = {
      turns: (meetingId) => meetingId === meeting.id ? index.map((turn) => ({ ...turn })) : [],
      getTurn: (meetingId, turnId) => meetingId === meeting.id && byId.has(turnId) ? { ...byId.get(turnId) } : null
    }
    return { store, details, byId }
  }
  const makeTurn = (id, sequence, body, overrides = {}) => ({
    id, meetingId: meeting.id, round: 3, phase: 'lap', purpose: 'speech', agentId: 'member',
    officeTaskId: '', status: 'done', sequence, publicVersion: sequence, body,
    speaker: { name: 'Fixture member', role: 'member', platform: 'smoke' }, ...overrides
  })

  console.log('\n[1000-turn long-history assembly]')
  const details = []
  for (let index = 0; index < 1000; index++) {
    const id = `turn_${String(index).padStart(4, '0')}`
    const segment = `turn-${index}|quote="|slash=\\|zh=\u4e2d\u6587|emoji=\ud83d\ude42|line next end`
    const body = segment.repeat(Math.ceil(4096 / segment.length))
    details.push(makeTurn(id, index + 1, body, index === 996 ? { purpose: 'chair', agentId: 'user' } : {}))
  }
  const failedTurn = makeTurn('failed_high_version', 1001, undefined, { status: 'failed', publicVersion: 9001 })
  const fixture = makeFixture([...details.slice().reverse(), failedTurn])
  const sourceIds = details.map((turn) => turn.id)
  const originalBodies = new Map(details.map((turn) => [turn.id, turn.body]))
  const inputBodyCodeUnits = details.reduce((sum, turn) => sum + turn.body.length, 0)
  const started = performance.now()
  const baseline = assembleRoomHistory(fixture.store, meeting.id, options())
  const elapsedMs = performance.now() - started
  const again = assembleRoomHistory(fixture.store, meeting.id, options())
  check(again.text === baseline.text && JSON.stringify(again.delivery) === JSON.stringify(baseline.delivery), 'assembly reproduces identical context and audit metadata')
  const bodiesIn = (text) => details.every((turn) => text.includes(turn.body.replace(/\n/g, '\n> ')))
  check(bodiesIn(baseline.text), 'all 1000 bodies are complete in the delivered history')
  check(baseline.text.length === baseline.delivery.compression.originalLength && baseline.delivery.compression.keptLength === baseline.text.length, 'no host character limit or truncation')
  check(baseline.delivery.sourceTurnIds.join() === sourceIds.join(), 'source IDs include all done turns in stable sequence order')
  check(publicVersion(fixture.store, meeting.id) === 9001 && baseline.delivery.publicVersion === 1000, 'public version counts every indexed turn, delivery records what was actually sent')
  check(baseline.delivery.chairTurnIds.join() === 'turn_0996' && chairTurnIds(fixture.store, meeting.id).join() === 'turn_0996', 'user turn IDs remain available and stable')
  check(publicTurns(fixture.store, meeting.id).length === 1000, 'publicTurns remains an available complete export')
  check(baseline.delivery.compressions.length === 0 && baseline.delivery.omittedTurnIds.length === 0, 'long history is neither excerpted nor omitted')
  check(details.every((turn) => fixture.byId.get(turn.id).body === originalBodies.get(turn.id)), 'assembly never mutates stored source bodies')
  const delta = assembleRoomHistory(fixture.store, meeting.id, options({ deliveredTurnIds: new Set(sourceIds.slice(0, 990)) }))
  check(delta.incremental && !delta.text.includes('turn-989|') && delta.text.includes('turn-990|') && delta.delivery.sourceTurnIds.length === 1000, 'incremental delivery sends only unseen turns while auditing all sources')

  const data = path.join(temporary, 'real-store')
  const bodies = path.join(data, 'meetings/bodies', meeting.id)
  fs.mkdirSync(bodies, { recursive: true })
  const indexed = fixture.details.map(({ body, ...turn }) => ({ ...turn, version: turn.sequence, bodyVersion: body === undefined ? undefined : turn.sequence }))
  for (const turn of fixture.details) if (turn.body !== undefined) fs.writeFileSync(path.join(bodies, turn.id + '.json'), JSON.stringify({ schemaVersion: 1, meetingId: meeting.id, turnId: turn.id, body: turn.body, bodyVersion: turn.sequence, updatedAt: 1 }))
  fs.writeFileSync(path.join(data, 'meetings/index.json'), JSON.stringify({ schemaVersion: 1, meetings: [{ ...meeting, turnVersion: 1001, publicVersion: 9001 }], turns: indexed }))
  const realStore = new MeetingStore(data)
  check(assembleRoomHistory(realStore, meeting.id, options()).text === baseline.text, 'real filesystem-backed store assembles the same 1000-turn history')
  let page = realStore.readTurns(meeting.id, { limit: 200 })
  const pagedIds = page.turns.map((turn) => turn.id)
  let pages = 1
  while (page.hasMore) {
    page = realStore.readTurns(meeting.id, { limit: 200, cursor: page.nextCursor })
    pagedIds.push(...page.turns.map((turn) => turn.id))
    pages++
  }
  check(pagedIds.length === 1001 && new Set(pagedIds).size === 1001 && pages === 6, 'fixed-watermark real-store pagination includes every indexed turn exactly once')
  const indexBytes = JSON.stringify(realStore.turns(meeting.id)).length
  check(!JSON.stringify(realStore.list()).includes('quote=') && indexBytes < inputBodyCodeUnits / 8, 'list and broadcast metadata exclude multi-megabyte authoritative bodies')
  console.log(`METRICS ${JSON.stringify({ sourceTurns: details.length, inputBodyCodeUnits, historyChars: baseline.text.length, assemblyMs: Number(elapsedMs.toFixed(2)), indexBytes, pages })}`)

  console.log('\n[reports, missing body and legacy records]')
  const report = '要点开头。' + 'x'.repeat(1000) + 'REPORT_TAIL'
  const reportFixture = makeFixture([makeTurn('with_report', 1, `结论。\n<meeting-report title="长报告">${report}</meeting-report>\n<meeting-data>{"ops":[]}</meeting-data>`)])
  const withReport = assembleRoomHistory(reportFixture.store, meeting.id, options({ reportPath: (id) => `/reports/${id}.md` }))
  check(withReport.text.includes('结论。') && withReport.text.includes('/reports/with_report.md') && !withReport.text.includes('REPORT_TAIL') && !withReport.text.includes('meeting-data'), 'long reports become title, gist and path; operation data is not replayed')
  check(withReport.delivery.compressions.length === 1 && withReport.delivery.compressions[0].source === 'with_report' && withReport.delivery.compressions[0].originalLength === report.length, 'the compression ledger records the shortened report')

  const missingFixture = makeFixture([makeTurn('missing_public_body', 1, undefined)])
  let missingRejected = false
  try { assembleRoomHistory(missingFixture.store, meeting.id, options()) } catch { missingRejected = true }
  check(missingRejected, 'a public version with unavailable body fails explicitly instead of fabricating text')

  const legacyFixture = makeFixture([makeTurn('legacy_without_body', 1, undefined, { publicVersion: undefined, summary: 'legacy index summary' })])
  check(assembleRoomHistory(legacyFixture.store, meeting.id, options()).text.includes('legacy index summary'), 'legacy records without bodies keep only their explicit historical summary')
} finally {
  fs.rmSync(temporary, { recursive: true, force: true })
}

console.log(`\n${total - failures.length}/${total} checks passed`)
if (failures.length) console.error(`Failed: ${failures.join('; ')}`)
