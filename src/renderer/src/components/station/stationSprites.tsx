/** Small workstation glyph for the non-WebGL team tree. */
export function DeskIcon({ active }: { active: boolean }) {
  return <svg className={active ? 'stx-console is-on' : 'stx-console'} viewBox="0 0 32 21" shapeRendering="crispEdges" aria-hidden="true">
    <path fill="currentColor" d="M3 1h26v15H18v2h5v2H9v-2h5v-2H3Z" />
    <path className="stx-glass" d="M5 3h22v11H5Z" />
    <path className="stx-screen-line" d="M8 5h8v1H8Zm0 3h14v1H8Zm0 3h10v1H8Z" />
  </svg>
}
