import { getDraftBridge } from './ui-draft-bridge'
import { DEFAULT_SETTINGS, type AppSettings } from '../../src/shared/types'

const mock = getDraftBridge()
const api = window.agentdeck
const now = Date.now()
let settings: AppSettings = { ...DEFAULT_SETTINGS, sharedDir: 'C:\\Workspace\\Shared' }
const settingsListeners = new Set<(settings: AppSettings) => void>()
api.settings.get = async () => settings
api.settings.set = async (patch) => {
  settings = { ...settings, ...patch }
  for (const listener of settingsListeners) listener(settings)
  return settings
}
api.settings.onUpdated = (listener) => { settingsListeners.add(listener); return () => { settingsListeners.delete(listener) } }
localStorage.setItem('agentdeck:workspace-dir', 'C:\\Projects\\AgentDeck')
mock.store.agents = [
  { id: 'lead', name: '工程领队', backend: 'zcode', color: '#339b8d', role: '工程师', note: '方案拆解、跨模块实现与交付验收', subordinates: ['build', 'review'] },
  { id: 'build', name: '实现工程师', backend: 'codex', color: '#537fc7', role: '开发', note: '组件实现、回归测试与性能优化' },
  { id: 'review', name: '审查工程师', backend: 'claude', color: '#bd8040', role: '审查', note: '代码审查、边界条件与交互验收' },
  { id: 'research', name: '研究助理', backend: 'dsh', color: '#956fb1', role: '分析', note: '依赖梳理、资料分析与方案比较' }
]
const titles = ['统一页面标题与内容布局', '补齐表单验证和键盘导航', '整理工作区依赖关系', '检查运行时连接状态', '完善用量统计与错误归因', '审核发布前的回归测试']
titles.forEach((title, i) => {
  const status = (['running', 'queued', 'done', 'failed', 'done', 'queued'] as const)[i]
  const task = mock.seedTask({ id: `visual-${i}`, title, prompt: '检查页面布局与交互，保留现有任务流程。', workdir: 'C:\\Projects\\AgentDeck', status })
  Object.assign(task, { createdAt: now - (i + 1) * 600_000, startedAt: now - (i + 1) * 180_000, endedAt: status === 'done' || status === 'failed' ? now - i * 60_000 : undefined, sessionId: 'preview-session', agentId: mock.store.agents[i % 4].id, gitStat: 'src/renderer/src/ui/PageHeader.tsx | 24 ++++++++++++', gitDiff: '@@ -100,2 +100,2 @@\n-old heading\n+shared heading\n context', result: '已完成页面检查。\n\n- 统一标题层级\n- 保留操作入口\n- 验证窄窗口布局' })
  const issue = mock.store.issues.find((item) => item.taskId === task.id)!
  Object.assign(issue, { status: ['in_progress', 'todo', 'done', 'blocked', 'in_review', 'todo'][i], identifier: `AD-${101 + i}`, createdAt: task.createdAt })
})
api.tasks.events = async (id) => [
  { seq: 1, ts: now - 120_000, kind: 'user', text: mock.store.tasks.find((task) => task.id === id)?.prompt ?? '检查工作区' },
  { seq: 2, ts: now - 110_000, kind: 'tool', text: '读取页面组件', data: { phase: 'started', args: 'src/renderer/src/components' } },
  { seq: 3, ts: now - 100_000, kind: 'tool', text: '读取页面组件', data: { phase: 'result', ok: true, durationMs: 120 } },
  { seq: 4, ts: now - 90_000, kind: 'final', text: '### 页面检查\n\n已核对共享页头、工作区入口和状态反馈。\n\n| 页面 | 标题 | 状态 |\n| --- | --- | --- |\n| Issue | 共享页头 | 通过 |\n| 看板 | 共享页头 | 通过 |\n\n下一步检查窄窗口下的长标题和操作菜单。' }
]
const aggregate = { runs: 32, completed: 29, failed: 2, cancelled: 1, inputTokens: 186000, outputTokens: 64000, totalTokens: 250000, costUsd: 3.82, durationMs: 1524000, tasksWithTokens: 32, tasksWithCost: 30 }
api.analytics.summary = async () => ({
  until: now, generatedAt: now, totals: aggregate,
  byDay: Array.from({ length: 7 }, (_, i) => ({ ...aggregate, date: new Date(now - (6 - i) * 86400000).toLocaleDateString('en-CA'), runs: 3 + i, inputTokens: 9000 + i * 4200, outputTokens: 2400 + i * 1300, totalTokens: 11400 + i * 5500, failed: i === 3 ? 1 : 0 })),
  byBackend: ['zcode', 'codex', 'claude'].map((backend, i) => ({ ...aggregate, key: backend, label: backend, runs: 12 - i * 3, inputTokens: 70000 - i * 14000, outputTokens: 22000 - i * 5000, totalTokens: 92000 - i * 19000 })),
  byAgent: mock.store.agents.map((agent, i) => ({ ...aggregate, key: agent.id, label: agent.name, runs: 10 - i * 2 })),
  errors: [
    { code: 'rate_limit', title: '上游触发速率限制 (429)', count: 1, retryable: true, lastSeenAt: now - 3_600_000 },
    { code: 'timeout', title: '子任务响应超时', count: 1, retryable: false, lastSeenAt: now - 7_200_000 }
  ]
})
const mockSubAccounts = [
  {
    id: 'sub_claude_demo',
    provider: 'claude' as const,
    source: 'oauth' as const,
    label: 'Claude (alex@example.com)',
    email: 'alex@example.com',
    plan: 'Max 5x',
    status: 'ok' as const,
    lastCheckedAt: now - 60_000,
    canRefreshToken: true,
    quota: {
      checkedAt: now - 60_000,
      plan: 'Max 5x',
      windows: [
        { id: 'five-hour', label: '5 小时限额', usedPercent: 34, remainingPercent: 66, resetAt: now + 9_000_000, resetLabel: '2h 30m 后重置' },
        { id: 'seven-day', label: '周限额', usedPercent: 62, remainingPercent: 38, resetAt: now + 345_600_000, resetLabel: '4d 0h 后重置' }
      ],
      credits: { label: '额外用量', remaining: '$18.40', detail: '已花费 $1.60 / $20.00' }
    }
  },
  {
    id: 'sub_codex_demo',
    provider: 'codex' as const,
    source: 'local-cli' as const,
    sourcePath: 'C:\\Users\\demo\\.codex\\auth.json',
    label: 'Codex (alex@example.com)',
    email: 'alex@example.com',
    plan: 'Plus',
    status: 'ok' as const,
    lastCheckedAt: now - 90_000,
    canRefreshToken: true,
    quota: {
      checkedAt: now - 90_000,
      plan: 'Plus',
      windows: [
        { id: 'codex-5h', label: '5 小时限额', usedPercent: 18, remainingPercent: 82, resetAt: now + 14_400_000, resetLabel: '4h 后重置' },
        { id: 'codex-weekly', label: '周限额', usedPercent: 78, remainingPercent: 22, resetAt: now + 216_000_000, resetLabel: '2d 12h 后重置' }
      ],
      credits: { label: 'Credit 余额', remaining: '$12.50' }
    }
  },
  {
    id: 'sub_agy_demo',
    provider: 'antigravity' as const,
    source: 'oauth' as const,
    label: 'Antigravity (demo@antigravity.dev)',
    email: 'demo@antigravity.dev',
    plan: 'Gemini 3 Pro',
    status: 'ok' as const,
    lastCheckedAt: now - 45_000,
    canRefreshToken: true,
    quota: {
      checkedAt: now - 45_000,
      plan: 'Gemini 3 Pro',
      windows: [
        { id: 'agy-daily', label: '每日限额', usedPercent: 47, remainingPercent: 53, resetAt: now + 5_400_000, resetLabel: '1h 30m 后重置' }
      ],
      credits: { label: '模型额度', remaining: '充足', detail: 'Gemini 3 Pro / Flash 每日刷新' }
    }
  },
  {
    id: 'sub_glm_demo',
    provider: 'glm' as const,
    source: 'manual' as const,
    label: 'GLM · 智谱 BigModel (工作账号)',
    email: 'ops@team.example.com',
    plan: 'GLM Coding Plan',
    status: 'ok' as const,
    lastCheckedAt: now - 20_000,
    canRefreshToken: false,
    quota: {
      checkedAt: now - 20_000,
      plan: 'GLM Coding Plan',
      windows: [
        { id: 'glm-5h', label: '5 小时限额', usedPercent: 76, remainingPercent: 24, used: 76, limit: 100, resetAt: now + 3_600_000, resetLabel: '1 小时后重置' },
        { id: 'glm-weekly', label: '周限额', usedPercent: 39, remainingPercent: 61, resetAt: now + 302_400_000, resetLabel: '3d 12h 后重置' }
      ]
    }
  }
]
mock.store.presets = [
  { id: 'pst_openrouter', name: 'OpenRouter 主力池', baseURL: 'https://openrouter.ai/api/v1', apiKey: 'sk-or-v1-preview-key-8899', protocol: 'openai', createdAt: now - 86_400_000 }
]
api.subscriptions = {
  list: async () => mockSubAccounts,
  getThreshold: async () => 80,
  setThreshold: async (value) => value,
  onUpdated: () => () => {},
  scanLocal: async () => ({ accounts: mockSubAccounts, discoveredCount: mockSubAccounts.length }),
  refreshQuota: async () => mockSubAccounts,
  startOAuth: async (provider) => ({ ok: true, sessionId: `vis_${provider}`, provider, authUrl: 'https://example.invalid/oauth', mode: 'manual-code' }),
  oauthStatus: async () => ({ status: 'pending' }),
  submitOAuthCallback: async () => ({ ok: true, account: mockSubAccounts[0] }),
  cancelOAuth: async () => ({ ok: true }),
  importAuthFile: async () => ({ ok: true, account: mockSubAccounts[0] }),
  addManualToken: async () => ({ ok: true, account: mockSubAccounts[0] }),
  remove: async () => ({ ok: true }),
  probePreset: async (presetId) => ({ presetId, ok: true, latencyMs: 118, modelCount: 42, balance: '剩余 $24.80（已用 $5.20）', checkedAt: now })
}
// agy 账号切换：视觉回归不演示真实登录流；状态给「已登录 demo 账号」以渲染在线圆点与「使用中」徽标，
// 切换动作一律静态桩（cancelled），绝不触碰本机登录态
api.agyAccount = {
  status: async () => ({ installed: true, email: 'demo@antigravity.dev' }),
  onStatus: () => () => {},
  switchStart: async (targetEmail) => ({ sessionId: '', state: 'cancelled', targetEmail: targetEmail ?? null, authUrl: null, email: null, error: null }),
  switchSubmit: async () => ({ sessionId: '', state: 'cancelled', targetEmail: null, authUrl: null, email: null, error: null }),
  switchCancel: async () => ({ ok: false })
}
api.automations.list = async () => [{ id: 'daily', name: '每日提交摘要', prompt: '整理最近提交中的重要变更与待处理事项。', workdir: 'C:\\Projects\\AgentDeck', scheduleMinutes: 1440, enabled: false, output: 'issue', createdAt: now, updatedAt: now }]
api.skills.list = async () => ({ root: 'C:\\Workspace\\Shared', skills: [] })
// 订阅配额小窗：视觉预览静态桩——按钮开关只翻转本地状态并广播，不建真实窗口；
// openUsageView / onNavigate 均为空操作（截图不跳窗）
let quotaWidgetState = { open: false, pinned: true, shortcut: 'Alt+Shift+Q', shortcutRegistered: true }
const quotaWidgetListeners = new Set<(state: typeof quotaWidgetState) => void>()
const emitQuotaWidgetState = () => { for (const listener of quotaWidgetListeners) listener(quotaWidgetState) }
api.quotaWidget = {
  getState: async () => quotaWidgetState,
  open: async () => { quotaWidgetState = { ...quotaWidgetState, open: true }; emitQuotaWidgetState(); return quotaWidgetState },
  close: async () => { quotaWidgetState = { ...quotaWidgetState, open: false }; emitQuotaWidgetState(); return quotaWidgetState },
  toggle: async () => (quotaWidgetState.open ? api.quotaWidget!.close() : api.quotaWidget!.open()),
  setPinned: async (pinned) => { quotaWidgetState = { ...quotaWidgetState, pinned }; emitQuotaWidgetState(); return quotaWidgetState },
  openUsageView: async () => undefined,
  onState: (cb) => { quotaWidgetListeners.add(cb); return () => { quotaWidgetListeners.delete(cb) } }
}
api.onNavigate = () => () => {}
api.consults = {
  list: async () => [],
  get: async () => null,
  cancel: async () => ({ ok: true }),
  listPending: async () => [],
  resolveConfirm: async () => ({ ok: true }),
  pauseConfirm: async () => ({ ok: true }),
  onUpdated: () => () => {},
  onDeleted: () => () => {},
  onConfirmRequest: () => () => {},
  onConfirmClosed: () => () => {}
}
