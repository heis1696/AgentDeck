// smoke-delegate 与 smoke-delegate-scenarios 共用的帮手

/** 回灌消息的队员可控段：截到尾部系统指令之前（【下一步】；兼容旧版「请…」起头的指令）。
 *  边界取**最后**一次出现，不用 indexOf 的首次命中：队员原文里若出现同名字样，首次命中会把
 *  其后的队员内容划到界外，黑盒断言就漏检了（改动后必须与完整队员段等价）。
 *  找不到边界时整段返回——宁可让断言报错，也不静默少截 */
export const workerVisibleSegment = (report) => {
  const cuts = ['\n\n【下一步】', '\n\n请'].map((mark) => report.lastIndexOf(mark)).filter((at) => at >= 0)
  return cuts.length ? report.slice(0, Math.max(...cuts)) : report
}

export function scopedCallbacks(raw, firstTurn) {
  let turn = firstTurn
  return {
    events: {
      onEvent: (event) => raw.onEvent(event, turn),
      onTurnEnd: (result) => raw.onTurnEnd(result, turn),
      onHeartbeat: () => raw.onHeartbeat?.(turn),
      onSessionId: (id) => raw.onSessionId?.(id, turn),
      onPermission: (request) => raw.onPermission?.(request, turn)
    },
    setTurn: (next) => { turn = next }
  }
}
