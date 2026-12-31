// 无痕会话的启动参数与初始首选项，全部为纯函数。实测依据见 docs/plan/private-browser.md §3。
import type { ExternalEngineId, FingerprintEnvironment, ExternalProxy } from '../../../shared/browser/external'

const BRANDS = { chrome: 'Chrome', edge: 'Edge' } as const

/**
 * 指纹内核的参数，由种子决定显卡型号、核心数、内存、画布和音频。
 * 平台固定为 Windows：换成别的系统会与本机的字体和屏幕缩放矛盾，反而更显眼。
 */
function fingerprintArgs({ seed, brand, timezone, language, keepData }: FingerprintEnvironment): string[] {
  return [
    ...(keepData ? [] : ['--incognito']),
    `--fingerprint=${seed}`,
    '--fingerprint-platform=windows',
    `--fingerprint-brand=${BRANDS[brand]}`,
    ...(timezone ? [`--timezone=${timezone}`] : []),
    ...(language ? [`--lang=${language}`, `--accept-lang=${language},${language.split('-')[0]}`] : [])
  ]
}

export function buildLaunchArgs(engineId: ExternalEngineId, profileDir: string, proxy: ExternalProxy, environment?: FingerprintEnvironment): string[] {
  return [
    `--user-data-dir=${profileDir}`,
    ...(environment ? fingerprintArgs(environment) : [engineId === 'edge' ? '--inprivate' : '--incognito']),
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-background-mode',
    '--disable-component-update',
    '--disable-breakpad',
    '--disable-crash-reporter',
    '--no-pings',
    // --force-webrtc-ip-handling-policy 实测无效，不要替换成它
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    // Edge 在无痕窗口里也会用 Windows 的微软账号自动登录并请求账号资料
    ...(engineId === 'edge' ? ['--disable-features=msImplicitSignin'] : []),
    ...(proxy.mode === 'direct' ? ['--no-proxy-server'] : []),
    // 默认本机和链路本地地址会绕过代理，<-loopback> 取消这个例外
    ...(proxy.mode === 'custom' ? [`--proxy-server=${proxy.server}`, '--proxy-bypass-list=<-loopback>'] : []),
    'about:blank'
  ]
}

/** 预写到 profile/Default/Preferences：关闭搜索联想，下载前询问位置 */
export function initialPreferences(): string {
  return JSON.stringify({
    search: { suggest_enabled: false },
    download: { prompt_for_download: true }
  })
}
