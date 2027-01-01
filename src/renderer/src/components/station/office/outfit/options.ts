// Named imports keep the pose and socket tables of the manifest out of this bundle.
import { looks, palettes } from '../avatar-assets/office-avatar.json'
import type { AvatarLook } from '../company'

export type Option = readonly [id: string, label: string]

export const HEADS: Option[] = [['head_round', '圆脸'], ['head_soft', '柔和脸']]
export const HAIRS: Option[] = [
  ['hair_sidepart', '侧分'], ['hair_bob', '短发'], ['hair_bun', '丸子头'], ['hair_quiff', '飞机头'], ['hair_ponytail', '马尾']
]
export const TORSOS: Option[] = [['torso_cardigan', '开衫'], ['torso_workjacket', '工装'], ['torso_hoodie', '连帽衫']]
export const FOREARMS: Option[] = [['forearm_ribcuff', '罗纹袖口'], ['forearm_buttoncuff', '纽扣袖口'], ['forearm_rolled', '卷袖']]
export const GLASSES: Option[] = [['', '不戴'], ['glasses_square', '方框'], ['glasses_round', '圆框']]
export const EXTRAS: Option[] = [['headphones', '耳机'], ['earrings', '耳钉'], ['lanyard', '工牌']]

const named = (labels: Record<string, string>, keys: object): Option[] =>
  Object.keys(keys).map(key => [key, labels[key] ?? key])

export const COLORS: { part: keyof AvatarLook['palette']; label: string; options: Option[]; color(key: string): string }[] = [
  {
    part: 'skin', label: '肤色',
    options: named({ porcelain: '瓷白', peach: '蜜桃', honey: '蜂蜜', caramel: '焦糖', cocoa: '可可' }, palettes.skin),
    color: key => (palettes.skin as Record<string, string>)[key]
  },
  {
    part: 'hair', label: '发色',
    options: named({ ink: '墨灰', auburn: '赭红', chestnut: '栗棕', honey: '蜜金', mist: '雾银', pine: '松青' }, palettes.hair),
    color: key => (palettes.hair as Record<string, string>)[key]
  },
  {
    part: 'cloth', label: '衣色',
    options: named({ teal: '青绿', apricot: '杏橙', iris: '鸢尾蓝', rose: '玫瑰', moss: '苔绿', cream: '奶油' }, palettes.cloth),
    color: key => (palettes.cloth as Record<string, { cloth: string }>)[key]?.cloth
  },
  {
    part: 'pants', label: '裤色',
    options: named({ navy: '藏青', umber: '棕褐', slate: '石板灰', plum: '李紫' }, palettes.pants),
    color: key => (palettes.pants as Record<string, string>)[key]
  }
]

/**
 * Copy of the look with accessory conflicts removed: headphones only fit hair_quiff,
 * one pair of glasses, and the leader badge occupies the chest slot instead of the lanyard.
 */
export function normalizeLook(look: AvatarLook): AvatarLook {
  const glasses = look.accessories.find(id => id.startsWith('glasses_'))
  const accessories = [...new Set(look.accessories)].filter(id =>
    !(id === 'headphones' && look.hair !== 'hair_quiff') &&
    !(id.startsWith('glasses_') && id !== glasses) &&
    !(id === 'lanyard' && look.accessories.includes('badge_leader')))
  return { ...look, accessories, palette: { ...look.palette } }
}

const PRESET_NAMES: Record<string, string> = {
  studio_01: '清爽开衫', studio_02: '利落工装', studio_03: '丸子连帽',
  mix_04: '耳机连帽', mix_05: '马尾开衫', mix_06: '挂牌工装'
}
type Sample = Omit<AvatarLook, 'head'> & { head?: string }
export const PRESETS = Object.entries(looks as Record<string, Sample>).map(([id, sample]) => ({
  id, name: PRESET_NAMES[id] ?? id, look: { ...sample, head: sample.head ?? 'head_round' }
}))

/** A sample never grants or strips the leader badge. */
export function applyPreset(current: AvatarLook, sample: AvatarLook): AvatarLook {
  const badge = current.accessories.filter(id => id === 'badge_leader')
  return normalizeLook({ ...sample, accessories: [...sample.accessories.filter(id => id !== 'badge_leader'), ...badge] })
}

export function sameLook(a: AvatarLook, b: AvatarLook): boolean {
  return a.head === b.head && a.hair === b.hair && a.torso === b.torso && a.forearm === b.forearm &&
    [...a.accessories].sort().join() === [...b.accessories].sort().join() &&
    COLORS.every(({ part }) => a.palette[part] === b.palette[part])
}
