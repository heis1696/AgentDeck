// git 子进程的共用零件：仓库环境变量清理、性能参数、Windows 树杀。
// runGit（git/exec.ts）与 runGitStream（git-ui/exec.ts）各自保留超时、重试和结果语义，只共用这里的零件。
// 有意不同、不要合并的部分：
// - 树杀：runGit 要确认整树停写（treeKillConfirmed，未确认时调用方禁止清理、逐出、写回落），POSIX 先 SIGTERM 再升级；
//   runGitStream 只为尽快收口，POSIX 直接 SIGKILL，结果只用于诊断文案与截断判定。
// - 撞锁判断：runGit 宽松（GIT_LOCK_ERROR_RE，含 stdout）；runGitStream 只认 stderr 行首的报错，避免重放已有业务输出的命令。
// - 环境：runGit 沿用用户的配置来源与身份，显式 env 原样使用；runGitStream 清掉这些并固定 LC_ALL、禁终端提示。
// 本文件是叶子模块，不得导入 git/ 或 git-ui/ 下的其他文件。
import { spawn } from 'node:child_process'

/** 会劫持 git 仓库解析的定向环境变量：GIT_DIR 指向其他仓库会让 -C 解析到错误目标。 */
export const GIT_REPO_ENV_KEYS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CEILING_DIRECTORIES', 'GIT_NAMESPACE'
] as const

/** 改变配置来源与仓库发现范围的变量。Git 工作台一并清掉；委派侧保留，沿用用户环境里的配置。 */
export const GIT_CONFIG_ENV_KEYS = [
  'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM'
] as const

/** 就地删除指定变量。不区分大小写：Windows 环境变量名本就如此，而复制出来的普通对象区分。 */
export function dropEnvKeys(env: NodeJS.ProcessEnv, ...groups: ReadonlyArray<readonly string[]>): NodeJS.ProcessEnv {
  const drop = new Set(groups.flat())
  for (const key of Object.keys(env)) if (drop.has(key.toUpperCase())) delete env[key]
  return env
}

/** 默认 Git 命令与探测先剥离继承值；调用方随后仍可加入回放流程的私有 GIT_INDEX_FILE。 */
export function repoProbeEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return dropEnvKeys({ ...(env ?? process.env) }, GIT_REPO_ENV_KEYS)
}

export function readOnlyGitEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...repoProbeEnv(env), GIT_OPTIONAL_LOCKS: '0' }
}

/** Git 性能参数：Windows Git 2.50 的系统 etc/gitconfig 默认开启 core.fscache=true，
 *  配合 checkout.workers>1 执行写操作（worktree add / checkout / switch / reset / merge）
 *  会触发 "unable to stat just-written file: No such file or directory"；写命令必须显式
 *  传 core.fscache=false 覆盖系统配置，仅只读命令（status/diff）保留 core.fscache=true 提速。 */
export function gitPerfArgs(readOnly = true): string[] {
  return [
    '-c', 'core.preloadindex=true',
    ...(process.platform === 'win32'
      ? ['-c', `core.fscache=${readOnly ? 'true' : 'false'}`, '-c', 'core.longpaths=true']
      : [])
  ]
}

/** 树杀通道自身的二次 deadline：taskkill 挂死/事件不齐时强制收口——超时路径已判败，
 *  绝不允许因「击杀通道自己 pending」把整条派单链挂住。 */
export const TREE_KILL_DEADLINE_MS = 3000

/** 树杀完成（或通道收口）后给 child close 事件的宽限：窗口内正常退出按真实退出码收场，
 *  窗口外（击杀失败存活）强制按未确认终止判败返回。 */
export const TREE_KILL_CLOSE_GRACE_MS = 500

export type TaskkillOutcome =
  | { confirmed: true }
  /** exit = taskkill 非零退出（含父先退、后代可能仍持锁）；error = 没能启动；deadline = 超时未收口 */
  | { confirmed: false; cause: 'exit' | 'error' | 'deadline'; reason: string }

/** Windows 整树强杀。仅 taskkill 退出码 0 视为确认；有界返回，绝不 reject。
 *  失败后是否再补杀父进程由调用方决定。 */
export function taskkillTree(pid: number): Promise<TaskkillOutcome> {
  return new Promise((resolve) => {
    const failed = (err: unknown): TaskkillOutcome =>
      ({ confirmed: false, cause: 'error', reason: `taskkill error: ${err instanceof Error ? err.message : String(err)}` })
    let killer: ReturnType<typeof spawn>
    try {
      killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } catch (err) {
      resolve(failed(err))
      return
    }
    const deadline = setTimeout(() => {
      try { killer.kill('SIGKILL') } catch { /* 已退出 */ }
      resolve({ confirmed: false, cause: 'deadline', reason: 'tree kill deadline exceeded' })
    }, TREE_KILL_DEADLINE_MS)
    deadline.unref?.()
    const finish = (outcome: TaskkillOutcome) => {
      clearTimeout(deadline)
      resolve(outcome)
    }
    const onDone = (code: number | null) => finish(code === 0
      ? { confirmed: true }
      : { confirmed: false, cause: 'exit', reason: `taskkill exit ${code ?? 'null'}` })
    killer.on('close', onDone)
    killer.on('exit', onDone)
    killer.on('error', (err) => finish(failed(err)))
  })
}
