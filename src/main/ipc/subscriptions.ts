import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron'
import fs from 'node:fs'
import type { QuotaAlertTiers, SubscriptionProvider } from '../../shared/subscriptions'
import { cloneDefaultQuotaAlertTiers, isValidQuotaAlertTiers } from '../../shared/subscriptions'
import { assertKeys, parseId, record } from '../ipc-validation'
import { SubscriptionManager } from '../subscriptions'
import { systemFetch } from '../net-fetch'
import type { IpcContext } from './context'

const PROVIDERS = new Set<SubscriptionProvider>(['claude', 'codex', 'antigravity', 'kimi', 'glm', 'deepseek'])
const AUTO_REFRESH_INTERVAL_MS = 30 * 60_000
const ENC_PREFIX = 'enc:'

export function createElectronSubscriptionManager(): SubscriptionManager {
  const canEncrypt = (): boolean => {
    try { return safeStorage.isEncryptionAvailable() } catch { return false }
  }
  return new SubscriptionManager({
    storageDir: app.getPath('userData'),
    homedir: app.getPath('home'),
    openExternal: (url) => shell.openExternal(url),
    fetchFn: systemFetch,
    encrypt: (plain) => {
      if (!plain || !canEncrypt()) return plain
      return `${ENC_PREFIX}${safeStorage.encryptString(plain).toString('base64')}`
    },
    decrypt: (cipher) => {
      if (!cipher.startsWith(ENC_PREFIX)) return cipher
      if (!canEncrypt()) return ''
      try {
        return safeStorage.decryptString(Buffer.from(cipher.slice(ENC_PREFIX.length), 'base64'))
      } catch {
        return ''
      }
    }
  })
}

/** 订阅配额小窗的 IPC 面（quota-widget:*）：ctx.quotaWidget 缺省（测试/旧装配）时不注册 */
export function registerQuotaWidgetIpc(ctx: IpcContext) {
  const quotaWidget = ctx.quotaWidget
  if (!quotaWidget) return
  ipcMain.handle('quota-widget:state', () => quotaWidget.getState())
  ipcMain.handle('quota-widget:open', () => quotaWidget.open())
  ipcMain.handle('quota-widget:close', () => quotaWidget.close())
  ipcMain.handle('quota-widget:toggle', () => quotaWidget.toggle())
  ipcMain.handle('quota-widget:set-pinned', (_e, pinned: unknown) => {
    if (typeof pinned !== 'boolean') throw new Error('pinned 必须是布尔值')
    return quotaWidget.setPinned(pinned)
  })
  ipcMain.handle('quota-widget:open-usage', () => { quotaWidget.openUsageView() })
}

export function registerSubscriptionsIpc(ctx: IpcContext) {
  registerQuotaWidgetIpc(ctx)
  const manager = ctx.subscriptions ?? createElectronSubscriptionManager()

  let timer: NodeJS.Timeout | undefined
  const syncTimer = () => {
    if (manager.list().length && !timer) {
      timer = setInterval(() => { void manager.refreshQuota().catch(() => {}) }, AUTO_REFRESH_INTERVAL_MS)
      timer.unref()
    } else if (!manager.list().length && timer) { clearInterval(timer); timer = undefined }
  }
  manager.setObserver((alerts) => {
    syncTimer()
    for (const window of BrowserWindow.getAllWindows()) {
      if (window.isDestroyed()) continue
      window.webContents.send('subscriptions:updated', { accounts: manager.list(), threshold: manager.getQuotaThreshold(), alertTiers: manager.getAlertTiers?.() ?? cloneDefaultQuotaAlertTiers(), alerts })
    }
  })
  syncTimer()
  ipcMain.handle('subscriptions:threshold-get', () => manager.getQuotaThreshold())
  ipcMain.handle('subscriptions:threshold-set', (_e, value: unknown) => manager.setQuotaThreshold(value as number))
  ipcMain.handle('subscriptions:alert-tiers-get', () => manager.getAlertTiers?.() ?? cloneDefaultQuotaAlertTiers())
  ipcMain.handle('subscriptions:alert-tiers-set', (_e, value: unknown) => {
    if (!isValidQuotaAlertTiers(value)) throw new Error('预警档位必须为 1–99 的严格递减整数（第一档 > 第二档 > 第三档）')
    return manager.setAlertTiers?.(value as QuotaAlertTiers) ?? cloneDefaultQuotaAlertTiers()
  })
  ipcMain.handle('subscriptions:list', () => manager.list())
  ipcMain.handle('subscriptions:scan-local', () => { const result = manager.scanLocal(); syncTimer(); return result })
  ipcMain.handle('subscriptions:refresh-quota', (_e, accountId?: unknown) => {
    const id = accountId === undefined ? undefined : parseId(accountId, 'accountId')
    return manager.refreshQuota(id)
  })
  ipcMain.handle('subscriptions:oauth-start', (_e, provider: unknown) => {
    if (provider !== 'claude' && provider !== 'codex' && provider !== 'antigravity') throw new Error(`不支持 OAuth 的提供商: ${String(provider)}`)
    return manager.startOAuth(provider)
  })
  ipcMain.handle('subscriptions:oauth-status', (_e, sessionId: unknown) => {
    return manager.oauthStatus(parseId(sessionId, 'sessionId'))
  })
  ipcMain.handle('subscriptions:oauth-callback', (_e, sessionId: unknown, callbackOrCode: unknown) => {
    if (typeof callbackOrCode !== 'string' || !callbackOrCode.trim()) throw new Error('授权码或回调链接不能为空')
    if (callbackOrCode.length > 4096) throw new Error('授权码或回调链接过长')
    return manager.submitOAuthCallback(parseId(sessionId, 'sessionId'), callbackOrCode)
  })
  ipcMain.handle('subscriptions:oauth-cancel', (_e, sessionId: unknown) => {
    return manager.cancelOAuth(parseId(sessionId, 'sessionId'))
  })
  ipcMain.handle('subscriptions:import-file', async () => {
    const picked = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'Auth JSON', extensions: ['json'] }]
    })
    const file = picked.filePaths?.[0]
    if (!file) return { ok: false, error: '已取消导入' }
    try {
      const content = fs.readFileSync(file, 'utf8')
      return manager.importFromText(content, file)
    } catch (err) {
      return { ok: false, error: `读取失败：${err instanceof Error ? err.message : String(err)}` }
    }
  })
  ipcMain.handle('subscriptions:add-manual', (_e, input: unknown) => {
    const body = record(input, '订阅凭证参数')
    assertKeys(body, ['provider', 'label', 'token', 'accountId', 'region'], '订阅凭证参数')
    const provider = body.provider
    if (typeof provider !== 'string' || !PROVIDERS.has(provider as SubscriptionProvider)) {
      throw new Error(`不支持的 provider: ${String(provider)}`)
    }
    if (typeof body.token !== 'string' || !body.token.trim()) throw new Error('Token 不能为空')
    if (body.token.length > 16_384) throw new Error('Token 过长')
    const label = typeof body.label === 'string' ? body.label.trim().slice(0, 80) : ''
    const accountId = typeof body.accountId === 'string' ? body.accountId.trim().slice(0, 120) : undefined
    return manager.addManualToken({
      provider: provider as SubscriptionProvider,
      label,
      token: body.token,
      accountId,
      region: body.region === 'intl' ? 'intl' : 'cn'
    })
  })
  ipcMain.handle('subscriptions:remove', (_e, accountId: unknown) => {
    const result = manager.remove(parseId(accountId, 'accountId'))
    syncTimer()
    for (const window of BrowserWindow.getAllWindows()) {
      if (window.isDestroyed()) continue
      window.webContents.send('subscriptions:updated', { accounts: manager.list(), threshold: manager.getQuotaThreshold(), alertTiers: manager.getAlertTiers?.() ?? cloneDefaultQuotaAlertTiers(), alerts: [] })
    }
    return result
  })
  ipcMain.handle('subscriptions:probe-preset', (_e, presetId: unknown) => {
    const id = parseId(presetId, 'presetId')
    const preset = ctx.presets.find((item) => item.id === id)
    if (!preset) throw new Error('API 预设不存在')
    return manager.probePreset(preset)
  })
}
