import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import type { AgentDeckApi, WorkspaceFileLink } from '../../../shared/contracts'

/**
 * 聊天文件引用的核实缓存：路径先经主进程确认存在，才允许显示成链接。
 * 同一帧内的请求合并成一批；undefined = 核实中，null = 没有这个文件。
 */
type Link = WorkspaceFileLink | null
/** sent：请求已发出，之后的磁盘变化不会反映在它的结果里 */
interface Request { path: string; fresh: boolean; sent: boolean; promise: Promise<Link | undefined>; settle: (value: Link | undefined) => void }
interface Entry { value?: Link; at: number; pending?: Request }

const BATCH = 200
const FRESH_MS = 5000
const CACHE_MAX = 4000
const cache = new Map<string, Entry>()
const listeners = new Map<string, Set<() => void>>()
const queues = new Map<string, Request[]>()
const keyOf = (workdir: string, path: string) => `${workdir}\n${path}`

function store(key: string, value: Link | undefined) {
  const previous = cache.get(key)?.value
  // 核实失败（IPC 异常）时保留上次结论；结论没变时沿用旧对象，避免无谓重渲染
  const same = value === undefined || (value && previous && value.path === previous.path && value.workdir === previous.workdir)
  const next = same ? previous : value
  cache.delete(key)
  cache.set(key, { value: next, at: value === undefined ? 0 : Date.now() })
  if (next !== previous) listeners.get(key)?.forEach((notify) => notify())
}

/** 每批收尾清理一次，不在逐条写入时扫全表 */
function trim() {
  if (cache.size <= CACHE_MAX) return
  for (const [old, entry] of cache) {
    if (cache.size <= CACHE_MAX) break
    if (!entry.pending && !listeners.has(old)) cache.delete(old)
  }
}

function flush(workdir: string) {
  const queue = queues.get(workdir) ?? []
  // 调用时才取 bridge：Markdown 会在没有 window 的 SSR 环境里被加载
  const workspace = (window as unknown as { agentdeck?: AgentDeckApi }).agentdeck?.workspace
  queues.delete(workdir)
  for (const item of queue) item.sent = true
  const fresh = queue.some((item) => item.fresh)
  for (let start = 0; start < queue.length; start += BATCH) {
    const batch = queue.slice(start, start + BATCH)
    // 旧版 preload 没有核实通道：维持原行为，按原路径打开
    const request = workspace?.resolveLinks?.(workdir, batch.map((item) => item.path), fresh)
      ?? Promise.resolve(batch.map((item) => ({ workdir, path: item.path })))
    void request.then(
      (links) => batch.forEach((item, index) => item.settle(links[index] ?? null)),
      () => batch.forEach((item) => item.settle(undefined))
    ).then(trim)
  }
}

/** 向主进程核实一个路径；undefined = 核实本身失败。
 *  fresh（点击、回合推进）要求结果反映此刻的磁盘：已发出的旧请求不算数，另发一次 */
export function checkFileLink(workdir: string, path: string, fresh = false): Promise<Link | undefined> {
  const key = keyOf(workdir, path)
  const entry = cache.get(key)
  const waiting = entry?.pending
  if (waiting && (!fresh || !waiting.sent)) {
    if (fresh) waiting.fresh = true
    return waiting.promise
  }
  let resolve!: (value: Link | undefined) => void
  const promise = new Promise<Link | undefined>((done) => { resolve = done })
  const request: Request = {
    path, fresh, sent: false, promise,
    // 被更新的请求取代后不再写缓存，避免旧结果盖掉新结论
    settle: (value) => { if (cache.get(key)?.pending === request) store(key, value); resolve(value) }
  }
  cache.set(key, { value: entry?.value, at: entry?.at ?? 0, pending: request })
  const queue = queues.get(workdir)
  if (queue) queue.push(request)
  else { queues.set(workdir, [request]); setTimeout(() => flush(workdir), 0) }
  return promise
}

/** revision 变化（回合推进、任务结束）时强制复核，让后来才生成或被删掉的文件及时更新 */
export function useFileLink(workdir: string, path: string, revision?: string): Link | undefined {
  const key = keyOf(workdir, path)
  const subscribe = useCallback((notify: () => void) => {
    const set = listeners.get(key) ?? new Set()
    listeners.set(key, set.add(notify))
    return () => { set.delete(notify); if (!set.size && listeners.get(key) === set) listeners.delete(key) }
  }, [key])
  const checked = useRef(revision)
  useEffect(() => {
    const force = checked.current !== revision
    checked.current = revision
    if (force || Date.now() - (cache.get(key)?.at ?? 0) > FRESH_MS) void checkFileLink(workdir, path, force)
  }, [key, workdir, path, revision])
  const read = () => cache.get(key)?.value
  return useSyncExternalStore(subscribe, read, read)
}
