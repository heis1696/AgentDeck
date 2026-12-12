// 派单快答竞速（领队 MCP 派单工具调用的应答窗口）：纯函数、零依赖，runner 绑定与冒烟共用。

/** 快答窗口（ms）：建单超过它仍未完成时，先回「已受理·建单中」，而不是让工具调用继续挂着 */
export const DISPATCH_ACK_WINDOW_MS = 8_000
let ackWindowMs = DISPATCH_ACK_WINDOW_MS

/** 测试注入：缩短快答窗口，让冒烟不必真等 8 秒（生产代码不调用） */
export function setDispatchAckWindowForTest(ms: number): void {
  ackWindowMs = ms
}

/**
 * 领队派单工具调用的快答竞速。
 *
 * 建单（worktree 建树 + 领队基线回放）耗时与仓库规模成正比，大仓冷建树可达数分钟；工具调用若
 * 同步等它，必然撞上 MCP 客户端的请求超时——领队拿到超时报错后误判失败并收场，子单建出来时
 * 领队已不归属而被撤销（现场只剩一棵建好的 worktree）。
 *
 * 窗口内建完 → 原样返回（子单，或具名拒单的 null）；超窗仍未决 → 返回 undefined，由调用方先回
 * 「已受理」，建单在后台继续（在途登记保证回合末收编会等它）。建单异常原样抛出，语义不变。
 */
export function raceDispatchAck<T>(execution: Promise<T>, windowMs: number = ackWindowMs): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), windowMs)
    timer.unref?.()
    execution.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) }
    )
  })
}
