import { useEffect, useId, useState, type CSSProperties, type ReactNode } from 'react'
import type { AvatarLook, OutfitProps } from '../company'
import {
  applyPreset, COLORS, EXTRAS, FOREARMS, GLASSES, HAIRS, HEADS, normalizeLook, PRESETS, sameLook, TORSOS, type Option
} from './options'
import './outfit.css'

function Group({ label, children, className = 'outfit-chips' }: { label: string; children: ReactNode; className?: string }) {
  return <fieldset className="outfit-group"><legend>{label}</legend><div className={className}>{children}</div></fieldset>
}

/**
 * The draft is seeded from `look` once: remount (key by resident) to edit someone else.
 * Preview is reported through onPreview; persisting and reverting belong to the host.
 */
export function OutfitEditor({ name, look, onPreview, onSave, onCancel }: OutfitProps) {
  const uid = useId()
  const [saved] = useState(() => normalizeLook(look))
  const [draft, setDraft] = useState(saved)
  const [notice, setNotice] = useState('')

  // Conflicting stored data is repaired, so the camera must show the repaired look too.
  useEffect(() => {
    if (!sameLook(saved, look)) onPreview(normalizeLook(saved))
  }, [])

  function change(next: AvatarLook, message = '') {
    const clean = normalizeLook(next)
    setNotice(message)
    if (sameLook(clean, draft)) return
    setDraft(clean)
    onPreview(normalizeLook(clean))
  }

  const has = (id: string) => draft.accessories.includes(id)
  const without = (test: (id: string) => boolean) => draft.accessories.filter(id => !test(id))
  const blocked = (id: string) =>
    id === 'headphones' && draft.hair !== 'hair_quiff' ? '耳机仅适配飞机头'
      : id === 'lanyard' && has('badge_leader') ? '胸前已佩戴领队徽章' : ''

  const radios = (field: string, options: Option[], value: string, pick: (id: string) => void) =>
    options.map(([id, label]) => (
      <label key={id} className="outfit-chip">
        <input type="radio" name={`${uid}${field}`} value={id} checked={value === id} onChange={() => pick(id)} />
        <span>{label}</span>
      </label>
    ))

  const part = (field: 'head' | 'torso' | 'forearm', label: string, options: Option[]) =>
    <Group label={label}>{radios(field, options, draft[field], id => change({ ...draft, [field]: id }))}</Group>

  const hints = EXTRAS.map(([id]) => blocked(id)).filter(Boolean)

  return (
    <section className="outfit" aria-labelledby={`${uid}title`}>
      <header className="outfit-bar outfit-head">
        <h3 id={`${uid}title`} title={name}>造型 · {name}</h3>
        <button type="button" disabled={sameLook(draft, saved)} onClick={() => change(saved)}>重置</button>
      </header>

      <Group label="快速搭配" className="outfit-presets">
        {PRESETS.map(preset => (
          <button key={preset.id} type="button" data-preset={preset.id}
            aria-pressed={sameLook(draft, applyPreset(draft, preset.look))}
            onClick={() => change(applyPreset(draft, preset.look))}>
            <span className="outfit-dots" aria-hidden="true">
              {COLORS.filter(group => group.part === 'hair' || group.part === 'cloth').map(group => (
                <i key={group.part} style={{ '--swatch': group.color(preset.look.palette[group.part]) } as CSSProperties} />
              ))}
            </span>
            {preset.name}
          </button>
        ))}
      </Group>

      {part('head', '头型', HEADS)}
      <Group label="发型">
        {radios('hair', HAIRS, draft.hair, hair => change({ ...draft, hair },
          hair !== 'hair_quiff' && has('headphones') ? '已摘下耳机：耳机仅适配飞机头' : ''))}
      </Group>
      {part('torso', '上衣', TORSOS)}
      {part('forearm', '袖口', FOREARMS)}

      <Group label="眼镜">
        {radios('glasses', GLASSES, draft.accessories.find(id => id.startsWith('glasses_')) ?? '', glasses =>
          change({ ...draft, accessories: [...without(id => id.startsWith('glasses_')), ...(glasses ? [glasses] : [])] }))}
      </Group>
      <Group label="配饰">
        {EXTRAS.map(([id, label]) => (
          <label key={id} className="outfit-chip" title={blocked(id) || undefined}>
            <input type="checkbox" value={id} checked={has(id)} disabled={!!blocked(id)}
              aria-describedby={blocked(id) ? `${uid}hint` : undefined}
              onChange={event => change({
                ...draft, accessories: event.target.checked ? [...draft.accessories, id] : without(other => other === id)
              })} />
            <span>{label}</span>
          </label>
        ))}
      </Group>
      {hints.length > 0 && <p className="outfit-hint" id={`${uid}hint`}>{hints.join('；')}</p>}
      <p className="outfit-hint outfit-notice" role="status">{notice}</p>

      {COLORS.map(group => (
        <Group key={group.part} className="outfit-swatches"
          label={`${group.label} · ${group.options.find(([id]) => id === draft.palette[group.part])?.[1] ?? '未知'}`}>
          {group.options.map(([id, label]) => (
            <label key={id} className="outfit-swatch" title={label}>
              <input type="radio" name={`${uid}${group.part}`} value={id} aria-label={`${group.label} ${label}`}
                checked={draft.palette[group.part] === id}
                onChange={() => change({ ...draft, palette: { ...draft.palette, [group.part]: id } })} />
              <span style={{ '--swatch': group.color(id) } as CSSProperties} />
            </label>
          ))}
        </Group>
      ))}

      <footer className="outfit-bar outfit-foot">
        <button type="button" onClick={onCancel}>取消</button>
        <button type="button" className="outfit-save" onClick={() => onSave(normalizeLook(draft))}>保存造型</button>
      </footer>
    </section>
  )
}
