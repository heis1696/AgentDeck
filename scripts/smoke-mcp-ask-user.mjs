import { strict as assert } from 'node:assert'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out', 'smoke-user-question.cjs')
await build({ entryPoints: [path.join(root, 'src/shared/user-question.ts')], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const { normalizeUserQuestionRequest, formatUserQuestionAnswer } = await import(pathToFileURL(outfile).href)
const request = normalizeUserQuestionRequest({ title: '  Plan  ', questions: [
  { question: 'Choose', options: [{ label: 'A', recommended: true }, { label: 'B' }] },
  { question: 'Features', options: [{ label: 'X' }, { label: 'Y' }], multiSelect: true, allowCustom: true }
] })
assert.equal(request.title, 'Plan')
const pending = { ...request, questionId: 'q1', status: 'pending', createdAt: 1 }
const formatted = formatUserQuestionAnswer(pending, [{ selected: ['A'] }, { selected: ['X', 'Y'], custom: 'extra' }])
assert.match(formatted, /A/)
assert.match(formatted, /X、Y、补充：extra/)
for (const invalid of [
  {}, { questions: [] }, { questions: [{ question: 'Q', options: [] }] },
  { questions: [{ question: 'Q', options: [{ label: 'A' }, { label: 'A' }] }] },
  { questions: [{ question: 'Q', options: [{ label: 'A' }], multiSelect: 'yes' }] }
]) assert.throws(() => normalizeUserQuestionRequest(invalid))
for (const invalid of [
  [], [{ selected: ['unknown'] }, { selected: ['X'] }],
  [{ selected: ['A', 'B'] }, { selected: ['X'] }],
  [{ selected: [] }, { selected: ['X'] }],
  [{ selected: ['A'], custom: 'not allowed' }, { selected: ['X'] }],
  [{ selected: ['A'] }, { selected: ['X', 'X'] }]
]) assert.throws(() => formatUserQuestionAnswer(pending, invalid))
console.log('PARTIAL: user-question data validation passed; MCP, runner and UI are not covered')
