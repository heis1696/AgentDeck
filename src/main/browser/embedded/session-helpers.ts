// 内置浏览器纯会话与加载辅助函数（从 tabs.ts 拆出，保持模块体积与职责清晰）。
import type { DownloadItem, Session, WebContents } from 'electron'
import type { ExternalProxy } from '../../../shared/browser/external'

/** 卡死的网页不会响应关闭，超过这个时间就结束它的渲染进程 */
const CLOSE_TIMEOUT_MS = 1_000
export const CLEAR_FAILED = '部分数据没能清除，请重试或退出 AgentDeck 后确认释放'
const CLIPBOARD_WRITE = 'clipboard-sanitized-write'

/** 等待有上限；到时返回 undefined，原操作继续在后台进行 */
export function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout
  return Promise.race([
    work,
    new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms) })
  ]).finally(() => clearTimeout(timer))
}

export function loadError(code: number): string {
  const reason = [-105, -137].includes(code) ? '找不到这个网站，请检查网址'
    : [-111, -115, -120, -121, -127, -130, -136, -140].includes(code) ? '代理连不上，请检查代理设置'
      : code <= -200 && code > -300 ? '网站的证书不安全，已停止打开'
        : code === -106 ? '没有连接网络'
          : [-7, -100, -101, -102, -103, -104, -108, -109, -118].includes(code) ? '连不上这个网站'
            : '网页打不开'
  return `${reason}（错误 ${code}）`
}

export const sameProxy = (a: ExternalProxy, b: ExternalProxy): boolean =>
  a.mode === b.mode && (a.mode !== 'custom' || b.mode !== 'custom' || a.server === b.server)

/** 正处在「加载失败、警告即将输出」这一小段时间里的网页 */
const failing = new Set<WebContents>()
let restoreWarning: (() => void) | undefined

/**
 * Electron 在 did-fail-provisional-load 与 did-fail-load 之间同步输出一条带完整网址的警告（含子框架）。
 * 只在这一小段时间里丢掉它；多个网页同时失败时共用一层包装，全部结束才恢复。
 */
export function muteLoadWarning(contents: WebContents): void {
  const done = () => {
    if (failing.delete(contents) && !failing.size) restoreWarning?.()
  }
  contents.on('did-fail-provisional-load', (_event, code) => {
    if (code === -3) return
    failing.add(contents)
    if (!restoreWarning) {
      const original = process.emitWarning
      process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
        if (String(warning).startsWith('Failed to load URL:')) return
        ;(original as (...args: unknown[]) => void).call(process, warning, ...rest)
      }) as typeof process.emitWarning
      restoreWarning = () => {
        process.emitWarning = original
        restoreWarning = undefined
      }
    }
    // did-fail-load 没有到来时的兜底
    setImmediate(done)
  })
  contents.on('did-fail-load', done)
}

/** 去掉应用名与 Electron，Chrome 只保留主版本，与普通 Chrome 一致 */
function plainUserAgent(value: string): string {
  return value
    .replace(/(\(KHTML, like Gecko\)) .*?(Chrome\/\d+)\S*/, '$1 $2.0.0.0')
    .replace(/ (?:Electron|AgentDeck)\/\S+/gi, '')
}

export function prepareSession(target: Session, downloads: Set<DownloadItem>): void {
  // 必须最先关闭：拼写检查会从 Google 下载词典
  target.setSpellCheckerEnabled(false)
  target.setUserAgent(plainUserAgent(target.getUserAgent()))
  target.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === CLIPBOARD_WRITE))
  target.setPermissionCheckHandler((_contents, permission) => (permission as string) === CLIPBOARD_WRITE)
  target.setDevicePermissionHandler(() => false)
  target.setDisplayMediaRequestHandler((_request, callback) => callback(null))
  target.on('will-download', (_event, item) => {
    // 不设保存路径，Electron 就会弹出系统保存对话框，取消即中止。
    // 不用 file-dialog.ts：它会把保存目录写进 userData
    item.setSaveDialogOptions({ title: '保存下载的文件' })
    downloads.add(item)
    item.once('done', () => downloads.delete(item))
  })
}

/** close() 是异步的：网页的 unload 脚本跑完才真正销毁，必须等它结束再清除，否则可能写回数据 */
export async function closeContents(contents: WebContents): Promise<void> {
  if (contents.isDestroyed()) return
  const gone = new Promise<void>((resolve) => contents.once('destroyed', () => resolve()))
  // 默认不等待 beforeunload
  contents.close()
  await within(gone, CLOSE_TIMEOUT_MS)
  if (contents.isDestroyed()) return
  contents.forcefullyCrashRenderer()
  contents.close()
  await gone
}

export async function wipeSession(target: Session): Promise<void> {
  // 先断开连接，避免还在传输的响应写回数据
  const first = await Promise.allSettled([(async () => target.closeAllConnections())()])
  const rest = await Promise.allSettled([
    (async () => target.clearStorageData())(),
    (async () => target.clearCache())(),
    (async () => target.clearAuthCache())(),
    (async () => target.clearHostResolverCache())()
  ])
  if ([...first, ...rest].some((item) => item.status === 'rejected')) throw new Error(CLEAR_FAILED)
}
