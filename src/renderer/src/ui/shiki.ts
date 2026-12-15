// 共享 Shiki 语法高亮单例与语言注册表：CodeViewer 与内置 Git Diff 视图共用，避免重复加载 WASM 引擎。
import type { HighlighterCore } from 'shiki'

export const shikiLanguages = {
  typescript: () => import('shiki/langs/typescript.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  jsonc: () => import('shiki/langs/jsonc.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  scss: () => import('shiki/langs/scss.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  shellscript: () => import('shiki/langs/shellscript.mjs'),
  powershell: () => import('shiki/langs/powershell.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs')
}

export type ShikiLanguage = keyof typeof shikiLanguages | 'plaintext'

const EXTENSIONS: Record<string, ShikiLanguage> = {
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx',
  json: 'json', jsonc: 'jsonc', css: 'css', scss: 'scss', html: 'html', htm: 'html',
  py: 'python', pyw: 'python', rs: 'rust', go: 'go', md: 'markdown', mdx: 'markdown',
  sh: 'shellscript', bash: 'shellscript', zsh: 'shellscript', ps1: 'powershell', psm1: 'powershell', yaml: 'yaml', yml: 'yaml',
  toml: 'toml', sql: 'sql', java: 'java', c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', cc: 'cpp'
}

export function fileShikiLanguage(file: string): ShikiLanguage {
  const name = file.split(/[\\/]/).pop()?.toLowerCase() ?? ''
  if (['.bashrc', '.zshrc', '.bash_profile'].includes(name)) return 'shellscript'
  return EXTENSIONS[name.split('.').pop() ?? ''] ?? 'plaintext'
}

let highlighterPromise: Promise<HighlighterCore> | undefined

export function getSharedHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = Promise.all([
      import('shiki/core'),
      import('shiki/engine/oniguruma'),
      import('shiki/themes/github-light.mjs'),
      import('shiki/themes/github-dark.mjs')
    ]).then(([{ createHighlighterCore }, { createOnigurumaEngine }, light, dark]) => createHighlighterCore({
      themes: [light.default, dark.default],
      langs: [],
      engine: createOnigurumaEngine(import('shiki/wasm'))
    })).catch((error) => {
      highlighterPromise = undefined
      throw error
    })
  }
  return highlighterPromise
}

export async function ensureShikiLanguage(highlighter: HighlighterCore, language: ShikiLanguage): Promise<void> {
  if (language !== 'plaintext' && !highlighter.getLoadedLanguages().includes(language)) {
    await highlighter.loadLanguage((await shikiLanguages[language]()).default)
  }
}
