// Git 工作台错误分类表（阶段 4）：错误码穷举、每个码的分类元数据，以及 stderr → 错误码的归一函数。
// 零 Node / Electron 依赖：主进程 fail()/check() 收口、渲染层横幅文案与 smoke 共同消费。
import type { GitUiErrorCode } from './core'
import { classifyGitAuthFailure } from './credentials'

/** 错误大类：param=入参；access=目录/权限；state=仓库或引用状态；conflict=冲突；dirty=工作区不干净；auth=凭据；identity=Git 身份；cancelled=取消；timeout=超时；git=其它 Git 失败；ai=模型服务；missing=对象/任务不存在；unsupported=能力不可用 */
export type GitUiErrorKind =
  | 'param' | 'access' | 'state' | 'conflict' | 'dirty' | 'auth' | 'identity'
  | 'cancelled' | 'timeout' | 'git' | 'ai' | 'missing' | 'unsupported'
export interface GitUiErrorMeta {
  code: GitUiErrorCode
  kind: GitUiErrorKind
  /** 横幅胶囊用的短语（如「已被改动」「凭据失效」） */
  title: string
  /** 一句话处置建议（如「请刷新后重试」） */
  hint: string
  /** 原样重试有意义 */
  retryable: boolean
}
/** 全部错误码的运行时穷举（与 core.ts 的 GitUiErrorCode 联合类型一致；smoke 核对两边完全相同） */
export const GIT_UI_ERROR_CODES = [
  'bad-request', 'dir-not-allowed', 'not-a-repo', 'readonly-managed', 'locked-by-task', 'stale-ref', 'conflict',
  'dirty-worktree', 'auth-required', 'no-git-identity', 'amend-blocked', 'cancelled', 'timeout', 'git-failed',
  'ai-failed', 'not-found', 'unsupported'
] as const satisfies readonly GitUiErrorCode[]

export const GIT_UI_ERROR_META: Record<GitUiErrorCode, GitUiErrorMeta> = {
  'bad-request': {
    code: 'bad-request',
    kind: 'param',
    title: '参数无效',
    hint: '请求参数或路径无效，请检查输入后重试',
    retryable: false
  },
  'dir-not-allowed': {
    code: 'dir-not-allowed',
    kind: 'access',
    title: '目录不可用',
    hint: '请先通过「添加仓库」把该目录加入列表',
    retryable: false
  },
  'not-a-repo': {
    code: 'not-a-repo',
    kind: 'state',
    title: '不是 Git 仓库',
    hint: '当前目录未初始化 Git 仓库，请确认目录或先执行 git init',
    retryable: false
  },
  'readonly-managed': {
    code: 'readonly-managed',
    kind: 'access',
    title: '只读工作树',
    hint: '当前目录为只读的关联工作树，请在主仓库执行写操作',
    retryable: false
  },
  'locked-by-task': {
    code: 'locked-by-task',
    kind: 'state',
    title: 'Git 操作占用中',
    hint: '有任务正在执行 Git 操作，等待其结束后重试',
    retryable: true
  },
  'stale-ref': {
    code: 'stale-ref',
    kind: 'state',
    title: '已被改动',
    hint: '分支或提交在你确认之后被改动，刷新后重新选择目标再执行；原操作未做任何改动',
    retryable: false
  },
  conflict: {
    code: 'conflict',
    kind: 'conflict',
    title: '产生冲突',
    hint: '操作引发文件冲突，请在冲突解决区处理后继续或中止',
    retryable: false
  },
  'dirty-worktree': {
    code: 'dirty-worktree',
    kind: 'dirty',
    title: '工作区有改动',
    hint: '工作区有未提交改动与目标冲突，先提交或贮藏后再执行',
    retryable: false
  },
  'auth-required': {
    code: 'auth-required',
    kind: 'auth',
    title: '凭据失效',
    hint: '点击「凭据登录」更新访问令牌或改用系统登录',
    retryable: false
  },
  'no-git-identity': {
    code: 'no-git-identity',
    kind: 'identity',
    title: '未配置 Git 身份',
    hint: '请先在本机 Git 配置 user.name 与 user.email',
    retryable: false
  },
  'amend-blocked': {
    code: 'amend-blocked',
    kind: 'state',
    title: '无法修补提交',
    hint: '该提交已推送至远端或为合并提交，请改用新提交记录改动',
    retryable: false
  },
  cancelled: {
    code: 'cancelled',
    kind: 'cancelled',
    title: '已取消',
    hint: '操作已取消，未完成的写入请刷新核对',
    retryable: true
  },
  timeout: {
    code: 'timeout',
    kind: 'timeout',
    title: '超时',
    hint: '操作等待超时，请检查网络连接、代理设置或远端状态后重试',
    retryable: true
  },
  'git-failed': {
    code: 'git-failed',
    kind: 'git',
    title: '操作失败',
    hint: '请查看命令日志或展开详情核对原因后重试',
    retryable: true
  },
  'ai-failed': {
    code: 'ai-failed',
    kind: 'ai',
    title: '模型服务失败',
    hint: '检查模型服务配置与额度后重试',
    retryable: true
  },
  'not-found': {
    code: 'not-found',
    kind: 'missing',
    title: '对象不存在',
    hint: '对象可能已被清理或引用不存在，刷新后重试',
    retryable: false
  },
  unsupported: {
    code: 'unsupported',
    kind: 'unsupported',
    title: '暂不支持',
    hint: '当前 Git 版本或运行环境不支持该能力',
    retryable: false
  }
}

export function describeGitUiError(code: GitUiErrorCode): GitUiErrorMeta {
  return GIT_UI_ERROR_META[code] ?? { ...GIT_UI_ERROR_META['git-failed'], code }
}

export interface GitStderrClassification {
  code: GitUiErrorCode
  /** stderr 明确报告超时 */
  timedOut?: boolean
  /** 覆盖类错误的细粒度分类（untracked / tracked） */
  overwriteKind?: 'untracked' | 'tracked'
}

const TIMEOUT_RE = /\btimed?\s*out\b|\btimeout\b/i
const NO_IDENTITY_RE = /please tell me who you are|unable to auto-detect email address|empty ident name\s+(?:\([^)\r\n]*\)\s+)?not allowed/i
const NOT_REPO_RE = /not a git repository/i
const NOT_FOUND_RE = /\bbad object\b|unknown revision or path not in the working tree|invalid object name|\bbad revision\b|pathspec\s+['"][^'"\r\n]*['"]\s+did not match any files?(?:\(s\))?/i
const UNTRACKED_OVERWRITE_RE = /untracked working tree files?\s+would be overwritten\b/i
const DIRTY_WORKTREE_RE = /your local changes to the following files would be overwritten\b|please commit your changes or stash them\b|cannot\s+(?:pull|merge|rebase|revert|cherry-pick)[^:\r\n]*[: ][^\r\n]*(?:you have unstaged|your local changes)/i
const CONFLICT_RE = /\bconflict\s*\(|automatic merge failed;\s*fix conflicts|\bcould not apply\s+\S+/i
const STALE_REF_RE = /cannot lock ref\b|\bis at [0-9a-f]{7,64} but expected\b|reference already exists/i
const AUTH_EXTRA_RE = /host key verification failed|\b(?:401|403)\b[^\r\n]*(?:forbidden|unauthorized|access)/i
const INDEX_LOCK_RE = /unable to create '[^\r\n']*index\.lock':\s*file exists/i
const PUSH_REJECT_RE = /failed to push some refs\b|\bnon-fast-forward\b|\bfetch first\b/i

/** 把 git stderr 归一成错误码；保守只认 Git 官方文案，按优先级返回首个命中，无法识别时用 fallback（默认 git-failed） */
export function classifyGitStderr(text: string, fallback: GitUiErrorCode = 'git-failed'): GitStderrClassification {
  if (typeof text !== 'string' || !text.trim()) return { code: fallback }
  if (TIMEOUT_RE.test(text)) return { code: 'timeout', timedOut: true }
  if (NO_IDENTITY_RE.test(text)) return { code: 'no-git-identity' }
  if (NOT_REPO_RE.test(text)) return { code: 'not-a-repo' }
  if (NOT_FOUND_RE.test(text)) return { code: 'not-found' }
  if (UNTRACKED_OVERWRITE_RE.test(text)) return { code: 'dirty-worktree', overwriteKind: 'untracked' }
  if (DIRTY_WORKTREE_RE.test(text)) return { code: 'dirty-worktree' }
  if (CONFLICT_RE.test(text)) return { code: 'conflict' }
  if (STALE_REF_RE.test(text)) return { code: 'stale-ref' }
  if (classifyGitAuthFailure(text).authRequired || AUTH_EXTRA_RE.test(text)) return { code: 'auth-required' }
  if (INDEX_LOCK_RE.test(text)) return { code: 'git-failed' }
  if (PUSH_REJECT_RE.test(text)) return { code: 'git-failed' }
  return { code: fallback }
}
