import assert from 'node:assert/strict'
import { buildSync } from 'esbuild'
import { createRequire } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
const dir = fs.mkdtempSync(path.join(os.tmpdir(),'agentdeck-billing-'))
const require = createRequire(import.meta.url)
try {
  buildSync({entryPoints:['usage','billing','backends/opencode-server'].map(name=>`src/main/${name}.ts`),entryNames:'[name]',outdir:dir,format:'cjs',platform:'node',bundle:true})
  const {aggregateUsage}=require(path.join(dir,'usage.js'))
  const {createBillingReconciler,readNativeUsage}=require(path.join(dir,'billing.js'))
  const {createOpencodeServerBackend}=require(path.join(dir,'opencode-server.js'))
  const usage=(data)=>({kind:'usage',data})
  const thread=(session,input,cache)=>usage({usageScope:'session',usageSessionId:session,input_tokens:input,cached_input_tokens:cache,output_tokens:2})
  const agg=aggregateUsage([thread('a',100,30),thread('a',250,70),thread('a',250,70),thread('b',10,7)],'codex')
  assert.deepEqual([agg.totalTokens,agg.cacheReadTokens,agg.outputTokens],[264,77,4])
  assert.equal(agg.costReported,false)
  const claude=[usage({costUsd:2,input_tokens:2,output_tokens:1}),usage({costUsd:5,input_tokens:3,output_tokens:2})]
  assert.equal(aggregateUsage(claude,'claude','2.1.277').costUsd,5)
  assert.equal(aggregateUsage(claude,'claude','2.1.276').costUsd,7)
  assert.equal(aggregateUsage(claude,'claude').costReported,false)
  assert.equal(aggregateUsage(claude,'claude','2.1.277').totalTokens,8)
  assert.equal(aggregateUsage([usage({durationMs:900})]).tokensReported,false)
  assert.equal(aggregateUsage([usage({costUsd:0})]).costReported,true)

  // Same finished part arrives once over SSE and again via the concurrent read-side poll.
  const sid='s1',step={id:'part-1',type:'step-finish',cost:0.25,tokens:{input:4,output:3,reasoning:2,cache:{read:10,write:1}}}
  const events=[];let submissions=0, started
  const fetch=async(input)=>{
    const url=new URL(input)
    if(url.pathname==='/session/s1/prompt_async'){submissions++;started=Date.now();return new Response(null,{status:204})}
    if(url.pathname==='/event'){while (!submissions) await new Promise(r=>setTimeout(r,10));return new Response(`data: ${JSON.stringify({id:'wire:1',type:'message.part.updated',properties:{sessionID:sid,part:step}})}\n\n`)}
    if(url.pathname==='/session/s1/message'){
      // A resumed session takes a history snapshot before sending the prompt.
      if (!submissions) return Response.json([])
      await new Promise(r=>setTimeout(r,60));return Response.json([{info:{id:'m',role:'assistant',time:{created:started,completed:Date.now()}},parts:[step,{id:'txt',type:'text',text:'done'}]}])}
    throw Error('Unexpected request: '+url.pathname)
  }
  const server=createOpencodeServerBackend({baseUrl:'http://fixture',skipVersionProbe:true,fetch})
  const session=await server.start({prompt:'hello',workdir:dir,mode:'build',resumeSessionId:sid,idleTimeoutMs:5000,events:{onEvent:e=>events.push(e),onTurnEnd(){}}})
  await session.detach()
  const steps=aggregateUsage(events,'opencode');assert.deepEqual([submissions,steps.turns,steps.totalTokens,steps.inputTokens,steps.costUsd],[1,1,20,15,.25])

  const {zstdCompressSync}=await import('node:zlib')
  const fixtureRoot=path.join(dir,'native'), folder=path.join(fixtureRoot,'ws','abc')
  fs.mkdirSync(folder,{recursive:true});process.env.AGENTDECK_DSH_SESSIONS_ROOT=fixtureRoot
  const row=(seq,time)=>({type:'assistant/message',seq,time,data:{usage:{inputTokens:2,cacheReadTokens:10,outputTokens:4,reasoningTokens:3}}})
  fs.writeFileSync(path.join(folder,'session.jsonl.zstd'),Buffer.concat([row(1,12),row(1,12),row(2,14),row(3,30)].map(e=>zstdCompressSync(Buffer.from(JSON.stringify(e)+'\n')))))
  const task={id:'t',backend:'dsh',sessionId:'abc',createdAt:10,endedAt:20,eventCount:12,status:'done'}
  const reader=rows=>readNativeUsage(rows,path.resolve('src/main/billing-native.cjs'))
  const native=await reader([task]);assert.equal(native.t.totalTokens,32)
  let writes=0
  const store={list:()=>[task],readEvents:()=>[],transaction:fn=>fn({get:()=>task,update:(_id,patch)=>{Object.assign(task,patch);writes++}})}
  await createBillingReconciler(store,reader)();await createBillingReconciler(store,reader)()
  assert.equal(writes,1);assert.equal(task.usage.costReported,false)
  await createBillingReconciler(store,async()=>{task.runId='new';task.status='running';return {t:{totalTokens:999}}})()
  assert.equal(writes,1)
  console.log('Billing smoke passed: resume scopes, unknown and zero, SSE/poll, native zstd, time bounds, idempotency and concurrent follow-up.')
} finally { fs.rmSync(dir,{recursive:true,force:true}) }
