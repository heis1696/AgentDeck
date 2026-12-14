// 主进程统一外网 fetch 适配器：
// - Electron 主进程就绪时走 Chromium 网络栈（net.fetch），自动遵守 Windows/macOS 系统代理、PAC 与系统证书；
// - 纯 Node 环境（smoke 测试、构建脚本、ELECTRON_RUN_AS_NODE）或 app 尚未就绪时安全回退到 globalThis.fetch；
// - 严禁用于本地 loopback 通信（如 sidecar 127.0.0.1），后者必须继续走原生 fetch 直连。
import { createRequire } from 'node:module'

export type ElectronNetFetch = (
  input: string | Request,
  init?: RequestInit & { bypassCustomProtocolHandlers?: boolean }
) => Promise<Response>

interface ElectronNetModule {
  app?: { isReady?: () => boolean }
  net?: { fetch?: ElectronNetFetch }
}

const BACKEND_SYMBOL = Symbol.for('agentdeck.systemFetchBackend')
type GlobalWithBackend = typeof globalThis & { [BACKEND_SYMBOL]?: ElectronNetFetch | null }

/** 由 src/main/index.ts 在 app 就绪后显式注入 Electron net.fetch（跨 chunk/热更边界共享同一进程槽位） */
export function registerElectronNetFetch(fn: ElectronNetFetch | null): void {
  const g = globalThis as GlobalWithBackend
  if (fn) g[BACKEND_SYMBOL] = fn
  else delete g[BACKEND_SYMBOL]
}

function getRegisteredElectronFetch(): ElectronNetFetch | null {
  return (globalThis as GlobalWithBackend)[BACKEND_SYMBOL] ?? null
}

/** 兜底探测：未显式注册但在 Electron 浏览器/utility 进程中运行时，按需动态读取 electron.net.fetch */
function probeElectronNetFetch(): ElectronNetFetch | null {
  const procType = (process as NodeJS.Process & { type?: string }).type
  if (!process.versions?.electron || (procType !== 'browser' && procType !== 'utility')) return null
  try {
    // 模块名用拼接避开 esbuild/rollup 在纯 Node smoke 中把 electron 静态打进 bundle
    const moduleId = ['elec', 'tron'].join('')
    const mod = createRequire(__filename)(moduleId) as ElectronNetModule
    if (procType === 'browser' && mod?.app?.isReady && !mod.app.isReady()) return null
    if (typeof mod?.net?.fetch === 'function') {
      return mod.net.fetch.bind(mod.net)
    }
  } catch {
    // 非 Electron 环境或模块不可用时静默回退
  }
  return null
}

/**
 * 遵循系统代理的外网 fetch（与标准 typeof fetch 签名兼容）。
 * 每次调用动态解析后端，既保证 Electron app 就绪后切到 net.fetch，也兼容 smoke 测试对 globalThis.fetch 的替换。
 */
export function systemFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> {
  const electronFetch = getRegisteredElectronFetch() ?? probeElectronNetFetch()
  if (electronFetch) {
    // Electron net.fetch 只接受 string | Request，不接受 URL 实例
    const normalizedInput = input instanceof URL ? input.toString() : input
    return electronFetch(normalizedInput, { ...init, bypassCustomProtocolHandlers: true })
  }
  return globalThis.fetch(input, init)
}
