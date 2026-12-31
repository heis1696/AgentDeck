// 换壳与壳回滚的执行：主进程退出后，由 userData 里的 helper 副本替换应用目录的文件。
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { listAgedFiles, sweepOldShellDirs, walkRel } from './shell'

/** 放置顺序：普通文件 → asar → exe */
function placeOrder(rel: string): number {
  if (/^AgentDeck\.exe$/i.test(rel)) return 2
  if (/^resources[/\\]app\.asar$/i.test(rel)) return 1
  return 0
}

/** helper 以 node 模式运行 exe 所需的文件；缺失的跳过，由试运行兜底 */
const HELPER_FILES = ['icudtl.dat', 'v8_context_snapshot.bin', 'snapshot_blob.bin', 'ffmpeg.dll']

/** 清理用过的 helper 副本；仍在运行的删不掉，留待下次 */
export function sweepSwapHelpers(userDataDir: string): void {
  const dir = path.join(userDataDir, 'hot-shell')
  let names: string[]
  try { names = fs.readdirSync(dir) } catch { return }
  for (const name of names) {
    if (!/^(?:helper-bin-\d+|finisher-bin|swap-(?:helper-\d+\.cjs|job-\d+\.json))$/.test(name)) continue
    try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }) } catch { /* 占用：下次再试 */ }
  }
}

/** 启动后清扫上次换壳的残留 */
export function sweepShellLeftovers(appDir: string, userDataDir: string): void {
  sweepOldShellDirs(appDir)
  sweepSwapHelpers(userDataDir)
}

/**
 * 把当前 exe 及其数据文件复制到 userData 供 helper 使用，返回 helper 的 exe 路径。
 * helper 不能直接用应用目录里的 exe：它会映射并锁住 icudtl.dat 与 V8 快照，这两个文件换不掉，
 * 跨 Electron 大版本时新 exe 配旧数据文件会启动即崩（0.63.0 升级演练实证）。
 * 必须在改动应用目录之前调用；失败抛错，此时应用目录保持原样。
 */
export function prepareSwapHelper(appDir: string, userDataDir: string): string {
  sweepSwapHelpers(userDataDir)
  const bin = path.join(userDataDir, 'hot-shell', `helper-bin-${Date.now()}`)
  const exe = path.join(bin, path.basename(process.execPath))
  try {
    fs.mkdirSync(bin, { recursive: true })
    fs.copyFileSync(process.execPath, exe)
    for (const name of HELPER_FILES) {
      const source = path.join(appDir, name)
      if (fs.existsSync(source)) fs.copyFileSync(source, path.join(bin, name))
    }
    execFileSync(exe, ['-e', 'process.exit(0)'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'ignore', windowsHide: true, timeout: 60_000
    })
    return exe
  } catch (error) {
    try { fs.rmSync(bin, { recursive: true, force: true }) } catch { /* 下次准备时再清 */ }
    throw new Error(`更新助手无法启动，应用未做任何改动（${(error as NodeJS.ErrnoException).code ?? '试运行失败'}）`)
  }
}

interface SwapJob {
  /** src 移到 dst；dst 原有内容改名为 <dst>.old-<ts> */
  moves: Array<{ src: string; dst: string }>
  parentPid: number
  exe: string
  args: string[]
  log: string
  /** 成功后删除的 staging 目录 */
  stagedDir?: string
  /** 失败还原时一并恢复的热更指针；null = 原本不存在 */
  pointers: Array<{ file: string; content: string | null }>
}

// 等主进程退出 → 逐个替换（全部留备份）→ 试运行新 exe → 失败则整体还原。
// 无论成败最后都会拉起应用，不留下新旧混装的目录。
const HELPER_SCRIPT = String.raw`const fs=require('node:fs'),path=require('node:path'),{spawn,spawnSync}=require('node:child_process')
process.noAsar=true
const job=JSON.parse(fs.readFileSync(process.argv[2],'utf8'))
const log=(m)=>{try{fs.appendFileSync(job.log,new Date().toISOString()+' '+m+'\n')}catch{}}
const sleep=(ms)=>new Promise((r)=>setTimeout(r,ms))
const alive=(pid)=>{try{process.kill(pid,0);return true}catch(e){return e.code==='EPERM'}}
const launch=(args)=>{const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;log('launching '+args.join(' '));spawn(job.exe,args,{detached:true,stdio:'ignore',env}).unref();setTimeout(()=>process.exit(0),1000)}
const FALLBACK=['--agentdeck-relaunch-retry']
const ts=Date.now(),done=[]
const place=(m)=>{
  const bak=fs.existsSync(m.dst)?m.dst+'.old-'+ts:null
  fs.mkdirSync(path.dirname(m.dst),{recursive:true})
  if(bak)fs.renameSync(m.dst,bak)
  try{fs.renameSync(m.src,m.dst)}catch(e){if(bak)fs.renameSync(bak,m.dst);throw e}
  done.push({...m,bak})
}
const restore=(m)=>{
  if(!m.undone){fs.renameSync(m.dst,m.src);m.undone=true}
  if(m.bak)fs.renameSync(m.bak,m.dst)
}
const retry=async(items,run)=>{
  let left=items
  for(let i=0;i<240&&left.length;i++){
    if(i)await sleep(500)
    const failed=[]
    for(const item of left){try{run(item)}catch(e){failed.push(item);if(i%20===0)log('retry '+item.dst+': '+e.code)}}
    left=failed
  }
  return left
}
const undo=async()=>{
  log('restoring '+done.length+' files')
  const left=await retry([...done].reverse(),restore)
  for(const p of job.pointers){try{if(p.content===null)fs.rmSync(p.file,{force:true});else fs.writeFileSync(p.file,p.content)}catch(e){log('pointer '+e.code)}}
  log(left.length?'restore incomplete: '+left.map((m)=>m.dst).join(', '):'restored')
}
;(async()=>{
  log('start; waiting pid '+job.parentPid+'; '+job.moves.length+' files')
  while(alive(job.parentPid))await sleep(200)
  const left=await retry(job.moves,place)
  let ok=!left.length
  if(ok){
    const probe=spawnSync(job.exe,['-e','process.exit(0)'],{stdio:'ignore',windowsHide:true,timeout:60000})
    // 超时多半是杀毒软件在扫描新文件，不算失败
    ok=probe.status===0||(probe.error&&probe.error.code==='ETIMEDOUT')
    log('probe status='+probe.status+(probe.error?' '+probe.error.code:''))
  }else log('still locked: '+left.map((m)=>m.dst).join(', '))
  if(!ok){await undo();launch(FALLBACK);return}
  if(job.stagedDir){try{fs.rmSync(job.stagedDir,{recursive:true,force:true})}catch{}}
  log('done')
  launch(job.args)
})().catch(async(e)=>{log('FATAL '+e.message);try{await undo()}catch{}launch(FALLBACK)})
`

function spawnHelper(helperExe: string, appDir: string, userDataDir: string, job: Pick<SwapJob, 'moves' | 'parentPid' | 'args' | 'stagedDir'>): void {
  const dir = path.join(userDataDir, 'hot-shell')
  const ts = Date.now()
  const script = path.join(dir, `swap-helper-${ts}.cjs`)
  const jobFile = path.join(dir, `swap-job-${ts}.json`)
  const pointers = ['hot-app', 'hot-renderer'].map((name) => {
    const file = path.join(userDataDir, name, 'current.json')
    return { file, content: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null }
  })
  const full: SwapJob = {
    ...job, pointers,
    moves: [...job.moves].sort((a, b) => placeOrder(path.relative(appDir, a.dst)) - placeOrder(path.relative(appDir, b.dst))),
    exe: path.join(appDir, path.basename(process.execPath)),
    log: path.join(dir, 'swap-helper.log')
  }
  fs.writeFileSync(script, HELPER_SCRIPT)
  fs.writeFileSync(jobFile, JSON.stringify(full))
  // detached 必须：Chromium 主进程把子进程纳入 KILL_ON_JOB_CLOSE 的 Job，app 退出即团灭；
  // libuv detached 带 CREATE_BREAKAWAY_FROM_JOB 逃逸（实测非 detached 的 helper 活不过 app 退出）
  spawn(helperExe, [script, jobFile], {
    detached: true, stdio: 'ignore', cwd: dir, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  }).unref()
}

/**
 * §5.3 换壳：主进程退出后由 helper 把 staging 全部就位并拉起新壳。
 * 必须在改写热更指针之前调用，helper 要记下原指针用于还原。
 */
export function spawnSwapHelper(helperExe: string, appDir: string, stagedDir: string, parentPid: number, version: string, userDataDir: string): void {
  spawnHelper(helperExe, appDir, userDataDir, {
    parentPid, stagedDir,
    moves: walkRel(stagedDir).map((rel) => ({ src: path.join(stagedDir, ...rel.split('/')), dst: path.join(appDir, ...rel.split('/')) })),
    args: ['--agentdeck-hot-applied', version, '--agentdeck-relaunch-retry']
  })
}

/**
 * 壳回滚（§6）：把最新一批 .old-<ts> 文件整批换回来。运行中的 exe 会锁住数据文件，
 * 在本进程里逐个改名会停在新旧混装的半途，所以同样交给 helper。
 * 调用方随后清指针并退出，由 helper 拉起旧壳。
 */
export function spawnShellRollback(helperExe: string, appDir: string, parentPid: number, userDataDir: string): void {
  const newest = listAgedFiles(appDir)[0]
  if (!newest) throw new Error('没有可回退的应用版本')
  spawnHelper(helperExe, appDir, userDataDir, {
    parentPid,
    moves: newest.files.map((src) => ({ src, dst: src.replace(/\.old-\d+$/, '') })),
    args: ['--agentdeck-relaunch-retry']
  })
}
