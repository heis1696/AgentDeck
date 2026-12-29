import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Stay within the selected renderer version. Older hot bundles only have index.html. */
export function widgetTarget({ devUrl, htmlPath }: { devUrl?: string; htmlPath: string }) {
  if (devUrl) return { url: devUrl, htmlPath }
  const entry = join(dirname(htmlPath), 'widget.html')
  return { htmlPath: statSync(entry, { throwIfNoEntry: false })?.isFile() ? entry : htmlPath }
}
