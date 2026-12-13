// CommonMark 代码跨度（行内反引号）与围栏代码块（``` / ~~~）区间收集：
// 供 Markdown 协议标签扫描与 turnModel 派单去重共用，防止正文代码里的 `<continue>` / `<delegate>`
// 被误当真实协议标签卡片化或删改。零外部依赖，smoke-turn-model 可直接消费。

export interface CodeRange {
  start: number
  end: number
}

export function collectCodeRanges(text: string): CodeRange[] {
  const ranges: CodeRange[] = []
  const n = text.length
  let i = 0
  let lineStart = true

  while (i < n) {
    // 1. 行首围栏代码块（最多 3 空格缩进 + ≥3 个 ` 或 ~）
    if (lineStart) {
      let lead = i
      while (lead < n && lead - i < 3 && text[lead] === ' ') lead++
      const ch = text[lead]
      if (ch === '`' || ch === '~') {
        let count = 0
        while (lead + count < n && text[lead + count] === ch) count++
        if (count >= 3) {
          const nl = text.indexOf('\n', lead + count)
          const info = nl === -1 ? text.slice(lead + count) : text.slice(lead + count, nl)
          // CommonMark §4.5：反引号围栏的 info string 不能再包含反引号（否则是行内代码）
          if (ch === '~' || !info.includes('`')) {
            const fenceStart = i
            let pos = nl === -1 ? n : nl + 1
            let fenceEnd = n
            while (pos < n) {
              const nextNl = text.indexOf('\n', pos)
              const lineEnd = nextNl === -1 ? n : nextNl
              let l = pos
              while (l < lineEnd && l - pos < 3 && text[l] === ' ') l++
              if (text[l] === ch) {
                let c = 0
                while (l + c < lineEnd && text[l + c] === ch) c++
                if (c >= count) {
                  let rest = l + c
                  while (rest < lineEnd && (text[rest] === ' ' || text[rest] === '\t' || text[rest] === '\r')) rest++
                  if (rest === lineEnd) {
                    fenceEnd = nextNl === -1 ? n : nextNl + 1
                    break
                  }
                }
              }
              pos = nextNl === -1 ? n : nextNl + 1
            }
            ranges.push({ start: fenceStart, end: fenceEnd })
            i = fenceEnd
            lineStart = true
            continue
          }
        }
      }
    }

    const c = text[i]
    if (c === '\n') {
      lineStart = true
      i++
      continue
    }
    lineStart = false

    // 反斜杠转义：\` 与 \\（绝不跳过 \n，以免丢失下一行 lineStart）
    if (c === '\\' && i + 1 < n && (text[i + 1] === '`' || text[i + 1] === '\\')) {
      i += 2
      continue
    }

    // 2. 行内代码跨度（等长连续反引号配对，不跨空行，避免孤立未闭合反引号屏蔽后文真实标签）
    if (c === '`') {
      let tickLen = 0
      while (i + tickLen < n && text[i + tickLen] === '`') tickLen++
      const openEnd = i + tickLen
      let j = openEnd
      let closeEnd = -1
      while (j < n) {
        if (text[j] === '\n') {
          let k = j + 1
          while (k < n && (text[k] === ' ' || text[k] === '\t' || text[k] === '\r')) k++
          if (k < n && text[k] === '\n') break
          j++
          continue
        }
        if (text[j] === '`') {
          let run = 0
          while (j + run < n && text[j + run] === '`') run++
          if (run === tickLen) {
            closeEnd = j + run
            break
          }
          j += run
          continue
        }
        j++
      }
      if (closeEnd !== -1) {
        ranges.push({ start: i, end: closeEnd })
        i = closeEnd
        continue
      }
      i = openEnd
      continue
    }

    i++
  }

  return ranges
}

export function codeRangeAt(index: number, ranges: readonly CodeRange[]): CodeRange | undefined {
  let lo = 0
  let hi = ranges.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const r = ranges[mid]
    if (index < r.start) hi = mid - 1
    else if (index >= r.end) lo = mid + 1
    else return r
  }
  return undefined
}
