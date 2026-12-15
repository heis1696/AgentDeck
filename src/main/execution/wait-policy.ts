// 等待策略的单一来源（纯 Node，零 Electron 依赖）：领队等子任务与 CLI 后台任务等待共用同一组兜底数，
// 不各写一份——两类等待的「等太久」必须是同一个口径。

/** 等待总上限：被等待对象始终未到终态时的兜底，默认 4 小时（AGENTDECK_BG_WAIT_CAP_MS 可覆盖）。
 *  到点由等待方如实上报「未完成」并安排后续处置，绝不伪装成结果。 */
export function waitTotalCapMs(): number {
  const env = Number(process.env.AGENTDECK_BG_WAIT_CAP_MS)
  return Number.isFinite(env) && env > 0 ? env : 4 * 60 * 60 * 1000
}
