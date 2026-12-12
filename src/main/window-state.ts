// 主窗口几何记忆：userData/window-state.json
//
// 目的：每次重启（含热更 relaunch / 托盘退出后重开）窗口都回到 1180×760 默认尺寸，
// 用户拉大的窗口与挪到的位置全丢。这里把「普通态 bounds + 最大化开关」落盘，下次启动回放。
//
// 约定：
// - 纯几何 + 文件读写，**不 import electron**（smoke 可在纯 node 下 esbuild 直连）；
//   `screen.getAllDisplays()` 的工作区由调用方（index.ts）采集后传进来。
// - 位置失效（拔掉副屏、分辨率变更）时保留记忆的尺寸、回到主屏居中，而不是整窗记忆作废。
// - 落盘走 persistence.atomicWriteJson（唯一 tmp + fsync + rename），写失败不影响窗口本身。
import fs from 'node:fs'
import path from 'node:path'
import { atomicWriteJson, isJsonObject } from './persistence'

/** 窗口最小尺寸（与 BrowserWindow minWidth/minHeight 同源，避免两处漂移） */
export const WINDOW_MIN_WIDTH = 980
export const WINDOW_MIN_HEIGHT = 560
/** 首次启动默认尺寸（旧版 createWindow 硬编码值） */
export const WINDOW_DEFAULT_WIDTH = 1180
export const WINDOW_DEFAULT_HEIGHT = 760
/** 尺寸上限兜底：手改 JSON 或异常 DPI 值不许把窗口撑到离谱大小 */
const WINDOW_MAX_WIDTH = 8000
const WINDOW_MAX_HEIGHT = 8000
/** 判定「还看得见」的最小重叠像素：两个方向都要有这么多落在某块屏幕工作区内 */
const MIN_VISIBLE_EDGE = 120

export interface WindowRect {
  x: number
  y: number
  width: number
  height: number
}

/** Electron `Display.workArea` 的窄化形态（只用到这四项，便于 smoke 用纯对象注入） */
export interface WindowWorkArea {
  x: number
  y: number
  width: number
  height: number
}

export interface WindowState {
  /** 普通态（非最大化）几何；永远给出一个可用值，调用方直接套进 BrowserWindow */
  bounds: WindowRect
  maximized: boolean
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, Math.round(value)))

function validArea(area: unknown): area is WindowWorkArea {
  return isJsonObject(area)
    && finite(area.x) && finite(area.y)
    && finite(area.width) && area.width > 0
    && finite(area.height) && area.height > 0
}

/** 主屏在前的工作区表；空表（screen 未就绪等）时退回默认尺寸居中于 (0,0) 桌面。 */
function normalizeAreas(workAreas: unknown): WindowWorkArea[] {
  const areas = Array.isArray(workAreas) ? workAreas.filter(validArea) : []
  return areas.length ? areas : [{ x: 0, y: 0, width: 1920, height: 1080 }]
}

/** 该矩形是否与任一块工作区有足够重叠（拔副屏/改分辨率后旧的左上角落点会整体失效） */
function visibleOn(rect: WindowRect, areas: WindowWorkArea[]): boolean {
  for (const area of areas) {
    const overlapX = Math.min(rect.x + rect.width, area.x + area.width) - Math.max(rect.x, area.x)
    const overlapY = Math.min(rect.y + rect.height, area.y + area.height) - Math.max(rect.y, area.y)
    if (overlapX >= MIN_VISIBLE_EDGE && overlapY >= MIN_VISIBLE_EDGE) return true
  }
  return false
}

function defaultState(areas: WindowWorkArea[]): WindowState {
  const width = clamp(WINDOW_DEFAULT_WIDTH, WINDOW_MIN_WIDTH, WINDOW_MAX_WIDTH)
  const height = clamp(WINDOW_DEFAULT_HEIGHT, WINDOW_MIN_HEIGHT, WINDOW_MAX_HEIGHT)
  return { bounds: centered(width, height, areas[0]), maximized: false }
}

function centered(width: number, height: number, area: WindowWorkArea): WindowRect {
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    width,
    height
  }
}

/**
 * 把落盘内容（可能被手改/旧版本/坏数据）归一成可用状态。
 * - 尺寸：非法回默认；夹在 [min, min(最大工作区, 上限)] 之间。
 * - 位置：非法或已不在任何屏幕内 → 主屏居中（尺寸保留）。
 * - maximized：只认严格的 `true`。
 */
export function normalizeWindowState(raw: unknown, workAreas: WindowWorkArea[]): WindowState {
  const areas = normalizeAreas(workAreas)
  const fallback = defaultState(areas)
  if (!isJsonObject(raw)) return fallback
  const maximized = raw.maximized === true
  const rawBounds = isJsonObject(raw.bounds) ? raw.bounds : null
  if (!rawBounds) return { ...fallback, maximized }
  const maxWidth = Math.max(WINDOW_MIN_WIDTH, Math.min(WINDOW_MAX_WIDTH, Math.max(...areas.map((area) => area.width))))
  const maxHeight = Math.max(WINDOW_MIN_HEIGHT, Math.min(WINDOW_MAX_HEIGHT, Math.max(...areas.map((area) => area.height))))
  const width = finite(rawBounds.width) ? clamp(rawBounds.width, WINDOW_MIN_WIDTH, maxWidth) : fallback.bounds.width
  const height = finite(rawBounds.height) ? clamp(rawBounds.height, WINDOW_MIN_HEIGHT, maxHeight) : fallback.bounds.height
  if (!finite(rawBounds.x) || !finite(rawBounds.y)) return { bounds: centered(width, height, areas[0]), maximized }
  const saved: WindowRect = { x: Math.round(rawBounds.x), y: Math.round(rawBounds.y), width, height }
  if (!visibleOn(saved, areas)) return { bounds: centered(width, height, areas[0]), maximized }
  return { bounds: saved, maximized }
}

export function windowStateFile(userDataDir: string): string {
  return path.join(userDataDir, 'window-state.json')
}

/** 读窗口记忆；文件缺失/损坏/无权限一律回默认（窗口几何不是强一致数据）。 */
export function loadWindowState(userDataDir: string, workAreas: WindowWorkArea[]): WindowState {
  let raw: unknown
  try {
    // 容忍 BOM：人工/脚本编辑（Windows PowerShell 的 utf8 默认带 BOM）后 JSON.parse 不再整份作废
    raw = JSON.parse(fs.readFileSync(windowStateFile(userDataDir), 'utf8').replace(/^\uFEFF/, '')) as unknown
  } catch {
    return normalizeWindowState(null, workAreas)
  }
  return normalizeWindowState(raw, workAreas)
}

/** 写窗口记忆；失败静默（下次启动回默认，不影响窗口本身）。 */
export function saveWindowState(userDataDir: string, state: WindowState): boolean {
  try {
    atomicWriteJson(windowStateFile(userDataDir), {
      bounds: {
        x: Math.round(state.bounds.x),
        y: Math.round(state.bounds.y),
        width: Math.round(state.bounds.width),
        height: Math.round(state.bounds.height)
      },
      maximized: state.maximized === true
    }, { compact: true })
    return true
  } catch {
    return false
  }
}
