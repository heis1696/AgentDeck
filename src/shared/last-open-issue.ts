// 上次打开的 Issue 持久化契约（主进程 userData/last-open-issue.json 与渲染层共享）
//
// 设计原则：
// - 任意方式退出（正常退出、热更重启、任务管理器强杀、崩溃、断电）均不依赖退出钩子；
//   用户每次打开/切换 Issue 时即刻原子落盘，下次启动即可弹出快捷恢复卡。
// - 本文件零运行时依赖，供主进程持久化、IPC 入参校验、渲染层降级兜底共用。

export type LastOpenIssueKind = 'task' | 'meeting'

export interface LastOpenIssueRecord {
  /** 导航目标 id（普通 Issue 为根 taskId，团队会议为 meeting:<meetingId>） */
  targetId: string
  /** 目标种类：普通任务/Issue 或团队会议 */
  kind: LastOpenIssueKind
  /** 关联根 taskId（会议可省略或记容器任务 id） */
  taskId?: string
  /** 关联 Issue id（如 iss_xxx；阶段接力或队长转接后可跨 taskId 追到最新执行） */
  issueId?: string
  /** 关联 Issue 编号快照（如 ISS-42；实时目录加载后以最新值为准） */
  issueIdentifier?: string
  /** 关联会议 id（kind='meeting' 时必填） */
  meetingId?: string
  /** 最近打开时的标题快照（实时目录加载后以实时标题为准） */
  title: string
  /** 最近打开时的工作目录快照（实时目录加载后以实时目录为准） */
  workdir?: string
  /** 最后一次打开或切换到该 Issue 的时间戳（epoch ms） */
  openedAt: number
}

export type LastOpenIssueInput = Omit<LastOpenIssueRecord, 'openedAt'> & {
  openedAt?: number
}

/** 删除单条记录的入参：按 targetId 从列表中摘除（渲染层清理已失效记录用） */
export interface LastOpenIssueRemoveInput {
  removeTargetId: string
}

/** issues:last-open-set 的入参联合：单条 upsert 或按 targetId 删除（两族字段互斥，
 *  { targetId, kind, title, removeTargetId } 这类混合对象编译期报错，运行时由
 *  parseLastOpenIssueInput 拒收）。
 *  never 标记放在删除分支而非记录分支：`'removeTargetId' in x` 窄化要求记录分支
 *  不声明该键（src/main/ipc/issues.ts 依赖此窄化把 removeTargetId 收窄为 string）。 */
export type LastOpenIssueMutationInput =
  | LastOpenIssueInput
  | (LastOpenIssueRemoveInput & { [K in keyof LastOpenIssueInput]?: never })

export const LAST_OPEN_ISSUE_MAX_ID_CHARS = 200
export const LAST_OPEN_ISSUE_MAX_TITLE_CHARS = 300
export const LAST_OPEN_ISSUE_MAX_WORKDIR_CHARS = 1000
export const LAST_OPEN_ISSUE_MAX_IDENTIFIER_CHARS = 64
/** 列表最多保留的最近打开记录数 */
export const LAST_OPEN_ISSUE_MAX_RECORDS = 5

/** 身份字段严格校验：超长直接拒绝，绝不截断以免与另一目标碰撞 */
function strictOptionalId(value: unknown, maxLen: number): { ok: true; value?: string } | { ok: false } {
  if (value === undefined) return { ok: true }
  if (typeof value !== 'string') return { ok: false }
  const trimmed = value.trim()
  if (!trimmed) return { ok: true }
  if (trimmed.length > maxLen) return { ok: false }
  return { ok: true, value: trimmed }
}

/** 展示文本字段允许裁剪至上限 */
function trimDisplayText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.slice(0, maxLen)
}

function positiveTruncatedInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const truncated = Math.trunc(value)
  return truncated > 0 ? truncated : null
}

/**
 * 把任意反序列化对象归一成合法的 LastOpenIssueRecord；非法/残缺/身份超长一律返回 null。
 * - `defaultOpenedAt` 缺省时要求 `raw.openedAt` 截断后为正整数（读取落盘时）；
 *   传入 `now` 时允许输入省略 `openedAt`（写入侧兜底）。
 */
export function normalizeLastOpenIssueRecord(
  raw: unknown,
  defaultOpenedAt?: number
): LastOpenIssueRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const targetIdCheck = strictOptionalId(obj.targetId, LAST_OPEN_ISSUE_MAX_ID_CHARS)
  const title = trimDisplayText(obj.title, LAST_OPEN_ISSUE_MAX_TITLE_CHARS)
  const kind = obj.kind === 'task' || obj.kind === 'meeting' ? obj.kind : null
  if (!targetIdCheck.ok || !targetIdCheck.value || !title || !kind) return null
  const targetId = targetIdCheck.value

  const openedAt =
    obj.openedAt !== undefined
      ? positiveTruncatedInt(obj.openedAt)
      : positiveTruncatedInt(defaultOpenedAt)
  if (openedAt === null) return null

  const taskIdCheck = strictOptionalId(obj.taskId, LAST_OPEN_ISSUE_MAX_ID_CHARS)
  const issueIdCheck = strictOptionalId(obj.issueId, LAST_OPEN_ISSUE_MAX_ID_CHARS)
  const meetingIdCheck = strictOptionalId(obj.meetingId, LAST_OPEN_ISSUE_MAX_ID_CHARS)
  if (!taskIdCheck.ok || !issueIdCheck.ok || !meetingIdCheck.ok) return null

  const taskId = taskIdCheck.value
  const issueId = issueIdCheck.value
  const meetingId = meetingIdCheck.value
  const issueIdentifier = trimDisplayText(obj.issueIdentifier, LAST_OPEN_ISSUE_MAX_IDENTIFIER_CHARS)
  const workdir = trimDisplayText(obj.workdir, LAST_OPEN_ISSUE_MAX_WORKDIR_CHARS)

  if (kind === 'meeting') {
    if (!meetingId || targetId !== `meeting:${meetingId}`) return null
  } else if (targetId.startsWith('meeting:')) {
    return null
  }

  return {
    targetId,
    kind,
    ...(taskId ? { taskId } : {}),
    ...(issueId ? { issueId } : {}),
    ...(issueIdentifier ? { issueIdentifier } : {}),
    ...(meetingId ? { meetingId } : {}),
    title,
    ...(workdir ? { workdir } : {}),
    openedAt
  }
}

/**
 * 把反序列化的落盘内容归一成最近打开记录列表（新格式 {version:2,records:[...]}、
 * 裸数组、或旧版单条记录对象均兼容）；带 version/records 容器字段但非合法 v2 的
 * 未知版本对象一律返回 null，不回退旧单条解析。逐条走 normalizeLastOpenIssueRecord，
 * 非法条目丢弃；按 targetId 去重（openedAt 最新获胜、同时戳保留先入者——写入侧把
 * 新记录放合并序列首位，同毫秒 upsert 时新快照覆盖旧快照）、openedAt 降序、截断至
 * LAST_OPEN_ISSUE_MAX_RECORDS；全部非法/为空返回 null。
 */
export function normalizeLastOpenIssueRecords(
  raw: unknown,
  defaultOpenedAt?: number
): LastOpenIssueRecord[] | null {
  let items: unknown[]
  if (Array.isArray(raw)) {
    items = raw
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>
    if (obj.version === undefined && obj.records === undefined) {
      // 不带容器字段的纯对象：旧版单条记录
      items = [raw]
    } else if (obj.version === 2 && Array.isArray(obj.records)) {
      items = obj.records
    } else {
      // 带 version/records 容器字段但非合法 v2（未知版本）：拒绝按旧单条解析
      return null
    }
  } else {
    return null
  }
  const byTarget = new Map<string, LastOpenIssueRecord>()
  for (const item of items) {
    const record = normalizeLastOpenIssueRecord(item, defaultOpenedAt)
    if (!record) continue
    const existing = byTarget.get(record.targetId)
    if (!existing || record.openedAt > existing.openedAt) byTarget.set(record.targetId, record)
  }
  const records = [...byTarget.values()]
    .sort((a, b) => b.openedAt - a.openedAt)
    .slice(0, LAST_OPEN_ISSUE_MAX_RECORDS)
  return records.length > 0 ? records : null
}
