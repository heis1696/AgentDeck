export function quotePromptData(text: string): string {
  return text
    .replace(/[\u0085\u2028\u2029]/g, (separator) => `\\u${separator.charCodeAt(0).toString(16).padStart(4, '0')}`)
    .split(/\r\n?|\n/)
    .map((line) => `> ${line}`)
    .join('\n')
}
