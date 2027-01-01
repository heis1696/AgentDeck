import manifest from '../avatar-assets/office-avatar.json'
import type { AvatarLook } from '../company'
import { localStorageForDirectory, parseStored, readStored, writeStored } from './storage'

const moduleKeys = Object.keys(manifest.modules) as Array<keyof typeof manifest.modules>
const modulesFor = (category: string) => moduleKeys.filter(key => manifest.modules[key].category === category)
const heads = modulesFor('head')
const hairstyles = modulesFor('hair')
const torsos = modulesFor('torso')
const forearms = modulesFor('forearm')
const skins = Object.keys(manifest.palettes.skin)
const hairColors = Object.keys(manifest.palettes.hair)
const clothColors = Object.keys(manifest.palettes.cloth)
const pantsColors = Object.keys(manifest.palettes.pants)
const accessoryGroups = Object.values(manifest.accessories)

function pickForId(id: string, part: string, options: readonly string[]): string {
  const input = JSON.stringify([id, part])
  let hash = 2166136261
  for (let i = 0; i < input.length; i++) hash = Math.imul(hash ^ input.charCodeAt(i), 16777619)
  return options[((hash ^ (hash >>> 16)) >>> 0) % options.length]
}

export function defaultLook(id: string): AvatarLook {
  const hair = pickForId(id, 'hair', hairstyles)
  const { glasses, ear, headwear, chest } = manifest.accessories
  const headphones = hair === 'hair_quiff' ? headwear : []
  return {
    head: pickForId(id, 'head', heads),
    hair,
    torso: pickForId(id, 'torso', torsos),
    forearm: pickForId(id, 'forearm', forearms),
    accessories: [
      pickForId(id, 'glasses', ['', '', ...glasses]),
      pickForId(id, 'ears', ['', '', ...ear, ...headphones]),
      pickForId(id, 'chest', ['', '', ...chest.filter(key => key !== 'badge_leader')])
    ].filter(Boolean),
    palette: {
      skin: pickForId(id, 'skin', skins),
      hair: pickForId(id, 'hair-color', hairColors),
      cloth: pickForId(id, 'cloth-color', clothColors),
      pants: pickForId(id, 'pants-color', pantsColors)
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isOption(value: unknown, options: readonly string[]): value is string {
  return typeof value === 'string' && options.includes(value)
}

function validateLook(value: unknown): AvatarLook | undefined {
  if (!isRecord(value)) return undefined
  const { head, hair, torso, forearm, accessories, palette } = value
  if (!isOption(head, heads) || !isOption(hair, hairstyles) || !isOption(torso, torsos) ||
      !isOption(forearm, forearms) || !isRecord(palette) || !Array.isArray(accessories)) return undefined

  const { skin, hair: hairColor, cloth, pants } = palette
  if (!isOption(skin, skins) || !isOption(hairColor, hairColors) || !isOption(cloth, clothColors) ||
      !isOption(pants, pantsColors) || accessories.length > accessoryGroups.length) return undefined

  const validatedAccessories: string[] = []
  const usedGroups = new Set<number>()
  for (const accessory of accessories) {
    if (typeof accessory !== 'string' || (accessory === 'headphones' && hair !== 'hair_quiff')) return undefined
    const group = accessoryGroups.findIndex(keys => keys.includes(accessory))
    if (group === -1 || usedGroups.has(group)) return undefined
    usedGroups.add(group)
    validatedAccessories.push(accessory)
  }

  return { head, hair, torso, forearm, accessories: validatedAccessories, palette: { skin, hair: hairColor, cloth, pants } }
}

const lookKey = (id: string) => `agentdeck.office.look.v1:${JSON.stringify(id)}`

export function readLook(id: string): AvatarLook {
  const saved = id ? readStored(localStorageForDirectory(), lookKey(id)) : null
  return validateLook(parseStored(saved)) ?? defaultLook(id)
}

export function saveLook(id: string, look: AvatarLook): boolean {
  if (!id) return false
  const valid = validateLook(look)
  return valid !== undefined && writeStored(localStorageForDirectory(), lookKey(id), JSON.stringify(valid))
}
