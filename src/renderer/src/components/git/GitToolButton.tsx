import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { ChevronDown, type LucideIcon } from 'lucide-react'
import { GitTooltip } from './GitTooltip'

interface Props extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'title'> {
  icon: LucideIcon
  label: string
  tip: string
  desc?: string
  /** 图标颜色，只用于区分操作类别 */
  tone?: 'in' | 'out' | 'branch' | 'stash' | 'task'
  count?: ReactNode
  menu?: boolean
  /** 窄窗时只显示图标，名称留给读屏和悬停提示 */
  collapsible?: boolean
}

/** 顶栏按钮：图标在上，名称在下。 */
export function GitToolButton({ icon: Icon, label, tip, desc, tone, count, menu, collapsible, className, children, ...rest }: Props) {
  return <GitTooltip title={tip} desc={desc}>
    <button type="button" {...rest} aria-haspopup={menu ? 'menu' : undefined}
      className={`gw-tool${tone ? ` is-${tone}` : ''}${collapsible ? ' is-collapsible' : ''}${className ? ` ${className}` : ''}`}>
      <span className="gw-tool-icon"><Icon size={19} strokeWidth={1.75} aria-hidden="true" />{children}</span>
      <span className="gw-tool-label">{label}{menu && <ChevronDown size={11} aria-hidden="true" />}</span>
      {count !== undefined && <span className="gw-tool-count">{count}</span>}
    </button>
  </GitTooltip>
}
