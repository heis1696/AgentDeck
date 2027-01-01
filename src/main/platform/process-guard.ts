// 队员进程树的资源兜底（仅 Windows）：每个 CLI 进程树放进一个作业对象（Job Object），限制内存，
// 并在 AgentDeck 退出或崩溃时由内核整树清理。起因：一个测试脚本提交了 73GB 内存，拖垮桌面和
// AgentDeck；AgentDeck 退出后，残留的 shell 循环又把它拖垮了一次。
//
// 主进程不带原生依赖，调用由常驻的 PowerShell 辅助进程完成。作业句柄会复制进本进程，
// 因此辅助进程意外退出不会误杀任务，本进程一结束作业就关闭。
import { spawn, type ChildProcess } from 'node:child_process'
import os from 'node:os'
import { GIB, isMemoryBudget, type MemoryBudget } from '../../shared/memory-budget'

const MAX_HELPER_STARTS = 3
const UPDATE_TIMEOUT_MS = 10_000
/** 超过这个时间没有新采样就不再据此暂停派单 */
const SAMPLE_TTL_MS = 10_000

export interface MemorySample {
  /** 系统已提交内存 / 上限（物理内存 + 页面文件），字节 */
  commitUsed: number
  commitLimit: number
  physicalFree: number
}

export interface MemoryLimits {
  /** 单个进程上限：失控的命令自己分配失败，不连累同一棵树里的 CLI */
  processBytes: number
  /** 整棵进程树合计上限 */
  treeBytes: number
}

export interface ProcessGuardEvents {
  onLimit?: (hit: { label: string; pid: number; rootPid: number; taskId?: string; scope: 'process' | 'tree'; limits: MemoryLimits }) => void
  onPressure?: (tight: boolean, sample: MemorySample) => void
  onError?: (message: string) => void
}

/** 物理内存的一半 / 四分之三；小内存机器保底，避免正常的类型检查和构建被拦 */
export function memoryLimits(totalBytes = os.totalmem(), budget?: MemoryBudget | null): MemoryLimits {
  if (isMemoryBudget(budget)) return {
    processBytes: Math.round(budget.processGiB * GIB),
    treeBytes: Math.round(budget.treeGiB * GIB)
  }
  return {
    processBytes: Math.round(Math.max(6 * GIB, totalBytes / 2)),
    treeBytes: Math.round(Math.max(10 * GIB, totalBytes * 0.75))
  }
}

export interface MemoryBudgetSource {
  global: () => MemoryBudget | null | undefined
  task: (taskId: string) => MemoryBudget | undefined
}

let source: MemoryBudgetSource | undefined

function limitsForTask(taskId?: string): MemoryLimits {
  const override = taskId ? source?.task(taskId) : undefined
  return memoryLimits(os.totalmem(), isMemoryBudget(override) ? override : source?.global())
}

export function effectiveMemoryBudget(taskId?: string): MemoryBudget {
  const limits = limitsForTask(taskId)
  return { processGiB: limits.processBytes / GIB, treeGiB: limits.treeBytes / GIB }
}

/** 可提交内存低于阈值即紧张；恢复阈值更高，避免来回抖动 */
export function isTight(sample: MemorySample, wasTight: boolean): boolean {
  const threshold = Math.min(sample.commitLimit * 0.1, 4 * GIB)
  return sample.commitLimit - sample.commitUsed < threshold * (wasTight ? 1.5 : 1)
}

const HELPER_SOURCE = String.raw`
using System; using System.Collections.Concurrent; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Threading;
public static class DeckGuard {
  const uint CommandMessage = 0, SweepMessage = 1;
  const uint ProcessMemoryLimit = 9, JobMemoryLimit = 10;
  const uint LimitProcessMemory = 0x100, LimitJobMemory = 0x200, KillOnJobClose = 0x2000;
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long a, b; public uint Flags; public UIntPtr c, d; public uint e; public UIntPtr f; public uint g, h; }
  [StructLayout(LayoutKind.Sequential)] struct Ext { public Basic B; public ulong i1, i2, i3, i4, i5, i6; public UIntPtr ProcessMemory, JobMemory, p1, p2; }
  [StructLayout(LayoutKind.Sequential)] struct Port { public IntPtr Key, Handle; }
  [StructLayout(LayoutKind.Sequential)] struct Perf { public uint Size; public UIntPtr Commit, Limit, Peak, Phys, PhysFree, Cache, Kernel, Paged, NonPaged, PageSize; public uint Handles, Processes, Threads; }
  [StructLayout(LayoutKind.Sequential)] struct Account { public long a, b, c, d; public uint Faults, Total, Active, Terminated; }
  class Tracked { public IntPtr Local, Remote; public ulong ProcessBytes, TreeBytes; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Entry { public uint Size, u1, Pid; public IntPtr heap; public uint mod, threads, Parent; public int pri; public uint flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Exe; }
  [DllImport("kernel32", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr a, IntPtr n);
  [DllImport("kernel32", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr j, int c, ref Ext i, int l);
  [DllImport("kernel32", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr j, int c, ref Port i, int l);
  [DllImport("kernel32", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32", SetLastError = true)] static extern IntPtr OpenProcess(uint a, bool i, uint p);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32", SetLastError = true)] static extern bool DuplicateHandle(IntPtr sp, IntPtr s, IntPtr tp, out IntPtr t, uint a, bool i, uint o);
  [DllImport("kernel32", EntryPoint = "DuplicateHandle")] static extern bool CloseRemote(IntPtr sp, IntPtr s, IntPtr tp, IntPtr t, uint a, bool i, uint o);
  [DllImport("kernel32", SetLastError = true)] static extern IntPtr CreateIoCompletionPort(IntPtr f, IntPtr p, UIntPtr k, uint n);
  [DllImport("kernel32", SetLastError = true)] static extern bool GetQueuedCompletionStatus(IntPtr p, out uint m, out UIntPtr k, out IntPtr o, uint t);
  [DllImport("kernel32", SetLastError = true)] static extern bool PostQueuedCompletionStatus(IntPtr p, uint m, UIntPtr k, IntPtr o);
  [DllImport("kernel32")] static extern bool K32GetPerformanceInfo(ref Perf p, uint size);
  [DllImport("kernel32", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr j, int c, ref Account a, int l, IntPtr r);
  [DllImport("kernel32")] static extern IntPtr CreateToolhelp32Snapshot(uint f, uint p);
  [DllImport("kernel32", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr s, ref Entry e);
  [DllImport("kernel32", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr s, ref Entry e);
  [DllImport("kernel32")] static extern bool GetProcessTimes(IntPtr p, out long c, out long e, out long k, out long u);
  static readonly ConcurrentQueue<string> Commands = new ConcurrentQueue<string>();
  static readonly Dictionary<long, Tracked> Jobs = new Dictionary<long, Tracked>();
  static IntPtr port, owner; static uint ownerPid;
  static void Say(string s) { Console.Out.WriteLine(s); Console.Out.Flush(); }
  static long Born(IntPtr p) { long c, e, k, u; return GetProcessTimes(p, out c, out e, out k, out u) ? c : 0; }
  static List<Entry> Snapshot() {
    var list = new List<Entry>(); var s = CreateToolhelp32Snapshot(2, 0); var e = new Entry(); e.Size = (uint)Marshal.SizeOf(typeof(Entry));
    if (Process32FirstW(s, ref e)) do list.Add(e); while (Process32NextW(s, ref e));
    CloseHandle(s); return list;
  }
  // 辅助进程就绪前根进程可能已起了子进程：一并收入。创建时间早于父进程的是复用 PID，跳过。
  static void AddChildren(Tracked job, uint parent, long born, List<Entry> all, HashSet<uint> seen) {
    foreach (var e in all) {
      if (e.Parent != parent || !seen.Add(e.Pid)) continue;
      var p = OpenProcess(0x1101, false, e.Pid); if (p == IntPtr.Zero) continue;
      var t = Born(p);
      if (t != 0 && t >= born) {
        if (!AssignProcessToJobObject(job.Local, p)) { var code = Marshal.GetLastWin32Error(); if (code != 5) Say("err " + e.Pid + " child " + code); }
        AddChildren(job, e.Pid, t, all, seen);
      }
      CloseHandle(p);
    }
  }
  static bool SetLimits(Tracked job, ulong proc, ulong tree) {
    var x = new Ext(); x.B.Flags = LimitProcessMemory | LimitJobMemory | KillOnJobClose;
    x.ProcessMemory = new UIntPtr(proc); x.JobMemory = new UIntPtr(tree);
    if (!SetInformationJobObject(job.Local, 9, ref x, Marshal.SizeOf(x))) return false;
    job.ProcessBytes = proc; job.TreeBytes = tree;
    return true;
  }
  static void Add(long id, uint pid, ulong proc, ulong tree, long registeredAt) {
    // 先持有进程句柄，再核对父进程和入队时间，跳过排队期间已复用的 PID。
    var p = OpenProcess(0x1101, false, pid);
    if (p == IntPtr.Zero) { Say("gone " + id); return; }
    var job = new Tracked(); bool assigned = false;
    try {
      var born = Born(p);
      var latest = DateTimeOffset.FromUnixTimeMilliseconds(registeredAt + 1).ToFileTime();
      if (born == 0 || born >= latest || !Snapshot().Exists(e => e.Pid == pid && e.Parent == ownerPid)) { Say("gone " + id); return; }
      job.Local = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
      var c = new Port(); c.Key = (IntPtr)id; c.Handle = port;
      string step = null;
      if (job.Local == IntPtr.Zero) step = "create";
      else if (!SetLimits(job, proc, tree)) step = "limit";
      else if (!SetInformationJobObject(job.Local, 7, ref c, Marshal.SizeOf(c))) step = "port";
      else if (!DuplicateHandle(GetCurrentProcess(), job.Local, owner, out job.Remote, 0, false, 2)) step = "duplicate";
      else if (!AssignProcessToJobObject(job.Local, p)) step = "assign";
      if (step != null) { Say("add-error " + id + " " + pid + " " + step + " " + Marshal.GetLastWin32Error()); return; }
      assigned = true; Jobs.Add(id, job);
      for (var i = 0; i < 2; i++) AddChildren(job, pid, born, Snapshot(), new HashSet<uint> { pid });
    } catch (Exception e) {
      Say((assigned ? "err " : "add-error " + id + " ") + pid + " " + e.GetType().Name);
    } finally { CloseHandle(p); if (!assigned) Release(job); }
  }
  static void Release(Tracked job) {
    if (job.Remote != IntPtr.Zero) CloseRemote(owner, job.Remote, IntPtr.Zero, IntPtr.Zero, 0, false, 1);
    if (job.Local != IntPtr.Zero) CloseHandle(job.Local);
  }
  static bool ReadAccount(Tracked job, out Account account) {
    account = new Account();
    return QueryInformationJobObject(job.Local, 1, ref account, Marshal.SizeOf(account), IntPtr.Zero);
  }
  // 按作业内实际进程数回收，不依赖可能丢失或迟到的归零通知
  static void Sweep() {
    var done = new List<long>();
    foreach (var item in Jobs) {
      Account account;
      if (ReadAccount(item.Value, out account) && account.Active == 0) done.Add(item.Key);
    }
    foreach (var id in done) {
      Release(Jobs[id]); Jobs.Remove(id);
      Say("gone " + id);
    }
  }
  static void Update(string request, long id, ulong proc, ulong tree) {
    var response = "updated " + request + " ";
    Tracked job; Account account;
    if (!Jobs.TryGetValue(id, out job)) Say(response + "gone");
    else if (!ReadAccount(job, out account)) Say(response + "error query " + Marshal.GetLastWin32Error());
    else if (account.Active == 0) Say(response + "gone");
    else if (!SetLimits(job, proc, tree)) Say(response + "error limit " + Marshal.GetLastWin32Error());
    else if (!ReadAccount(job, out account)) Say(response + "error verify " + Marshal.GetLastWin32Error());
    else if (account.Active == 0) Say(response + "gone");
    else Say(response + "ok");
  }
  static void Command() {
    string line;
    if (!Commands.TryDequeue(out line)) return;
    var a = line.Split(' ');
    try {
      if (a[0] == "add") Add(long.Parse(a[1]), uint.Parse(a[2]), ulong.Parse(a[3]), ulong.Parse(a[4]), long.Parse(a[5]));
      else if (a[0] == "set") {
        if (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= long.Parse(a[5])) Say("updated " + a[1] + " error expired");
        else Update(a[1], long.Parse(a[2]), ulong.Parse(a[3]), ulong.Parse(a[4]));
      }
    } catch (Exception e) {
      if (a[0] == "set" && a.Length > 1) Say("updated " + a[1] + " error " + e.GetType().Name);
      else Say("err command " + e.GetType().Name);
    }
  }
  static void Read() {
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      Commands.Enqueue(line);
      // 用同一个完成端口按到达顺序处理命令和内核通知。
      if (!PostQueuedCompletionStatus(port, CommandMessage, UIntPtr.Zero, IntPtr.Zero)) break;
    }
    Environment.Exit(0);
  }
  public static void Run(uint pid) {
    ownerPid = pid; owner = OpenProcess(0x40, false, pid); port = CreateIoCompletionPort((IntPtr)(-1), IntPtr.Zero, UIntPtr.Zero, 1);
    if (owner == IntPtr.Zero || port == IntPtr.Zero) { Say("fatal " + Marshal.GetLastWin32Error()); return; }
    Say("ready"); var t = new Thread(Read); t.IsBackground = true; t.Start();
    var next = 0L; var clock = System.Diagnostics.Stopwatch.StartNew();
    while (true) {
      uint m; UIntPtr k; IntPtr o;
      if (GetQueuedCompletionStatus(port, out m, out k, out o, 500)) {
        if (k == UIntPtr.Zero) { if (m == CommandMessage) Command(); else Sweep(); }
        else if (m == ProcessMemoryLimit || m == JobMemoryLimit) {
          Tracked job;
          if (Jobs.TryGetValue((long)k, out job)) {
            Say("limit " + (long)k + " " + o.ToInt64() + " " + (m == ProcessMemoryLimit ? "process" : "tree") + " " + job.ProcessBytes + " " + job.TreeBytes);
          }
        }
      }
      if (clock.ElapsedMilliseconds < next) continue;
      next = clock.ElapsedMilliseconds + 2000;
      // 已入队的触顶通知先于回收处理，保留刚退出的作业的诊断信息。
      if (!PostQueuedCompletionStatus(port, SweepMessage, UIntPtr.Zero, IntPtr.Zero)) return;
      var s = new Perf(); s.Size = (uint)Marshal.SizeOf(s);
      if (K32GetPerformanceInfo(ref s, s.Size)) { var page = (ulong)s.PageSize; Say("mem " + (ulong)s.Commit * page + " " + (ulong)s.Limit * page + " " + (ulong)s.PhysFree * page); }
    }
  }
}`

interface GuardedRoot { limits: MemoryLimits; pid: number; label: string; taskId?: string; reported?: MemoryLimits }
interface TaskBudgetUpdate { ok: boolean; updated: number; error?: string }
type JobUpdate = 'ok' | 'gone' | { error: string }

class WindowsProcessGuard {
  private helper?: ChildProcess
  private starts = 0
  private nextId = 0
  private buffer = ''
  private readonly roots = new Map<number, GuardedRoot>()
  private readonly pending = new Map<number, (result: JobUpdate) => void>()
  private sampledAt = 0
  sample?: MemorySample
  tight = false

  constructor(private readonly events: ProcessGuardEvents) {}

  get blocked(): boolean { return this.tight && Date.now() - this.sampledAt < SAMPLE_TTL_MS }

  start(): void {
    if (this.helper || this.starts >= MAX_HELPER_STARTS) return
    this.starts++
    const script = `$ErrorActionPreference='Stop'\nAdd-Type -TypeDefinition @'\n${HELPER_SOURCE}\n'@\n[DeckGuard]::Run(${process.pid})`
    let helper: ChildProcess
    try {
      // 源码走环境变量：编码后放进命令行会逼近 Windows 的长度上限
      helper = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Invoke-Expression $env:AGENTDECK_GUARD_SCRIPT'], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, AGENTDECK_GUARD_SCRIPT: script }
      })
    } catch (error) {
      this.events.onError?.(`进程守护启动失败：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    this.helper = helper
    let stderr = ''
    let ended = false
    const end = (reason: string) => {
      if (ended) return
      ended = true
      if (this.helper === helper) this.helper = undefined
      this.buffer = ''
      this.roots.clear()
      for (const finish of this.pending.values()) finish({ error: '进程守护辅助进程已退出' })
      this.sample = undefined
      if (this.tight) { this.tight = false; this.events.onPressure?.(false, { commitUsed: 0, commitLimit: 0, physicalFree: 0 }) }
      this.events.onError?.(`进程守护已退出（${reason}）${stderr.trim().slice(0, 500)}`)
    }
    helper.once('error', (error) => end(error.message))
    helper.once('exit', (code, signal) => end(signal ?? `code ${code}`))
    helper.stdin!.on('error', () => {})
    helper.stdout!.setEncoding('utf8').on('data', (chunk: string) => { if (!ended) this.consume(chunk) })
    helper.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-1000) })
    // 不阻止宿主退出；宿主退出后 stdin 断开，辅助进程随之结束
    helper.unref()
    for (const stream of [helper.stdin, helper.stdout, helper.stderr]) (stream as unknown as { unref?: () => void }).unref?.()
  }

  add(pid: number, label: string, taskId?: string): void {
    const registeredAt = Date.now()
    this.start()
    const stdin = this.helper?.stdin
    if (!stdin?.writable) return
    const id = ++this.nextId
    const limits = limitsForTask(taskId)
    this.roots.set(id, { pid, label, taskId, limits })
    stdin.write(`add ${id} ${pid} ${limits.processBytes} ${limits.treeBytes} ${registeredAt}\n`, (error) => {
      if (error && this.roots.delete(id)) this.events.onError?.(`进程守护登记失败（PID ${pid}）：${error.message}`)
    })
  }

  registeredBudgets(taskId: string): MemoryBudget[] {
    return [...this.roots.values()].filter(root => root.taskId === taskId).map(({ limits }) => ({
      processGiB: limits.processBytes / GIB, treeGiB: limits.treeBytes / GIB
    }))
  }

  async updateTask(taskId: string, limits: MemoryLimits): Promise<TaskBudgetUpdate> {
    const stdin = this.helper?.stdin
    if (!stdin?.writable) return { ok: false, updated: 0, error: '进程守护辅助进程不可用' }
    const targets = [...this.roots].filter(([, root]) => root.taskId === taskId)
    const results = await Promise.all(targets.map(async ([id, root]) => ({
      root, result: await this.updateJob(stdin, id, limits)
    })))
    let updated = 0
    const errors = []
    for (const { root, result } of results) {
      if (result === 'ok') { root.limits = limits; updated++ }
      else if (result !== 'gone') errors.push(`PID ${root.pid}：${result.error}`)
    }
    if (errors.length) return { ok: false, updated, error: errors.join('；') }
    if (!updated) return { ok: false, updated, error: '任务没有活跃的专属进程作业' }
    return { ok: true, updated }
  }

  private updateJob(stdin: NonNullable<ChildProcess['stdin']>, id: number, limits: MemoryLimits): Promise<JobUpdate> {
    const request = ++this.nextId
    return new Promise(resolve => {
      const deadline = Date.now() + UPDATE_TIMEOUT_MS
      const finish = (result: JobUpdate) => {
        clearTimeout(timer)
        this.pending.delete(request)
        resolve(result)
      }
      const timer = setTimeout(() => finish({ error: '进程守护更新超时，未确认新额度' }), UPDATE_TIMEOUT_MS)
      this.pending.set(request, finish)
      stdin.write(`set ${request} ${id} ${limits.processBytes} ${limits.treeBytes} ${deadline}\n`, (error) => {
        if (error) finish({ error: `进程守护辅助进程写入失败：${error.message}` })
      })
    })
  }

  private consume(chunk: string): void {
    this.buffer += chunk
    let index: number
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const parts = this.buffer.slice(0, index).trim().split(' ')
      this.buffer = this.buffer.slice(index + 1)
      if (parts[0] === 'mem') this.onMemory({ commitUsed: Number(parts[1]), commitLimit: Number(parts[2]), physicalFree: Number(parts[3]) })
      else if (parts[0] === 'limit') this.onLimit(Number(parts[1]), Number(parts[2]), parts[3] === 'tree' ? 'tree' : 'process', {
        processBytes: Number(parts[4]), treeBytes: Number(parts[5])
      })
      else if (parts[0] === 'gone') this.roots.delete(Number(parts[1]))
      else if (parts[0] === 'updated') {
        const status = parts[2]
        this.pending.get(Number(parts[1]))?.(status === 'ok' || status === 'gone' ? status : { error: parts.slice(3).join(' ') || '进程守护更新失败' })
      } else if (parts[0] === 'add-error') {
        this.roots.delete(Number(parts[1]))
        this.events.onError?.(`进程守护登记失败：${parts.slice(2).join(' ')}`)
      } else if (parts[0] === 'err' || parts[0] === 'fatal') this.events.onError?.(`进程守护：${parts.join(' ')}`)
    }
  }

  private onMemory(sample: MemorySample): void {
    this.sample = sample
    this.sampledAt = Date.now()
    const tight = isTight(sample, this.tight)
    if (tight === this.tight) return
    this.tight = tight
    this.events.onPressure?.(tight, sample)
  }

  private onLimit(id: number, pid: number, scope: 'process' | 'tree', limits: MemoryLimits): void {
    const root = this.roots.get(id)
    // 触顶的进程会反复申请；同一额度只报一次，调额后可以重新告警。
    if (!root || (root.reported?.processBytes === limits.processBytes && root.reported.treeBytes === limits.treeBytes)) return
    root.reported = limits
    this.events.onLimit?.({ label: root.label, taskId: root.taskId, rootPid: root.pid, pid, scope, limits })
  }
}

let guard: WindowsProcessGuard | undefined

/**
 * 由宿主调用一次；未调用时 guardProcess 不做任何事（测试与非 Windows 平台）。
 * lazy：等第一个 CLI 启动时才拉起辅助进程，供平时不执行任务的宿主使用。
 */
export function startProcessGuard(events: ProcessGuardEvents = {}, options: { lazy?: boolean; budgets?: MemoryBudgetSource } = {}): void {
  if (process.platform !== 'win32' || guard) return
  source = options.budgets
  guard = new WindowsProcessGuard(events)
  if (!options.lazy) guard.start()
}

/** 把刚启动的 CLI 及其后代纳入守护。失败只记录，不影响任务运行 */
export function guardProcess(child: ChildProcess, label = '', taskId?: string): void {
  if (!guard || !child.pid || child.exitCode != null || child.signalCode != null) return
  guard.add(child.pid, label, taskId)
}

/** 重配仍存活的任务专属作业。updated 统计确认成功的作业，部分失败时也可能大于零。授权和持久化由调用方负责。 */
export async function applyTaskMemoryBudget(taskId: string, budget: MemoryBudget): Promise<TaskBudgetUpdate> {
  if (typeof taskId !== 'string' || !taskId.trim() || !isMemoryBudget(budget)) {
    return { ok: false, updated: 0, error: '任务 ID 或内存额度无效' }
  }
  if (process.platform !== 'win32') return { ok: false, updated: 0, error: '当前平台不支持 Windows 进程作业' }
  if (!guard) return { ok: false, updated: 0, error: '进程守护未启动' }
  return guard.updateTask(taskId, memoryLimits(0, budget))
}

// 新全局配置不追溯现有 Job。这里只记录登记时或最后一次收到更新确认的上限。
export function registeredMemoryBudgets(taskId: string): MemoryBudget[] {
  return guard?.registeredBudgets(taskId) ?? []
}

export function memorySample(): MemorySample | undefined { return guard?.sample }

/** 系统可提交内存告急；拿不到读数时按正常处理 */
export function isMemoryTight(): boolean { return guard?.blocked ?? false }
