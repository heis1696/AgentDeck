import { memo, useState, type ComponentProps } from 'react'
import { ArrowUp, AtSign, Check, Clock, Copy, FolderOpen, GitFork, Slash, Zap } from 'lucide-react'
import { ui } from '../../ui/interaction-center'
import { FILE_MENU_LISTBOX_ID } from '../WorkspaceFileMenu'
import { SKILL_MENU_LISTBOX_ID } from './SkillMenu'
import { ContextWindowTrigger } from './ContextWindowMonitor'

/**
 * 输入框两侧与「正在打字」无关的区域：按键只改 prompt 文本时这些子组件靠 memo 挡住重渲染，
 * 依赖文本的只有「是否为空」（hasText），空/非空翻转时才重算按钮态。
 * 回调一律要求调用方传稳定引用（TaskComposer 内用 latest-ref 包一层）。
 */

// 胶囊的 props 与输入文本完全无关：空/非空翻转带动 ComposerActions 重算时它也不必跟着渲染
const MemoContextWindowTrigger = memo(ContextWindowTrigger)

export const ComposerTools = memo(function ComposerTools({
  canUseFiles,
  fileMenuOpen,
  skillOpen,
  onToggleFiles,
  onToggleSkills
}: {
  canUseFiles: boolean
  fileMenuOpen: boolean
  skillOpen: boolean
  onToggleFiles: () => void
  onToggleSkills: () => void
}) {
  return (
    <div className="chat-composer-tools" role="group" aria-label="输入工具">
      <button
        type="button"
        className="btn ghost"
        onClick={onToggleFiles}
        disabled={!canUseFiles}
        title={canUseFiles ? '插入工作区文件引用' : '此任务未分配工作区，无法引用本地文件'}
        aria-haspopup="listbox"
        aria-expanded={fileMenuOpen}
        aria-controls={fileMenuOpen ? FILE_MENU_LISTBOX_ID : undefined}
      >
        <AtSign size={13} aria-hidden="true" /> 文件
      </button>
      <button
        type="button"
        className="btn ghost"
        onClick={onToggleSkills}
        title="选择技能或命令"
        aria-haspopup="listbox"
        aria-expanded={skillOpen}
        aria-controls={skillOpen ? SKILL_MENU_LISTBOX_ID : undefined}
      >
        <Slash size={13} aria-hidden="true" /> 技能
      </button>
    </div>
  )
})

export const ComposerActions = memo(function ComposerActions({
  running,
  queued,
  busy,
  hasText,
  gateOk,
  gateReason,
  contextTrigger,
  onFork,
  onSend,
  onQueue,
  onSendNow
}: {
  running: boolean
  queued: boolean
  busy: boolean
  hasText: boolean
  gateOk: boolean
  gateReason: string
  contextTrigger: ComponentProps<typeof ContextWindowTrigger>
  onFork: () => void
  onSend: (relay: boolean) => void
  onQueue: () => void
  onSendNow: () => void
}) {
  return (
    <div className="followup-actions" role="group" aria-label="上下文、分叉和发送">
      <MemoContextWindowTrigger {...contextTrigger} />
      <button
        type="button"
        className="btn ghost"
        onClick={onFork}
        title="从当前会话横向分叉出一个独立的新 Issue"
      >
        <GitFork size={13} aria-hidden="true" /> Fork
      </button>
      {running || queued ? (
        <>
          {running && (
            <button
              type="button"
              className="btn followup-immediate"
              disabled={busy || !hasText || !gateOk}
              onClick={onSendNow}
              title={
                busy
                  ? '操作进行中，请稍候'
                  : gateOk
                    ? '中断当前回合并立即发送输入框里的追问'
                    : gateReason
              }
            >
              <Zap size={13} aria-hidden="true" />
              <span>停止并发送</span>
            </button>
          )}
          <button
            type="button"
            className="btn primary followup-send"
            disabled={busy || !hasText}
            onClick={onQueue}
            title="加入待发送队列，当前回合完成后自动发出"
          >
            <Clock size={13} aria-hidden="true" />
            <span>完成后发送</span>
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            className="btn"
            disabled={busy || !hasText}
            onClick={() => { onSend(true) }}
            title="带上下文接力到新阶段任务"
          >
            接力下一阶段
          </button>
          <button
            type="button"
            className="btn primary followup-send"
            disabled={busy || !hasText}
            onClick={() => { onSend(false) }}
          >
            <ArrowUp size={13} aria-hidden="true" />
            <span>发送</span>
          </button>
        </>
      )}
    </div>
  )
})

/** 当前工作区只读条：显示实际发送目标（rootWorkdir），可选中、悬浮看全、一键复制带反馈 */
export const ComposerWorkdirBar = memo(function ComposerWorkdirBar({ rootWorkdir }: { rootWorkdir: string }) {
  const [copied, setCopied] = useState(false)
  const copy = () => {
    const target = rootWorkdir.trim()
    if (!target) return
    const clipboard = navigator.clipboard
    if (!clipboard) {
      ui.toast.error('复制失败，请手动选中路径复制')
      return
    }
    void clipboard.writeText(target).then(() => {
      setCopied(true)
      ui.toast.success('已复制工作区路径')
      window.setTimeout(() => setCopied(false), 1400)
    }).catch(() => {
      ui.toast.error('复制失败，请手动选中路径复制')
    })
  }
  return (
    <div className="composer-workdir-bar" role="group" aria-label="当前工作区（实际发送目标）">
      <FolderOpen size={12} aria-hidden="true" />
      <span
        className={`composer-workdir-path mono${rootWorkdir.trim() ? '' : ' is-empty'}`}
        title={rootWorkdir.trim() || '此任务未分配工作区，无法引用或复制路径'}
        tabIndex={rootWorkdir.trim() ? 0 : undefined}
        onKeyDown={(event) => {
          if (event.key === 'Enter') copy()
        }}
      >
        {rootWorkdir.trim() || '未分配工作区'}
      </span>
      <button
        type="button"
        className="composer-workdir-copy"
        disabled={!rootWorkdir.trim()}
        aria-label={copied ? '已复制工作区路径' : '复制工作区路径'}
        title={rootWorkdir.trim() ? '复制工作区路径' : '此任务未分配工作区'}
        onClick={copy}
      >
        {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
        {copied && <span role="status">已复制</span>}
      </button>
    </div>
  )
})
