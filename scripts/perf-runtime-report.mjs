/** 把报告压平成指标行，输出单次表格与前后对照。 */

const MODES = { idle: 'a 空闲', push: 'b 仅推送', store: 'c 落盘' }

export function flatten(report) {
  const rows = new Map()
  const add = (name, value) => { if (value !== undefined && value !== null) rows.set(name, value) }
  for (const [mode, data] of Object.entries(report.typing ?? {})) {
    const name = `打字 ${MODES[mode] ?? mode}`
    add(`${name} 按键→绘制 p50 ms`, data.keyToPaintMs.p50)
    add(`${name} 按键→绘制 p95 ms`, data.keyToPaintMs.p95)
    add(`${name} 按键→绘制 max ms`, data.keyToPaintMs.max)
    add(`${name} longtask 总 ms`, data.longTasks.totalMs)
    add(`${name} 主进程循环延迟 p95 ms`, data.mainLoopDelayMs.p95Ms)
    add(`${name} 主进程循环延迟 max ms`, data.mainLoopDelayMs.maxMs)
    for (const [call, stat] of Object.entries(data.stream?.storeCalls ?? {})) add(`${name} ${call} 单次 p50 ms`, stat.p50Ms)
  }
  for (const [action, data] of Object.entries(report.switch?.summary ?? {})) {
    add(`切换 ${action} 首个内容 p50 ms`, data.firstVisibleMs.p50)
    add(`切换 ${action} 首个内容 max ms`, data.firstVisibleMs.max)
    add(`切换 ${action} 稳定 p50 ms`, data.stableMs.p50)
    add(`切换 ${action} longtask 总 p50 ms`, data.longTaskTotalMs.p50)
    add(`切换 ${action} tasks:events 次数/返回条数`, data.eventsCallsPerSwitch === null ? null : `${data.eventsCallsPerSwitch}/${data.eventsReturnedPerSwitch}`)
  }
  for (const [condition, data] of Object.entries(report.animation ?? {})) {
    add(`动画 ${condition} 渲染进程 CPU %`, data.rendererCpuPct)
    add(`动画 ${condition} 渲染进程 CPU %（时钟中断记账）`, data.rendererTickCpuPct)
    add(`动画 ${condition} 渲染主线程占用 %`, data.mainThreadPct)
    add(`动画 ${condition} GPU 进程 CPU %`, data.gpuCpuPct)
    add(`动画 ${condition} 运行中动画数`, data.runningAnimations)
    add(`动画 ${condition} 实测帧率`, data.fps)
    add(`动画 ${condition} 整机 GPU 负载 %`, data.hostGpuPct)
  }
  for (const [variant, data] of Object.entries(report.restore ?? {})) {
    add(`恢复 ${variant} 首次绘制 p50 ms`, data.firstPaintMs.p50)
    add(`恢复 ${variant} 首次可交互 p50 ms`, data.firstInteractiveMs.p50)
    add(`恢复 ${variant} 首次可交互 max ms`, data.firstInteractiveMs.max)
    add(`恢复 ${variant} 2s 内 longtask 总 p50 ms`, data.longTaskTotalMs.p50)
  }
  for (const check of report.layout ?? []) add(`排版 ${check.label}`, check.pass ? 'PASS' : 'FAIL')
  return rows
}

const width = (text) => [...text].reduce((sum, ch) => sum + (/[\u2e80-\u9fff\uff00-\uffef]/.test(ch) ? 2 : 1), 0)
const pad = (text, size) => text + ' '.repeat(Math.max(0, size - width(text)))

function table(header, body) {
  const sizes = header.map((_, i) => Math.max(...[header, ...body].map((row) => width(row[i]))))
  const line = (row) => `| ${row.map((cell, i) => pad(cell, sizes[i])).join(' | ')} |`
  return [line(header), line(sizes.map((size) => '-'.repeat(size))), ...body.map(line)].join('\n')
}

export function formatTable(report) {
  return table(['指标', '数值'], [...flatten(report)].map(([name, value]) => [name, String(value)]))
}

export function formatComparison(baseline, current) {
  const before = flatten(baseline)
  const after = flatten(current)
  const names = [...after.keys(), ...[...before.keys()].filter((name) => !after.has(name))]
  const body = names.map((name) => {
    const a = before.get(name)
    const b = after.get(name)
    let delta = ''
    if (typeof a === 'number' && typeof b === 'number') {
      const diff = Number((b - a).toFixed(2))
      delta = `${diff > 0 ? '+' : ''}${diff}${a ? ` (${diff > 0 ? '+' : ''}${((diff / a) * 100).toFixed(0)}%)` : ''}`
    } else if (a !== undefined && b !== undefined && a !== b) delta = '变化'
    return [name, String(a ?? '—'), String(b ?? '—'), delta]
  })
  return `对照基线 ${baseline.meta?.timestamp}（head ${baseline.meta?.head}）\n${table(['指标', '基线', '本次', '差异'], body)}`
}
