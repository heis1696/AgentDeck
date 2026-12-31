// 队员进程树的资源兜底（仅 Windows）：每个 CLI 进程树放进一个作业对象（Job Object），限制内存，
// 并在 AgentDeck 退出或崩溃时由内核整树清理。起因：一个测试脚本提交了 73GB 内存，拖垮桌面和
// AgentDeck；AgentDeck 退出后，残留的 shell 循环又把它拖垮了一次。
//
// 主进程不带原生依赖，调用由常驻的 PowerShell 辅助进程完成。作业句柄会复制进本进程，
// 因此辅助进程意外退出不会误杀任务，本进程一结束作业就关闭。
import { spawn, type ChildProcess } from 'node:child_process'
import os from 'node:os'

const GB = 1024 ** 3
const MAX_HELPER_STARTS = 3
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
  onLimit?: (hit: { label: string; pid: number; scope: 'process' | 'tree'; limits: MemoryLimits }) => void
  onPressure?: (tight: boolean, sample: MemorySample) => void
  onError?: (message: string) => void
}

/** 物理内存的一半 / 四分之三；小内存机器保底，避免正常的类型检查和构建被拦 */
export function memoryLimits(totalBytes = os.totalmem()): MemoryLimits {
  return {
    processBytes: Math.round(Math.max(6 * GB, totalBytes / 2)),
    treeBytes: Math.round(Math.max(10 * GB, totalBytes * 0.75))
  }
}

/** 可提交内存低于阈值即紧张；恢复阈值更高，避免来回抖动 */
export function isTight(sample: MemorySample, wasTight: boolean): boolean {
  const threshold = Math.min(sample.commitLimit * 0.1, 4 * GB)
  return sample.commitLimit - sample.commitUsed < threshold * (wasTight ? 1.5 : 1)
}

const HELPER_SOURCE = String.raw`
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Threading;
public static class DeckGuard {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long a, b; public uint Flags; public UIntPtr c, d; public uint e; public UIntPtr f; public uint g, h; }
  [StructLayout(LayoutKind.Sequential)] struct Ext { public Basic B; public ulong i1, i2, i3, i4, i5, i6; public UIntPtr ProcessMemory, JobMemory, p1, p2; }
  [StructLayout(LayoutKind.Sequential)] struct Port { public IntPtr Key, Handle; }
  [StructLayout(LayoutKind.Sequential)] struct Perf { public uint Size; public UIntPtr Commit, Limit, Peak, Phys, PhysFree, Cache, Kernel, Paged, NonPaged, PageSize; public uint Handles, Processes, Threads; }
  [StructLayout(LayoutKind.Sequential)] struct Account { public long a, b, c, d; public uint Faults, Total, Active, Terminated; }
  class Tracked { public uint Pid; public IntPtr Local, Remote; }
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
  [DllImport("kernel32")] static extern bool K32GetPerformanceInfo(ref Perf p, uint size);
  [DllImport("kernel32")] static extern bool QueryInformationJobObject(IntPtr j, int c, ref Account a, int l, IntPtr r);
  [DllImport("kernel32")] static extern IntPtr CreateToolhelp32Snapshot(uint f, uint p);
  [DllImport("kernel32", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr s, ref Entry e);
  [DllImport("kernel32", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr s, ref Entry e);
  [DllImport("kernel32")] static extern bool GetProcessTimes(IntPtr p, out long c, out long e, out long k, out long u);
  static readonly object Gate = new object();
  static readonly Dictionary<long, Tracked> Jobs = new Dictionary<long, Tracked>(); static long lastId;
  static IntPtr port, owner; static uint ownerPid;
  static void Say(string s) { lock (Gate) { Console.Out.WriteLine(s); Console.Out.Flush(); } }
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
  static void Add(uint pid, ulong proc, ulong tree) {
    // 先持有进程句柄再核对父进程：句柄未关闭时 PID 不会被复用
    var p = OpenProcess(0x1101, false, pid);
    if (p == IntPtr.Zero) { Say("gone " + pid); return; }
    var job = new Tracked(); job.Pid = pid; job.Local = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero); string step = null;
    try {
      if (!Snapshot().Exists(e => e.Pid == pid && e.Parent == ownerPid)) { Say("gone " + pid); step = ""; return; }
      var id = ++lastId;
      var x = new Ext(); x.B.Flags = 0x100 | 0x200 | 0x2000; x.ProcessMemory = (UIntPtr)proc; x.JobMemory = (UIntPtr)tree;
      var c = new Port(); c.Key = (IntPtr)id; c.Handle = port;
      if (!SetInformationJobObject(job.Local, 9, ref x, Marshal.SizeOf(x))) step = "limit";
      else if (!SetInformationJobObject(job.Local, 7, ref c, Marshal.SizeOf(c))) step = "port";
      else if (!DuplicateHandle(GetCurrentProcess(), job.Local, owner, out job.Remote, 0, false, 2)) step = "duplicate";
      else if (!AssignProcessToJobObject(job.Local, p)) step = "assign";
      if (step != null) { Say("err " + pid + " " + step + " " + Marshal.GetLastWin32Error()); return; }
      var born = Born(p);
      for (var i = 0; i < 2; i++) AddChildren(job, pid, born, Snapshot(), new HashSet<uint> { pid });
      // 补录完成后才登记，回收只看已登记的作业
      lock (Gate) Jobs[id] = job;
      Say("ok " + pid);
    } finally { CloseHandle(p); if (step != null) Release(job); }
  }
  static void Release(Tracked job) {
    if (job.Remote != IntPtr.Zero) CloseRemote(owner, job.Remote, IntPtr.Zero, IntPtr.Zero, 0, false, 1);
    CloseHandle(job.Local);
  }
  // 按作业内实际进程数回收，不依赖可能丢失或迟到的归零通知
  static void Sweep() {
    lock (Gate) {
      var done = new List<long>();
      foreach (var item in Jobs) { var a = new Account(); if (QueryInformationJobObject(item.Value.Local, 1, ref a, Marshal.SizeOf(a), IntPtr.Zero) && a.Active == 0) done.Add(item.Key); }
      foreach (var id in done) { Release(Jobs[id]); Jobs.Remove(id); }
    }
  }
  static void Read() {
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      var a = line.Split(' ');
      try { if (a[0] == "add") Add(uint.Parse(a[1]), ulong.Parse(a[2]), ulong.Parse(a[3])); }
      catch (Exception e) { Say("err " + (a.Length > 1 ? a[1] : "0") + " " + e.GetType().Name); }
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
      if (GetQueuedCompletionStatus(port, out m, out k, out o, 500) && (m == 9 || m == 10)) {
        lock (Gate) { Tracked job; if (Jobs.TryGetValue((long)k, out job)) Say("limit " + job.Pid + " " + o.ToInt64() + " " + (m == 9 ? "process" : "tree")); }
      }
      if (clock.ElapsedMilliseconds < next) continue;
      next = clock.ElapsedMilliseconds + 2000;
      Sweep();
      var s = new Perf(); s.Size = (uint)Marshal.SizeOf(s);
      if (K32GetPerformanceInfo(ref s, s.Size)) { var page = (ulong)s.PageSize; Say("mem " + (ulong)s.Commit * page + " " + (ulong)s.Limit * page + " " + (ulong)s.PhysFree * page); }
    }
  }
}`

interface GuardedRoot { label: string; reported: boolean }

class WindowsProcessGuard {
  private helper?: ChildProcess
  private starts = 0
  private buffer = ''
  private readonly roots = new Map<number, GuardedRoot>()
  private readonly limits = memoryLimits()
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
      this.sample = undefined
      if (this.tight) { this.tight = false; this.events.onPressure?.(false, { commitUsed: 0, commitLimit: 0, physicalFree: 0 }) }
      this.events.onError?.(`进程守护已退出（${reason}）${stderr.trim().slice(0, 500)}`)
    }
    helper.once('error', (error) => end(error.message))
    helper.once('exit', (code) => end(`code ${code}`))
    helper.stdin!.on('error', () => {})
    helper.stdout!.setEncoding('utf8').on('data', (chunk: string) => { if (!ended) this.consume(chunk) })
    helper.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-1000) })
    // 不阻止宿主退出；宿主退出后 stdin 断开，辅助进程随之结束
    helper.unref()
    for (const stream of [helper.stdin, helper.stdout, helper.stderr]) (stream as unknown as { unref?: () => void }).unref?.()
  }

  add(pid: number, label: string): void {
    this.start()
    if (!this.helper) return
    this.roots.set(pid, { label, reported: false })
    this.helper.stdin!.write(`add ${pid} ${this.limits.processBytes} ${this.limits.treeBytes}\n`)
  }

  remove(pid: number): void {
    // 根进程退出后作业里可能还有后代在跑，保留一会儿标签供超限提示使用
    const root = this.roots.get(pid)
    setTimeout(() => { if (this.roots.get(pid) === root) this.roots.delete(pid) }, 60_000).unref()
  }

  private consume(chunk: string): void {
    this.buffer += chunk
    let index: number
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const parts = this.buffer.slice(0, index).trim().split(' ')
      this.buffer = this.buffer.slice(index + 1)
      if (parts[0] === 'mem') this.onMemory({ commitUsed: Number(parts[1]), commitLimit: Number(parts[2]), physicalFree: Number(parts[3]) })
      else if (parts[0] === 'limit') this.onLimit(Number(parts[1]), Number(parts[2]), parts[3] === 'tree' ? 'tree' : 'process')
      else if (parts[0] === 'err' || parts[0] === 'fatal') this.events.onError?.(`进程守护：${parts.join(' ')}`)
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

  private onLimit(rootPid: number, pid: number, scope: 'process' | 'tree'): void {
    const root = this.roots.get(rootPid)
    // 触顶的进程会反复申请，每棵树只报一次
    if (root?.reported) return
    if (root) root.reported = true
    this.events.onLimit?.({ label: root?.label ?? '', pid, scope, limits: this.limits })
  }
}

let guard: WindowsProcessGuard | undefined

/**
 * 由宿主调用一次；未调用时 guardProcess 不做任何事（测试与非 Windows 平台）。
 * lazy：等第一个 CLI 启动时才拉起辅助进程，供平时不执行任务的宿主使用。
 */
export function startProcessGuard(events: ProcessGuardEvents = {}, options: { lazy?: boolean } = {}): void {
  if (process.platform !== 'win32' || guard) return
  guard = new WindowsProcessGuard(events)
  if (!options.lazy) guard.start()
}

/** 把刚启动的 CLI 及其后代纳入守护。失败只记录，不影响任务运行 */
export function guardProcess(child: ChildProcess, label = ''): void {
  if (!guard || !child.pid) return
  const pid = child.pid
  guard.add(pid, label)
  child.once('exit', () => guard?.remove(pid))
}

export function memorySample(): MemorySample | undefined { return guard?.sample }

/** 系统可提交内存告急；拿不到读数时按正常处理 */
export function isMemoryTight(): boolean { return guard?.blocked ?? false }
