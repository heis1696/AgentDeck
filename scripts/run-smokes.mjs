#!/usr/bin/env node
// smoke 并行运行器。套件定义仍是 package.json 里的 `a && b && c` 串，这里只负责展开、去重、并发与汇总。
//
//   node scripts/run-smokes.mjs smoke:stage6:serial   # 并行跑某个 npm 套件（可写多个）
//   node scripts/run-smokes.mjs --changed             # 按未提交改动选测（含未跟踪文件）
//   node scripts/run-smokes.mjs --changed --base main # 连同相对 main 的已提交改动
//   附加：--deep 枢纽文件不收敛、慢项也跑；--list 只列不跑；--jobs N 并发数
//
// 并发下失败的项会单独重跑一次：重跑通过记为「不稳定」并点名，重跑仍失败才判失败。
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSmokeReach, sharedOutputs } from './lib/smoke-graph.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts;
const LOG_DIR = join(root, 'out', 'smoke-logs');
const TIMINGS = join(root, 'node_modules', '.cache', 'agentdeck-smoke-timings.json');
const JOB_TIMEOUT_MS = 30 * 60_000;

// 断言依赖真实耗时（如 smoke-delegate 要求锁文件 5 秒内算新鲜），抢机器会误报：等并发池清空后逐个单独跑
const EXCLUSIVE = new Set([
  'smoke-event-log.mjs', 'smoke-event-log-slow-probe.mjs', // Both exercise the same lock and flush deadlines.
  'smoke-meeting-runner.mjs', // Includes a 3s bound on session startup during detach recovery.
  'smoke-delegate.mjs', 'smoke-delegate-scenarios.mjs', 'smoke-delegate-followup.mjs', 'smoke-dispatch-ownership.mjs',
  'smoke-delegate-mutation.mjs', 'smoke-auto-merge.mjs', 'smoke-sparse-worktree.mjs', 'smoke-monitor-invariants.mjs', 'smoke-long-running-timeout.mjs',
  'smoke-renderer-data.mjs', 'smoke-renderer-events.mjs', 'smoke-store-performance.mjs', 'smoke-issue-performance.mjs',
]);
// 会建临时 git 仓库的 smoke 同时跑多了会互相拖垮（实测 8 并发时单项从几十秒涨到十分钟并误报超时）
const GIT_SLOTS = 2;
const usesGitRepo = (text) => /['"]init['"]|git init/.test(text);
// 独占机器也要一分钟以上：--changed 只点名，留到合入前跑（改的就是该脚本本身时仍会跑）
const SLOW = new Set([
  'smoke-delegate.mjs', 'smoke-delegate-scenarios.mjs', 'smoke-monitor-invariants.mjs', 'smoke-auto-merge.mjs', 'smoke-delegate-followup.mjs',
  'smoke-delegate-mutation.mjs', 'smoke-dispatch-ownership.mjs', 'smoke-git-realign-guard.mjs', 'smoke-git-ui-core.mjs',
  'smoke-worktree-ownership.mjs', 'smoke-write-scope-runtime.mjs',
]);
// 被这么多 smoke 直接引用的文件视为枢纽，--changed 收敛到 stage6 成员与同名专项
const HUB_LIMIT = 25;

function parseArgs(argv) {
  const opts = { suites: [], changed: false, deep: false, list: false, base: null, jobs: Math.max(2, Math.min(8, availableParallelism() >> 1)) };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--changed') opts.changed = true;
    else if (arg === '--deep') opts.deep = true;
    else if (arg === '--list') opts.list = true;
    else if (arg === '--base') opts.base = argv[++i];
    else if (arg === '--jobs') opts.jobs = Number(argv[++i]);
    else if (arg.startsWith('--')) fail(`未知参数 ${arg}`);
    else opts.suites.push(arg);
  }
  if (!Number.isInteger(opts.jobs) || opts.jobs < 1) fail('--jobs 需要正整数');
  if (opts.changed === opts.suites.length > 0) fail('用法：run-smokes.mjs <npm 套件名…> 或 --changed');
  if (argv.includes('--base') && !opts.base) fail('--base 需要分支或提交');
  return opts;
}

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(2);
}

/** npm 套件 → 去重后的叶子命令 */
function expand(name, seen = new Set(), jobs = new Map()) {
  if (seen.has(name)) return jobs;
  seen.add(name);
  if (!scripts[name]) fail(`package.json 没有脚本 ${name}`);
  for (const command of scripts[name].split('&&').map((part) => part.trim())) {
    const nested = command.match(/^npm run ([\w:-]+)$/);
    if (nested) { expand(nested[1], seen, jobs); continue; }
    const script = command.match(/^node scripts\/([\w-]+\.mjs)$/)?.[1];
    const id = script ? script.replace(/\.mjs$/, '') : name;
    jobs.set(command, { id, command, script });
  }
  return jobs;
}

function git(...args) {
  return execFileSync('git', ['-c', 'core.quotepath=off', ...args], { cwd: root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    .split(/\r?\n/).filter(Boolean);
}

async function selectChanged(opts) {
  let from = 'HEAD';
  if (opts.base) [from] = git('merge-base', opts.base, 'HEAD');
  const changed = [...new Set([...git('diff', '--name-only', from), ...git('ls-files', '--others', '--exclude-standard')])];
  const jobs = new Map();
  const addSuite = (name) => { for (const [key, job] of expand(name)) jobs.set(key, job); };
  const src = changed.filter((f) => f.startsWith('src/'));
  if (src.length) addSuite('typecheck');
  // The platform guard also scans tests, even when a change has no production code.
  if (changed.some((file) => /^(src|scripts|tests?)\//.test(file))) addSuite('check:architecture');
  // DOM 节点直传 assert 的写法检查覆盖全部 smoke，scripts/ 有改动就跑一遍
  if (changed.some((file) => file.startsWith('scripts/'))) addSuite('check:smoke-asserts');
  if (src.some((f) => f.startsWith('src/renderer/'))) {
    const command = 'node scripts/check-design-tokens.mjs --check-baseline';
    jobs.set(command, { id: 'check-design', command });
  }

  const relevant = changed.filter((f) => /^(src|scripts)\//.test(f));
  if (!relevant.length) return { changed, jobs };

  const inAll = new Set([...expand('smoke:all:serial').values()].map((job) => job.script));
  const inStage6 = new Set([...expand('smoke:stage6:serial').values()].map((job) => job.script));
  const reach = await loadSmokeReach(root);
  const notes = { skipped: new Set(), manual: new Set(), hubs: [], uncovered: [] };
  for (const file of relevant) {
    const hits = [...reach].filter(([, d]) => d.has(file)).map(([smoke, d]) => ({ smoke, depth: d.get(file) }));
    if (!hits.length) { if (file.startsWith('src/')) notes.uncovered.push(file); continue; }
    // 只取离改动最近的一层；更远的间接影响交给合入前的 stage6 与发版前全量
    const nearest = Math.min(...hits.map((h) => h.depth));
    let picked = hits.filter((h) => h.depth === nearest).map((h) => h.smoke);
    if (picked.length > HUB_LIMIT && !opts.deep) {
      const stem = file.split('/').pop().replace(/\.\w+$/, '');
      const total = picked.length;
      picked = picked.filter((smoke) => inStage6.has(smoke) || smoke.includes(stem));
      notes.hubs.push(`${file}（${total} 项收敛为 ${picked.length} 项）`);
    }
    for (const smoke of picked) {
      const self = file === `scripts/${smoke}`;
      if (!inAll.has(smoke)) notes.manual.add(smoke);
      else if (SLOW.has(smoke) && !self && !opts.deep) notes.skipped.add(smoke);
      else {
        const command = `node scripts/${smoke}`;
        jobs.set(command, { id: smoke.replace(/\.mjs$/, ''), command, script: smoke });
      }
    }
  }
  return { changed, jobs, notes };
}

function printNotes(notes) {
  if (!notes) return;
  const line = (label, items) => { if (items.length) console.log(`  ${label}：${items.join('、')}`); };
  line('枢纽文件，全选用 --deep', notes.hubs);
  line('相关但单项超过一分钟，合入前再跑', [...notes.skipped]);
  line('相关但不在 smoke:all（真机/浏览器等），按需手动跑', [...notes.manual]);
  line('没有 smoke 触达，仅靠 typecheck', notes.uncovered);
}

function readTimings() {
  try { return JSON.parse(readFileSync(TIMINGS, 'utf8')); } catch { return {}; }
}

function killTree(child) {
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 已退出 */ }
}

const running = new Set();

function runJob(job, env, suffix = '') {
  return new Promise((done) => {
    const started = Date.now();
    const chunks = [];
    const options = { cwd: root, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] };
    const child = job.script
      ? spawn(process.execPath, [join(root, 'scripts', job.script)], options)
      : spawn(job.command, { ...options, shell: true });
    running.add(child);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, JOB_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => chunks.push(chunk));
    child.on('error', (error) => chunks.push(Buffer.from(`\n${error.stack}\n`)));
    child.on('close', (code) => {
      clearTimeout(timer);
      running.delete(child);
      const log = Buffer.concat(chunks).toString('utf8') + (timedOut ? `\n超过 ${JOB_TIMEOUT_MS / 60_000} 分钟，已终止\n` : '');
      const logFile = join(LOG_DIR, `${job.id.replace(/[^\w-]/g, '_')}${suffix}.log`);
      writeFileSync(logFile, log);
      done({ job, ok: code === 0 && !timedOut, ms: Date.now() - started, log, logFile });
    });
  });
}

/** 临时仓库不受本机 git 全局配置影响：换行转换会改写断言内容，缺邮箱会提交失败 */
function isolateGit(env) {
  const index = Number(env.GIT_CONFIG_COUNT ?? 0);
  env[`GIT_CONFIG_KEY_${index}`] = 'core.autocrlf';
  env[`GIT_CONFIG_VALUE_${index}`] = 'false';
  env.GIT_CONFIG_COUNT = String(index + 1);
  // 只补邮箱不补姓名：smoke-auto-merge 会断言提交作者名
  env.GIT_AUTHOR_EMAIL ??= 'smoke@agentdeck.local';
  env.GIT_COMMITTER_EMAIL ??= 'smoke@agentdeck.local';
}

const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;

async function runAll(jobs, concurrency) {
  mkdirSync(LOG_DIR, { recursive: true });
  const env = { ...process.env, PATH: `${join(root, 'node_modules', '.bin')}${delimiter}${process.env.PATH ?? ''}` };
  if (!env.ELECTRON_OVERRIDE_DIST_PATH && !existsSync(join(root, 'node_modules', 'electron', 'path.txt'))) {
    env.ELECTRON_OVERRIDE_DIST_PATH = '.';
    console.log('  本机 Electron 安装不完整（缺 path.txt），已代设 ELECTRON_OVERRIDE_DIST_PATH；不代表 Electron 真机可用');
  }
  isolateGit(env);
  const timings = readTimings();
  for (const job of jobs) {
    const text = job.script ? readFileSync(join(root, 'scripts', job.script), 'utf8') : '';
    job.outputs = sharedOutputs(text);
    job.git = usesGitRepo(text);
    job.exclusive = EXCLUSIVE.has(job.script);
  }
  // 长项先跑，避免最后只剩一个慢项独占尾巴
  const pending = jobs.filter((job) => !job.exclusive).sort((a, b) => (timings[b.id] ?? 0) - (timings[a.id] ?? 0));
  const results = [];
  const started = Date.now();
  const report = (result) => {
    results.push(result);
    if (result.ok && !result.flaky) timings[result.job.id] = result.ms;
    const mark = !result.ok ? '✗' : result.flaky ? '!' : '✓';
    console.log(`  ${mark} ${result.job.id} ${seconds(result.ms)}`);
  };

  const retry = [];
  const busy = new Set();
  await new Promise((finish) => {
    let active = 0;
    let gitActive = 0;
    const next = () => {
      while (active < concurrency) {
        const index = pending.findIndex((job) => (!job.git || gitActive < GIT_SLOTS) && [...job.outputs].every((name) => !busy.has(name)));
        if (index < 0) break;
        const [job] = pending.splice(index, 1);
        for (const name of job.outputs) busy.add(name);
        active++;
        if (job.git) gitActive++;
        runJob(job, env, '.pool').then((result) => {
          active--;
          if (job.git) gitActive--;
          for (const name of job.outputs) busy.delete(name);
          if (result.ok) report(result);
          else { retry.push(job); console.log(`  … ${job.id} 并发下失败，稍后单独重跑（首次日志 ${result.logFile}）`); }
          next();
        });
      }
      if (!active && !pending.length) finish();
    };
    next();
  });
  for (const job of retry) report({ ...(await runJob(job, env)), flaky: true });
  for (const job of jobs.filter((job) => job.exclusive)) report(await runJob(job, env));

  mkdirSync(dirname(TIMINGS), { recursive: true });
  writeFileSync(TIMINGS, JSON.stringify(timings, null, 2));
  return { results, wall: Date.now() - started };
}

const opts = parseArgs(process.argv.slice(2));
let selection;
if (opts.changed) {
  selection = await selectChanged(opts);
  console.log(`改动 ${selection.changed.length} 个文件，选中 ${selection.jobs.size} 项`);
  printNotes(selection.notes);
} else {
  const jobs = new Map();
  for (const suite of opts.suites) for (const [key, job] of expand(suite)) jobs.set(key, job);
  selection = { jobs };
}
const jobs = [...selection.jobs.values()];
if (opts.list) {
  for (const job of jobs) console.log(`  ${job.id}`);
  process.exit(0);
}
if (!jobs.length) {
  console.log('没有需要跑的检查');
  process.exit(0);
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { for (const child of running) killTree(child); process.exit(130); });

console.log(`${jobs.length} 项，并发 ${opts.jobs}`);
const { results, wall } = await runAll(jobs, opts.jobs);
const failed = results.filter((r) => !r.ok);
const flaky = results.filter((r) => r.ok && r.flaky);
for (const { job, log, logFile } of failed) {
  console.log(`\n—— ${job.id} 失败，完整日志 ${logFile}`);
  console.log(log.trimEnd().split(/\r?\n/).slice(-40).join('\n'));
}
const total = results.reduce((sum, r) => sum + r.ms, 0);
const slowest = [...results].sort((a, b) => b.ms - a.ms).slice(0, 5).map((r) => `${r.job.id} ${seconds(r.ms)}`);
console.log(`\n墙钟 ${seconds(wall)}，各项合计 ${seconds(total)}；最慢：${slowest.join('、')}`);
if (flaky.length) console.log(`不稳定（并发失败、单独通过）：${flaky.map((r) => r.job.id).join('、')}`);
console.log(failed.length ? `✗ 失败 ${failed.length} 项：${failed.map((r) => r.job.id).join('、')}` : `✓ ${results.length} 项全部通过`);
process.exit(failed.length ? 1 : 0);
