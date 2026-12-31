import type { ExternalProxy } from '../../../../shared/browser/external'

/** 代理三模式的界面文案：内置浏览器与「独立浏览器」二级页共用同一份 */
export const PROXY_LABEL: Record<ExternalProxy['mode'], string> = { system: '跟随系统代理', direct: '直连', custom: '指定代理' }
export const PROXY_MODES: ReadonlyArray<ExternalProxy['mode']> = ['system', 'direct', 'custom']
