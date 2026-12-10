import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-question-persistence-'))
try {
  const outfile = path.join(temp, 'store.cjs')
  await build({
    entryPoints: [path.join(root, 'src/main/store.ts')], outfile,
    bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron']
  })
  const { TaskStore, migrateTaskRecord } = await import(pathToFileURL(outfile).href)
  const dataDir = path.join(temp, 'data')
  const store = new TaskStore(dataDir)
  const pending = {
    questionId: 'question-1', status: 'pending', title: 'Choose a path',
    description: 'Please select options', createdAt: 1700000000000,
    questions: [
      { question: 'Choose one', options: [
        { label: 'First', description: 'Recommended option', recommended: true },
        { label: 'Second', recommended: false }
      ], multiSelect: false, allowCustom: true },
      { question: 'Choose several', options: [{ label: 'Alpha' }, { label: 'Beta' }], multiSelect: true, allowCustom: true }
    ]
  }
  const answered = {
    ...pending, questionId: 'question-2', status: 'answered', answeredAt: 1700000000100,
    answers: [{ selected: ['First'], custom: 'details' }, { selected: ['Alpha', 'Beta'] }]
  }
  const cancelled = { ...pending, questionId: 'question-3', status: 'cancelled' }
  const records = [pending, answered, cancelled].map((question) => {
    const task = store.create({ title: question.questionId, prompt: 'Prompt', workdir: '', backend: 'fake' })
    store.update(task.id, { pendingQuestion: question })
    return { id: task.id, question }
  })
  const reopened = new TaskStore(dataDir)
  for (const { id, question } of records) {
    assert.deepStrictEqual(reopened.get(id)?.pendingQuestion, question, `${question.status} survives restart`)
  }
  console.log('OK pending, answered and cancelled questions survive restart with every field')

  const invalidQuestions = [
    ['missing ID', { ...pending, questionId: undefined }],
    ['blank ID', { ...pending, questionId: '  ' }],
    ['invalid status', { ...pending, status: 'unknown' }],
    ['empty options', { ...pending, questions: [{ question: 'Choose', options: [] }] }],
    ['duplicate labels', { ...pending, questions: [{ question: 'Choose', options: [{ label: 'Same' }, { label: 'Same' }] }] }],
    ['invalid createdAt', { ...pending, createdAt: Infinity }],
    ['invalid answeredAt', { ...answered, answeredAt: 0 }],
    ['invalid answers', { ...answered, answers: {} }],
    ['null question', null]
  ]
  const base = { id: 'task-1', title: 'Kept title', prompt: 'Kept prompt', workdir: '', backend: 'fake', status: 'done', createdAt: 123, eventCount: 0, result: 'Kept result' }
  for (const [label, question] of invalidQuestions) {
    const migrated = migrateTaskRecord({ ...base, pendingQuestion: question })
    assert.ok(migrated, `${label}: task survives`)
    assert.equal(Object.hasOwn(migrated, 'pendingQuestion'), false, `${label}: invalid question removed`)
    for (const [key, value] of Object.entries(base)) assert.deepStrictEqual(migrated[key], value, `${label}: ${key} preserved`)
  }
  console.log('OK invalid questions are removed without losing task fields')
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
