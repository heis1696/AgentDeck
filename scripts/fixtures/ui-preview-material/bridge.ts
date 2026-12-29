/**
 * 预览资料回填专项的假桥（window.agentdeck 最小实现）：真实 hook/组件在其上运行。
 *
 * 必须先于渲染层模块执行（harness.tsx 里排第一个 import）——api.ts 的 bridge 常量在模块
 * 初始化时读 window.agentdeck，晚一步就是 undefined。
 *
 * 记录面：
 * - openWebPreview 按调用记录 {url, rootId, argc}（argc 用于断言「无根 id 保持一参调用」）；
 * - onWebPreviewMaterial 注册监听并记录释放次数，emitWebPreviewMaterial 手工广播载荷。
 */
import type { AgentDeckApi } from '../../../src/shared/contracts'

export interface OpenWebPreviewCall { url: string; rootId?: string; argc: number }
export interface WebPreviewMaterialPayload { rootId: string; prompt: string }

const state = {
  calls: [] as OpenWebPreviewCall[],
  materialListeners: [] as Array<(material: WebPreviewMaterialPayload) => void>,
  unsubscribeCount: 0
}

const fake = {
  platform: 'linux',
  openWebPreview: function (this: unknown, ...args: unknown[]) {
    const [url, rootId] = args as [string, string?]
    state.calls.push({ url, rootId, argc: args.length })
    return Promise.resolve()
  },
  onWebPreviewMaterial: (cb: (material: WebPreviewMaterialPayload) => void) => {
    state.materialListeners.push(cb)
    return () => {
      state.unsubscribeCount++
      state.materialListeners = state.materialListeners.filter((listener) => listener !== cb)
    }
  },
  openPath: (): Promise<void> => Promise.resolve(),
  workspace: {
    previewMeta: (): Promise<unknown> => Promise.resolve({
      ok: true, path: 'x.html', name: 'x.html', ext: 'html', category: 'html', size: 12,
      url: 'http://127.0.0.1:41739/w/x.html'
    }),
    readFile: (): Promise<unknown> => Promise.resolve({ ok: true, content: '<p>x</p>' }),
    previewWatch: (): Promise<unknown> => Promise.resolve({ ok: false }),
    previewUnwatch: (): Promise<unknown> => Promise.resolve({ ok: true }),
    onFileChanged: (): () => void => () => {},
    registerSandbox: (): Promise<unknown> => Promise.resolve({ ok: true, url: 'http://127.0.0.1:41739/s/sandbox.html' })
  }
}

;(window as unknown as { agentdeck?: unknown }).agentdeck = fake as unknown as AgentDeckApi

export function emitWebPreviewMaterial(material: WebPreviewMaterialPayload | null): void {
  for (const listener of [...state.materialListeners]) listener(material as WebPreviewMaterialPayload)
}

export function getPreviewMaterialBridge() {
  return {
    calls: state.calls,
    unsubscribeCount: () => state.unsubscribeCount,
    listenerCount: () => state.materialListeners.length,
    reset: () => { state.calls.length = 0; state.unsubscribeCount = 0 }
  }
}
