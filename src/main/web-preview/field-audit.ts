import type { WebContents } from 'electron'

const FIELD_TAGS = ['input', 'textarea', 'select']
const FIELD_ATTRIBUTES = ['contenteditable', 'data-private', 'data-sensitive']
export const PRIVATE_FIELDS = [...FIELD_TAGS, ...FIELD_ATTRIBUTES.map(name => `[${name}]`)]

// Page DOM APIs cannot see closed shadow roots. Chromium's search also walks
// those roots. Any extra fields require a new selection from a verifiable page.
export async function hasOpaqueFields(contents: WebContents, lightFields: number[]): Promise<boolean> {
  const inspector = contents.debugger
  if (inspector.isAttached()) return true
  const inspect = async (query: string, expected: number, attribute?: string) => {
    const { searchId, resultCount } = await inspector.sendCommand('DOM.performSearch', {
      query, includeUserAgentShadowDOM: false
    })
    try {
      if (resultCount === expected) return false
      if (!attribute || resultCount > 96 || resultCount < expected) return true
      // A name query can match a text node or an attribute value. Count
      // exact attribute names before rejecting a page with one of those matches.
      const { nodeIds } = await inspector.sendCommand('DOM.getSearchResults', { searchId, fromIndex: 0, toIndex: resultCount })
      let matches = 0
      for (const nodeId of nodeIds as number[]) {
        const { node } = await inspector.sendCommand('DOM.describeNode', { nodeId, depth: 0 })
        if ((node.attributes as string[] | undefined)?.some((name, index) => index % 2 === 0 && name === attribute)) matches++
        if (matches > expected) return true
      }
      return matches !== expected
    } finally {
      if (inspector.isAttached()) await inspector.sendCommand('DOM.discardSearchResults', { searchId })
    }
  }
  const audit = async () => {
    await inspector.sendCommand('DOM.enable')
    await inspector.sendCommand('DOM.getDocument', { depth: 0 })
    // Unlike a CSS selector query, DevTools tag and name searches also visit closed roots.
    const checks = await Promise.all([
      ...FIELD_TAGS.map((tag, index) => inspect(`<${tag}>`, lightFields[index])),
      ...FIELD_ATTRIBUTES.map((name, index) => inspect(name, lightFields[index + FIELD_TAGS.length], name))
    ])
    return checks.some(Boolean)
  }
  inspector.attach('1.3')
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([audit(), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(true), 2000) })])
  } finally {
    clearTimeout(timer)
    if (inspector.isAttached()) inspector.detach()
  }
}
