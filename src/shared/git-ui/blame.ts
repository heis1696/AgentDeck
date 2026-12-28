// blame 解析：请求/行/数据接口类型与 git blame --porcelain 输出解析。

export interface GitBlameRequest {
  dir: string
  file: string
  /** 可选：指定提交 SHA / Ref；省略则追溯当前工作区（包含未提交行） */
  ref?: string
  /** 忽略空白差异 (-w) */
  ignoreWhitespace?: boolean
  /** 最大返回行数（默认 2000，上限 5000） */
  maxLines?: number
}
export interface GitBlameLine {
  commitSha: string
  shortHash: string
  author: string
  authorEmail?: string
  authorTime: number
  summary: string
  origLine: number
  line: number
  content: string
  filename?: string
  uncommitted?: boolean
}
export interface GitBlameData {
  file: string
  ref?: string
  ignoreWhitespace: boolean
  binary: boolean
  truncated: boolean
  totalLines: number
  lines: GitBlameLine[]
  note?: string
}
/* ============================================================
   Git Blame (--porcelain) 纯解析函数（主进程、渲染层、smoke 共用）
   ============================================================ */

const ZERO_COMMIT_SHA = /^0{40}(?:0{24})?$/
/**
 * 解析 `git blame --porcelain` 输出为结构化逐行追溯记录。
 * 同一提交 SHA 多次出现时自动复用首次解析的作者/时间/摘要缓存。
 */
export function parseGitBlamePorcelain(raw: string): GitBlameLine[] {
  if (!raw) return []
  const rawLines = raw.split('\n')
  if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop()

  type CachedCommit = {
    author: string
    authorEmail?: string
    authorTime: number
    summary: string
    filename?: string
  }
  const cache = new Map<string, CachedCommit>()
  const result: GitBlameLine[] = []
  let i = 0

  while (i < rawLines.length) {
    const header = rawLines[i].replace(/\r$/, '')
    const match = /^([0-9a-f]{40}|[0-9a-f]{64}) (\d+) (\d+)(?: \d+)?$/i.exec(header)
    if (!match) {
      i++
      continue
    }
    const commitSha = match[1].toLowerCase()
    const origLine = Number(match[2])
    const line = Number(match[3])
    const uncommitted = ZERO_COMMIT_SHA.test(commitSha)
    const meta: CachedCommit = cache.get(commitSha)
      ? { ...cache.get(commitSha)! }
      : { author: uncommitted ? '未提交改动' : '', authorTime: 0, summary: uncommitted ? '当前工作区尚未提交的修改' : '' }
    i++

    let content = ''
    let gotContent = false
    while (i < rawLines.length) {
      const current = rawLines[i]
      if (current.startsWith('\t')) {
        content = current.slice(1).replace(/\r$/, '')
        gotContent = true
        i++
        break
      }
      const cleaned = current.replace(/\r$/, '')
      if (cleaned.startsWith('author ')) meta.author = cleaned.slice('author '.length)
      else if (cleaned.startsWith('author-mail ')) meta.authorEmail = cleaned.slice('author-mail '.length).replace(/^<|>$/g, '')
      else if (cleaned.startsWith('author-time ')) meta.authorTime = Number(cleaned.slice('author-time '.length)) || 0
      else if (cleaned.startsWith('summary ')) meta.summary = cleaned.slice('summary '.length)
      else if (cleaned.startsWith('filename ')) meta.filename = cleaned.slice('filename '.length)
      i++
    }

    if (!gotContent) break
    if (uncommitted) {
      meta.author = '未提交改动'
      meta.summary = '当前工作区尚未提交的修改'
    }
    cache.set(commitSha, meta)
    result.push({
      commitSha,
      shortHash: uncommitted ? '未提交' : commitSha.slice(0, 7),
      author: meta.author || '未知作者',
      ...(meta.authorEmail && !uncommitted ? { authorEmail: meta.authorEmail } : {}),
      authorTime: meta.authorTime,
      summary: meta.summary,
      origLine,
      line,
      content,
      ...(meta.filename ? { filename: meta.filename } : {}),
      ...(uncommitted ? { uncommitted: true } : {})
    })
  }

  return result
}
