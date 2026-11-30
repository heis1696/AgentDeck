import { buildSync } from 'esbuild'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Preview is read-only. Apply uses the same conditional TaskStore transaction as the desktop app.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const profile = process.argv[2]
if (!profile || !path.isAbsolute(profile) || !fs.existsSync(path.join(profile,'tasks','tasks.json'))) throw Error('Pass an existing absolute AgentDeck profile directory')
const apply = process.argv[3] === '--apply'
if (process.argv[3] && !apply) throw Error('Unrecognized option')
const out = path.join(root, 'out', 'billing-tools')
buildSync({ entryPoints: ['store', 'billing'].map(name=>path.join(root,'src/main',name+'.ts')), bundle:true, platform:'node', format:'cjs', outdir:out, outExtension:{'.js':'.cjs'} })
const require = createRequire(import.meta.url)
const {createBillingReconciler,readNativeUsage} = require(path.join(out,'billing.cjs'))
const {TaskStore} = require(path.join(out,'store.cjs'))
const taskList = () => JSON.parse(fs.readFileSync(path.join(profile,'tasks','tasks.json'),'utf8')).tasks
const prior = taskList()
const preview = new Map(prior.map(task=>[task.id,{...task}]))
const checkedPath = id => {
  if (!/^[a-zA-Z0-9_-]{1,160}$/.test(id)) throw Error('Invalid task ID')
  return path.join(profile,'tasks',id,'events.jsonl')
}
const previewStore = {
  list: () => [...preview.values()],
  readEvents: id => {
    const file = checkedPath(id)
    if (!fs.existsSync(file)) return []
    return fs.readFileSync(file,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line))
  },
  transaction: callback => callback({get:id=>preview.get(id),update:(id,patch)=>Object.assign(preview.get(id),patch)})
}
if (apply) {
  const backup = path.join(profile,`usage-before-reconciliation-${Date.now()}.json`)
  fs.writeFileSync(backup,JSON.stringify(prior.map(({id,runId,eventCount,usage})=>({id,runId,eventCount,usage}))),{flag:'wx',mode:0o600})
  console.log('Usage backup:',backup)
}
const store = apply ? new TaskStore(profile,{recoverRunning:false}) : previewStore
const refresh = createBillingReconciler(store, tasks=>readNativeUsage(tasks,path.join(root,'src/main/billing-native.cjs')))
await refresh()
const rows = store.list()
const changed = rows.filter(task=>JSON.stringify(task.usage)!==JSON.stringify(prior.find(previous=>previous.id===task.id)?.usage)).length
const groups = new Map()
for (const task of rows) {
  const g=groups.get(task.backend) ?? {tasks:0,withTokens:0,input:0,output:0,total:0,estimatedUsd:0,withCost:0}
  g.tasks++; const u=task.usage
  if(u){g.input+=u.inputTokens;g.output+=u.outputTokens;g.total+=u.totalTokens;g.withTokens+=Number(!!u.tokensReported);g.withCost+=Number(!!u.costReported);g.estimatedUsd+=u.costUsd}
  groups.set(task.backend,g)
}
console.log(apply?'Applied':'Preview',changed,'changed tasks');console.table(Object.fromEntries([...groups].map(([name, g]) => [name, {...g, estimatedUsd: g.withCost ? g.estimatedUsd : 'unknown'}])))
