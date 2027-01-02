import type { AppSettings } from '../../../shared/types'

/** 内置浏览器的 Agent 访问开关 */
export function BrowserAgentSettings({ settings, onSave }: {
  settings: AppSettings
  onSave: (patch: Partial<AppSettings>) => void
}) {
  return <>
    <label className="field row-field toggle-field">
      <input
        type="checkbox"
        checked={settings.browserAgentEnabled !== false}
        onChange={(e) => onSave({ browserAgentEnabled: e.target.checked })}
      />
      <span>允许 Agent 通过内置 MCP 调用内置浏览器（可写任务支持完整页面交互与受控 JS 执行；只读审码/咨询/脑内会议自动限为只读浏览）</span>
    </label>
    <label className="field row-field toggle-field">
      <input
        type="checkbox"
        checked={settings.browserAgentAllowUserTabs === true}
        disabled={settings.browserAgentEnabled === false}
        onChange={(e) => onSave({ browserAgentAllowUserTabs: e.target.checked })}
      />
      <span>允许 Agent 直接接管全部用户手动打开的内置浏览器标签（默认关闭：仅允许访问 Agent 自建标签及单标签手动授权接管的标签）</span>
    </label>
  </>
}
