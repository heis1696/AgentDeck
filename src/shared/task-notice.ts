const MAX_SUMMARY_LENGTH = 180

/** Flatten common Markdown formatting for task previews and system notifications. */
export function taskNoticeSummary(text: string): string {
  const summary = text
    // Skip fenced code, including an unfinished fence at the end of a response.
    .replace(/^[ \t]*((`|~)\2{2,})[^\r\n]*(?:\r?\n[\s\S]*?(?:^[ \t]*\1\2*[ \t]*$|(?![\s\S]))|$)/gm, '')
    .replace(/^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, '')
    .replace(/^[ \t]*(?:>[ \t]*)+/gm, '')
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|[-+*][ \t]+(?:\[[ xX]\][ \t]+)?|\d+[.)][ \t]+)/gm, '')
    .replace(/!?\[([^\]\r\n]*)\]\((?:<[^>\r\n]*>|(?:[^()\r\n]|\([^()\r\n]*\))*)\)/g, '$1')
    .replace(/(`+)([^`\r\n]+)\1/g, '$2')
    .replace(/(\*{1,3}|~~)(\S(?:[^\r\n]*?\S)?)\1/g, '$2')
    .replace(/\b(_{1,3})([^\s_](?:[^\r\n]*?[^\s_])?)\1\b/g, '$2')
    .replace(/\s+/g, ' ')
    .trim()

  if (summary.length <= MAX_SUMMARY_LENGTH) return summary
  const end = MAX_SUMMARY_LENGTH - 1
  const splitsSurrogatePair = (summary.codePointAt(end - 1) ?? 0) > 0xffff
  return `${summary.slice(0, splitsSurrogatePair ? end - 1 : end).trimEnd()}…`
}
