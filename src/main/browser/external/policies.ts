// 启动前检查浏览器的强制策略：策略优先于命令行，可能让一次性目录、无痕模式或代理设置失效。
import { execFile } from 'node:child_process'
import type { ExternalEngineId, ExternalProxy } from '../../../shared/browser/external'
import { system32 } from './cleanup'

const POLICY_KEYS: Record<ExternalEngineId, string> = {
  ungoogled: 'SOFTWARE\\Policies\\Chromium',
  fingerprint: 'SOFTWARE\\Policies\\Chromium',
  edge: 'SOFTWARE\\Policies\\Microsoft\\Edge',
  chrome: 'SOFTWARE\\Policies\\Google\\Chrome',
  brave: 'SOFTWARE\\Policies\\BraveSoftware\\Brave'
}

/** reg query 的原始输出；键不存在时为空字符串，读取失败抛错 */
export type PolicyReader = (key: string) => Promise<string>

const readRegistry: PolicyReader = (key) => new Promise((resolve, reject) => {
  execFile(system32('reg.exe'), ['query', key], { windowsHide: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
    if (!error) resolve(String(stdout))
    // 键不存在时退出码为 1；超时和无法启动时 code 不是数字 1
    else if (error.code === 1) resolve('')
    else reject(error)
  })
})

/** 值名与子键名统一转小写；字典型策略可能写成子键 */
function parsePolicies(output: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const line of output.split(/\r?\n/)) {
    const value = /^\s+(\S+)\s+REG_\w+\s*(.*)$/.exec(line)
    if (value) found.set(value[1].toLowerCase(), value[2].trim())
    else if (/^HKEY_/i.test(line)) found.set(line.trim().split('\\').pop()!.toLowerCase(), '')
  }
  return found
}

/** 有冲突策略时抛中文错误；读不到策略时按有风险处理 */
export async function assertNoConflictingPolicy(
  engineId: ExternalEngineId, proxy: ExternalProxy, read: PolicyReader = readRegistry
): Promise<void> {
  let policies: Array<Map<string, string>>
  try {
    policies = await Promise.all(['HKLM', 'HKCU'].map(async (hive) => parsePolicies(await read(`${hive}\\${POLICY_KEYS[engineId]}`))))
  } catch {
    throw new Error('无法确认这个浏览器是否受系统策略限制，请稍后重试或换一个内核')
  }
  for (const policy of policies) {
    if (policy.has('userdatadir')) throw new Error('系统策略指定了这个浏览器的数据目录，无法保证清除，请换一个内核')
    const mode = policy.get('inprivatemodeavailability') ?? policy.get('incognitomodeavailability')
    if (mode !== undefined && Number(mode) === 1) throw new Error('系统策略禁用了这个浏览器的无痕模式，请换一个内核')
    if (proxy.mode !== 'system' && [...policy.keys()].some((name) => name.startsWith('proxy'))) {
      throw new Error('系统策略固定了这个浏览器的代理设置，请改为跟随系统代理或换一个内核')
    }
  }
}
