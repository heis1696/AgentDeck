import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isAutoCompactRule, type AutoCompactRule } from '../../shared/auto-compact'
import type { ContextUsagePatch } from '../../shared/types'

export interface DshCompactionPolicy {
  auto: boolean
  ratio: number
  headroom: number
  modelHeadroom?: { provider: string; model: string; headroom: number }[]
}

export function defaultDshCompactionPolicy(profile: boolean, rule?: AutoCompactRule): DshCompactionPolicy {
  return {
    auto: rule?.mode !== 'off',
    ratio: rule?.mode === 'on' ? rule.threshold / 100 : profile ? 0.9 : 0.8,
    headroom: profile ? 32_768 : 0
  }
}

export function dshCompactionThresholdPatch(window: number | undefined, policy: DshCompactionPolicy, model?: string, provider?: string): ContextUsagePatch {
  if (!policy.auto || !window) return { clearAutoCompactThreshold: true }
  const matching = policy.modelHeadroom?.filter(route => route.model === model && (!provider || route.provider === provider)) ?? []
  if (!provider && matching.some(route => route.headroom !== policy.headroom)) return { clearAutoCompactThreshold: true }
  const headroom = matching[0]?.headroom ?? policy.headroom
  const threshold = Math.floor(Math.min(window * policy.ratio, window - headroom))
  return threshold > 0 ? { autoCompactThresholdTokens: threshold } : { clearAutoCompactThreshold: true }
}

// 0.4 的 profile 补丁会替换整块 config。借用 CLI 自带的纯配置解析器，按同一层顺序
// 取出当前压缩行，只覆写自动开关和比例，保留摘要、剪枝与 modelPolicies 的其他设置。
// 不调用 --dump-config 或 loadProfile，它们会写用户 profile 的根文件或迁移清单。
const PREPARE_PROFILE_PATCH = `
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const { pathToFileURL } = require('node:url')
const [bin, profile, target, serialized, credentials] = process.argv.slice(1)
const resolve = createRequire(bin).resolve
const load = name => import(pathToFileURL(resolve(name)).href)
const fail = message => { throw new Error(message) }
async function main() {
  const [boot, official, homePaths] = await Promise.all([
    load('@deepseek-ai/dsh-app-boot'), load('@deepseek-ai/dsh-official-bundles'), load('@deepseek-ai/dsh-home-paths')
  ])
  const home = homePaths.resolveDshHome()
  const dir = boot.resolveProfileDir(profile, home)
  const manifest = path.join(dir, 'package.json')
  const shipped = official.PROFILE_TEMPLATES[profile].bundles
  const old = official.INSTALLATION_OWNED_PROFILE_TUPLES[profile]
  let bundles = fs.existsSync(manifest) ? boot.readProfileManifest('dsh', dir).dsh?.profile?.bundles ?? [] : shipped
  if (old && JSON.stringify(bundles) === JSON.stringify(old)) bundles = shipped
  const layers = bundles.filter(name => !official.RETIRED_BUNDLES.has(name)).flatMap(name => {
    const bundleDir = boot.resolveBundleDir('dsh', name, bin, dir)
    const info = boot.readProfileManifest('dsh', bundleDir)
    const bundle = info.dsh.bundle
    boot.assertBundlePlatform(bundle.platforms, process.platform)
    if (boot.evaluatePluginCompatibility(info, boot.readProfileVersionExemptions(dir))?.exempted === false) fail('unsupported')
    return boot.bundlePatchPaths(bundleDir, bundle).map(file => boot.loadOverlayPatches('dsh', file))
  })
  layers.push(boot.loadOptionalPatches('dsh', path.join(dir, 'cordis.patch.yml')) ?? [])
  layers.push(boot.loadOptionalPatches('dsh', path.join(home, 'cordis.patch.yml')) ?? [])
  if (credentials) layers.push(boot.loadOverlayPatches('dsh', credentials))
  const row = boot.composeEntries(layers).find(entry => entry.id === 'compaction-basic')
  const name = '@deepseek-ai/dsh-compaction-basic'
  if (!row || row.name !== name || (row.disabled !== undefined && row.disabled !== false)) fail('plugin')
  const plugin = boot.readProfileManifest('dsh', boot.resolveBundleDir('dsh', name, bin, dir))
  if (!/^0\\.4\\./.test(plugin.version)) fail('unsupported')
  const config = row.config ?? {}
  if (typeof config !== 'object' || Array.isArray(config) || config.__jsExpr) fail('dynamic')
  const rule = JSON.parse(serialized)
  const auto = rule.mode === 'on'
  const next = { ...config, auto }
  const policy = { auto, ratio: 0.9, headroom: 32768, modelHeadroom: [] }
  if (auto) {
    next.thresholdRatio = policy.ratio = rule.threshold / 100
    const positiveInteger = value => Number.isSafeInteger(value) && value > 0
    const validateRetention = (retainTail, ratio) => {
      if (retainTail !== undefined && typeof retainTail !== 'boolean') fail('dynamic')
      if (!retainTail) return
      if (ratio !== undefined && typeof ratio !== 'number') fail('dynamic')
      if ((ratio ?? 0.16) >= policy.ratio) fail('retention')
    }
    if (config.headroomTokens !== undefined) {
      if (!positiveInteger(config.headroomTokens)) fail('dynamic')
      policy.headroom = config.headroomTokens
    }
    if (config.modelPolicies !== undefined) {
      if (!Array.isArray(config.modelPolicies)) fail('dynamic')
      next.modelPolicies = config.modelPolicies.map(route => {
        if (!route || typeof route.provider !== 'string' || typeof route.model !== 'string') fail('dynamic')
        if (route.headroomTokens !== undefined) {
          if (!positiveInteger(route.headroomTokens)) fail('dynamic')
          policy.modelHeadroom.push({ provider: route.provider, model: route.model, headroom: route.headroomTokens })
        }
        validateRetention(route.retainTail ?? config.retainTail, route.retainRatio ?? config.retainRatio)
        return { ...route, thresholdRatio: policy.ratio }
      })
    }
    validateRetention(config.retainTail, config.retainRatio)
  }
  fs.writeFileSync(target, JSON.stringify([{ id: row.id, config: next }]), { mode: 0o600, flag: 'wx' })
  process.stdout.write(JSON.stringify({ policy }))
}
main().catch(error => {
  const known = ['plugin', 'dynamic', 'retention', 'unsupported']
  process.stdout.write(JSON.stringify({ error: known.includes(error.message) ? error.message : 'unsupported' }))
})
`

const CONFIG_ERRORS: Record<string, string> = {
  plugin: '当前 profile 未启用官方 compaction-basic 插件',
  dynamic: '当前 profile 的压缩配置无法静态合成',
  retention: '所选阈值必须高于当前 profile 的保留比例',
  unsupported: '当前 CLI 或 profile 不支持安全的进程级覆盖（需要官方 DSH 0.4.x）'
}

export async function prepareDshProfileCompaction(
  node: string, bin: string, profile: 'acp' | 'headless', cwd: string, rule: AutoCompactRule, credentialsPatch?: string
): Promise<{ patchPath: string; policy: DshCompactionPolicy; cleanup: () => void }> {
  if (!isAutoCompactRule('dsh', rule)) {
    throw Object.assign(new Error('DSH 自动压缩阈值必须是 17–100 的整数百分比'), { delivery: 'not_sent' as const })
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-dsh-compact-'))
  const patchPath = path.join(dir, 'compaction.yml')
  const cleanup = () => { try { fs.rmSync(patchPath, { force: true }); fs.rmdirSync(dir) } catch {} }
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(node, ['-e', PREPARE_PROFILE_PATCH, bin, profile, patchPath, JSON.stringify(rule), credentialsPatch ?? ''], {
        cwd, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 5_000, windowsHide: true
      }, (error, out) => error ? reject(new Error(CONFIG_ERRORS.unsupported)) : resolve(out))
    })
    const result = JSON.parse(stdout) as { policy?: DshCompactionPolicy; error?: string }
    if (!result.policy) throw new Error(CONFIG_ERRORS[result.error ?? 'unsupported'] ?? CONFIG_ERRORS.unsupported)
    return { patchPath, policy: result.policy, cleanup }
  } catch (error) {
    cleanup()
    const message = error instanceof Error ? error.message : CONFIG_ERRORS.unsupported
    throw Object.assign(new Error(`DSH 无法应用自动压缩设置：${message}`), { delivery: 'not_sent' as const })
  }
}
