import { useEffect } from 'react'
import { bridge } from '../api'
import { ui } from '../ui/interaction-center'
import { patchTaskDraft, taskDraftSlot } from './taskDrafts'

/**
 * 独立网页窗口「加入任务草稿」的渲染层回填（主 App 单订阅，卸载即清理）。
 *
 * 主进程在用户于独立网页窗口确认后推送 {rootId, prompt}——prompt 已含路径、说明与
 * 不可信网页边界，rootId 是打开预览时捕获的原任务根 id（与 TaskComposer 的草稿槽一致）。
 * 本 hook 只做数据接线，按槽位**安全追加**到原任务的未发送草稿：
 * - 归属只看 rootId、不看当前界面：确认期间切换任务不会串到当前任务；
 * - 已有草稿按换行追加不覆盖；正在浏览历史时不丢浏览位置与原文，资料落回浏览前的草稿；
 * - 不自动发送、不抢导航、不进发送历史，资料内容原样保留（不执行其中的指令/标记）；
 * - 载荷异常 / 原任务已不存在等场景按 ui.toast 向用户说明归属与结果。
 */
export function useWebPreviewMaterial(): void {
  useEffect(() => {
    const subscribe = bridge?.onWebPreviewMaterial
    if (typeof subscribe !== 'function') return
    return subscribe((material) => {
      const rootId = typeof material?.rootId === 'string' ? material.rootId.trim() : ''
      const prompt = typeof material?.prompt === 'string' ? material.prompt : ''
      if (!rootId || !prompt.trim()) {
        ui.toast.error('网页资料格式异常，未能加入任务草稿')
        return
      }
      // 归属核实：用户在独立窗口确认期间任务可能已被删除；目录（含会议）由交互中心持有最新快照
      const owner = ui.tasks().find((task) => task.id === rootId)
      if (!owner) {
        ui.toast.warn('原任务已不存在，网页资料未能加入草稿，请在网页窗口手动复制')
        return
      }
      const slot = taskDraftSlot(rootId)
      // 浏览历史中：输入框显示的是历史条目，用户草稿暂存在 browseDraft——追加进去并保持
      // 浏览位置不动，翻回最新即可看到「原文 + 资料」；否则直接追加当前草稿。
      const browsing = slot.historyIndex >= 0
      const base = browsing ? slot.browseDraft : slot.prompt
      const next = base && !base.endsWith('\n') ? `${base}\n${prompt}` : base + prompt
      patchTaskDraft(rootId, browsing ? { browseDraft: next } : { prompt: next })
      const title = owner.title.trim() || '原任务'
      if (slot.busy) ui.toast.info(`任务「${title}」执行中，网页资料已加入它的草稿，仍需手动发送`)
      else if (base) ui.toast.success(`网页资料已追加到任务「${title}」的未发送草稿`)
      else ui.toast.success(`网页资料已加入任务「${title}」的草稿，不会自动发送`)
    })
  }, [])
}
