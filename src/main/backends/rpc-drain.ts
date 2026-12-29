import type { ChildProcess } from 'node:child_process'

export const PIPE_DRAIN_MS = 1000

interface RpcExit {
  code: number | null
  signal: NodeJS.Signals | null
  error?: Error
  drainTimedOut: boolean
}

/** Windows 的 exit 可能早于最后一批管道数据。只在 close 或排空期限到达时结算未决请求。
 * 已收到终态的短探测可调用返回的函数撤销等待。 */
export function watchRpcExit(child: ChildProcess, finish: (exit: RpcExit) => void): () => void {
  let done = false
  let timer: NodeJS.Timeout | undefined
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (done) return
    timer = setTimeout(() => settle({ code, signal, drainTimedOut: true }), PIPE_DRAIN_MS)
    timer.unref()
  }
  const onClose = (code: number | null, signal: NodeJS.Signals | null) => settle({ code, signal, drainTimedOut: false })
  // 保留 error 监听直到事件循环自然消化，避免取消/退出后迟到 error 触发未捕获异常
  const onError = (error: Error) => settle({
    code: child.exitCode ?? -1,
    signal: child.signalCode ?? null,
    error,
    drainTimedOut: false
  })
  const cancel = () => {
    done = true
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    child.removeListener('exit', onExit)
    child.removeListener('close', onClose)
  }
  const settle = (exit: RpcExit) => {
    if (done) return
    cancel()
    if (exit.drainTimedOut) {
      // 孙进程可能仍握有写端。只关闭本地管道，不按已退出的 PID 再杀进程。
      child.stdout?.destroy()
      child.stderr?.destroy()
      child.stdin?.destroy()
    }
    finish(exit)
  }
  child.once('exit', onExit)
  child.once('close', onClose)
  child.once('error', onError)
  return cancel
}
