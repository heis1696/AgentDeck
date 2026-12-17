/**
 * RFC 4180 兼容纯 TS CSV/TSV 解析器（零依赖；支持双引号字段、转义双引号 "" 与字段内换行）。
 */

export interface ParsedTable {
  headers: string[]
  rows: string[][]
  delimiter: string
  truncated: boolean
}

const MAX_ROWS = 5000

export function detectDelimiter(text: string, isTsv: boolean): string {
  if (isTsv) return '\t'
  const firstLine = text.split(/\r\n|\n|\r/, 1)[0] ?? ''
  const counts: Array<[string, number]> = [
    [',', (firstLine.match(/,/g) ?? []).length],
    ['\t', (firstLine.match(/\t/g) ?? []).length],
    [';', (firstLine.match(/;/g) ?? []).length]
  ]
  counts.sort((a, b) => b[1] - a[1])
  return counts[0][1] > 0 ? counts[0][0] : ','
}

export function parseDelimitedText(raw: string, isTsv = false): ParsedTable {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  const delimiter = detectDelimiter(text, isTsv)
  const records: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  let truncated = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        cell += ch
      }
      continue
    }
    if (ch === '"' && cell.length === 0) {
      inQuotes = true
      continue
    }
    if (ch === delimiter) {
      row.push(cell)
      cell = ''
      continue
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(cell)
      cell = ''
      if (row.length > 1 || row[0] !== '') records.push(row)
      row = []
      if (records.length > MAX_ROWS) {
        truncated = true
        break
      }
      continue
    }
    cell += ch
  }
  if (!truncated && (cell.length > 0 || row.length > 0)) {
    row.push(cell)
    if (row.length > 1 || row[0] !== '') records.push(row)
  }
  if (!records.length) {
    return { headers: [], rows: [], delimiter, truncated: false }
  }
  const width = records.reduce((max, r) => Math.max(max, r.length), 0)
  const normalize = (r: string[]) => Array.from({ length: width }, (_, idx) => r[idx] ?? '')
  const headers = normalize(records[0]).map((h, idx) => h.trim() || `列 ${idx + 1}`)
  const rows = records.slice(1).map(normalize)
  return { headers, rows, delimiter, truncated }
}
