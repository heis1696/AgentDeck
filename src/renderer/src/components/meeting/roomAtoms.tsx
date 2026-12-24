/** 团队会议 v3 的小部件：成员头像（用各自的 agent.color）、发言动效、按钮 */
import { forwardRef, type ButtonHTMLAttributes, type CSSProperties, type ReactNode } from 'react'

export interface RoomMember {
  id: string
  name: string
  color: string
  platform: string
}

export function RoomAvatar({ member, you, className = '', title }: { member?: RoomMember; you?: boolean; className?: string; title?: string }) {
  if (you) return <span className={`mr-av is-you ${className}`} aria-hidden="true" title={title}>你</span>
  return (
    <span className={`mr-av ${className}`} style={{ '--c': member?.color } as CSSProperties} aria-hidden="true" title={title ?? member?.name}>
      {member?.name.slice(0, 1)}
    </span>
  )
}

export function Wave() {
  return <span className="mr-wave" aria-hidden="true"><i /><i /><i /></span>
}

export const MrButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & {
  tone?: 'primary' | 'ghost'
  size?: 'sm' | 'lg'
  iconOnly?: boolean
  icon?: ReactNode
}>(function MrButton({ tone, size, iconOnly, icon, className = '', children, ...rest }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      className={['mr-btn', tone ? `is-${tone}` : '', size ? `is-${size}` : '', iconOnly ? 'is-icon' : '', className].filter(Boolean).join(' ')}
      {...rest}
    >
      {icon}
      {children}
    </button>
  )
})

const PLATFORM_LABELS: Record<string, string> = {
  agy: 'Antigravity', claude: 'Claude', codex: 'Codex', zcode: 'ZCode', opencode: 'OpenCode', pi: 'Pi', workbuddy: 'WorkBuddy', dsh: 'DSH'
}
export function platformLabel(backend: string | undefined): string {
  return backend ? PLATFORM_LABELS[backend.toLowerCase()] ?? backend : ''
}
