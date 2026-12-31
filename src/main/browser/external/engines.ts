import type { ManagedEngineStatus, ExternalEngine, ExternalEngineId, ExternalManagedEngineId } from '../../../shared/browser/external'
import { createLocalEngineFinder } from './local-engines'
import { createManagedEngine, FINGERPRINT_RELEASE, type ManagedEngine, type ManagedEngineDeps } from './managed-engine'

const MANAGED_NAME = 'ungoogled-chromium'
const FINGERPRINT_NAME = 'fingerprint-chromium'

/** 可启动的内核；exePath 只在主进程内使用，不下发渲染层 */
export interface ResolvedEngine {
  id: ExternalEngineId
  name: string
  version?: string
  exePath: string
}

export interface ExternalEngineManagerOptions {
  /** 托管内核的安装根目录 */
  managedDir: string
  /** 指纹内核的安装根目录，不能与 managedDir 相同：清扫会删掉另一种内核 */
  fingerprintDir: string
  onChange: () => void
}

export interface ExternalEngineManager {
  /** 固定顺序返回全部内核，未安装的 available=false */
  list(): Promise<ExternalEngine[]>
  managed(id?: ExternalManagedEngineId): ManagedEngineStatus
  /** 启动前调用；内核不可用时抛中文错误 */
  resolve(id: ExternalEngineId): Promise<ResolvedEngine>
  /** 受理即返回，下载在后台进行；重复调用不会重复下载 */
  install(id?: ExternalManagedEngineId): void
  cancelInstall(id?: ExternalManagedEngineId): Promise<void>
  remove(id?: ExternalManagedEngineId): Promise<void>
  dispose(): Promise<void>
}

export function createExternalEngineManager(options: ExternalEngineManagerOptions): ExternalEngineManager {
  return createEngineManagerWithDeps(options)
}

/** 供测试注入发布清单、fetch、架构与环境变量；生产代码只用 createExternalEngineManager */
export function createEngineManagerWithDeps(
  options: ExternalEngineManagerOptions,
  deps: ManagedEngineDeps & { env?: NodeJS.ProcessEnv } = {}
): ExternalEngineManager {
  const managed = createManagedEngine(options, deps)
  const fingerprint = createManagedEngine(
    { managedDir: options.fingerprintDir, onChange: options.onChange, release: FINGERPRINT_RELEASE },
    { ...deps, release: undefined }
  )
  const pick = (id?: ExternalManagedEngineId): ManagedEngine => id === 'fingerprint' ? fingerprint : managed
  const local = createLocalEngineFinder(deps.env)

  return {
    async list() {
      const found = await local.list()
      const status = managed.status()
      const available = status.state === 'ready'
      return [
        { id: 'ungoogled', name: MANAGED_NAME, kind: 'managed', available, version: available ? status.version : undefined },
        ...found.map((item): ExternalEngine => (
          { id: item.id, name: item.name, kind: 'local', available: !!item.exePath, version: item.version }
        ))
      ]
    },
    managed: (id) => pick(id).status(),
    async resolve(id) {
      if (id === 'ungoogled' || id === 'fingerprint') {
        const engine = pick(id)
        const exePath = await engine.resolve()
        return { id, name: id === 'fingerprint' ? FINGERPRINT_NAME : MANAGED_NAME, version: engine.status().version, exePath }
      }
      const { name, version, exePath } = await local.find(id)
      if (!exePath) {
        options.onChange()
        throw new Error(`未找到 ${name}，请确认已安装`)
      }
      return { id, name, version, exePath }
    },
    install: (id) => pick(id).install(),
    cancelInstall: (id) => pick(id).cancelInstall(),
    remove: (id) => pick(id).remove(),
    async dispose() { await Promise.all([managed.dispose(), fingerprint.dispose()]) }
  }
}
