// 单日视图与日期导航的纯函数：本地 0 点口径、日期文案、下拉选项、30 天保留窗角标与统一空态文案。
export const DAY = 86_400_000
export const EXPIRING_TITLE = '超过 30 天且全部执行终结的 Issue 会被自动清理；未完成工作始终保留'
/** 选中日期没有任何卡片时，列空态的统一提示 */
export const BOARD_EMPTY_DAY_HINT = '这一天没有 Issue'
export const BOARD_EMPTY_ALL_HINT = '还没有 Issue'

/** 本地时区当日 0 点：单日视图跨天归属的唯一基准 */
export function boardDayFloor(ts: number): number {
  return new Date(ts).setHours(0, 0, 0, 0)
}

/** 本地日期键 YYYY-MM-DD（日节头 DOM 标记 / 下拉选项展示） */
export function boardDayKey(floor: number): string {
  const day = new Date(floor)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`
}

/** 顶栏日期文案：今天·9月18日 / 9月15日，跨年补年份 */
export function formatBoardDay(floor: number, todayFloor: number): string {
  const day = new Date(floor)
  const monthDay = `${day.getMonth() + 1}月${day.getDate()}日`
  if (floor === todayFloor) return `今天·${monthDay}`
  return day.getFullYear() === new Date(todayFloor).getFullYear() ? monthDay : `${day.getFullYear()}年${monthDay}`
}

/** 单步日期导航：+1 向未来但钳在今天，-1 向过去不设上限（受 30 天保留窗自然约束） */
export function shiftBoardDay(floor: number, delta: number, todayFloor: number): number {
  return delta > 0 ? Math.min(floor + DAY, todayFloor) : floor - DAY
}

/** 时间戳是否归属选中日期（本地 0 点至次日 0 点） */
export function onBoardDay(ts: number, floor: number): boolean {
  return boardDayFloor(ts) === floor
}

/** 日期下拉选项：只列有卡片的日期（去重降序），空日期不列；超龄受保护日期自然保留 */
export function boardDayOptions(timestamps: number[]): number[] {
  return [...new Set(timestamps.map(boardDayFloor))].sort((a, b) => b - a)
}

/** 选中日期是否已越过 30 天保留窗（这一天还可见的卡都是受保护卡，节头出现「将自动清理」角标） */
export function isOverAgeDay(floor: number, todayFloor: number): boolean {
  return todayFloor - floor >= 30 * DAY
}
