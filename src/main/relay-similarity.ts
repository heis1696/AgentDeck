export const BRIEF_SIMILARITY_THRESHOLD = 0.72
const LEADING_PHASE_STRIP_RE = /^(?:[▶•\-*]+\s*)*(?:第\s*\d+(?:\.\d+)*\s*阶段|(?:阶段|phase|stage)\s*\d+(?:\.\d+)*)(?:\s*\/\s*\d+)?(?:\s*[：:.\-—·,，\]】)）]*)?\s*/i
const INLINE_PHASE_STRIP_RE = /(?:第\s*\d+(?:\.\d+)*\s*阶段|(?:阶段|phase|stage)\s*\d+(?:\.\d+)*)(?:\s*\/\s*\d+)?/gi

const FILLER_WORDS_RE = /(?:进行|继续|开始|开展|进一步|对|把|将|向|并|与|和|及|在|中|再|去|来|请|需要|的|了)/g

function stripPhaseForSim(text: string): string {
  return text
    .normalize('NFKC')
    .trim()
    .replace(LEADING_PHASE_STRIP_RE, '')
    .replace(INLINE_PHASE_STRIP_RE, ' ')
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function stripPhaseCore(text: string): string {
  return stripPhaseForSim(text).replace(/\s+/g, '')
}

function briefTokens(text: string): { bigrams: Set<string>; units: Set<string> } {
  const clean = stripPhaseForSim(text).replace(FILLER_WORDS_RE, '')
  const bigrams = new Set<string>()
  const units = new Set<string>()
  if (!clean) return { bigrams, units }
  for (const word of clean.match(/[a-z0-9_]+/g) ?? []) {
    if (word.length >= 2) {
      bigrams.add(word)
      units.add(word)
    }
  }
  for (const run of clean.match(/[\u4e00-\u9fff\u3400-\u4dbf]+/g) ?? []) {
    for (const ch of run) units.add(ch)
    if (run.length === 1) {
      bigrams.add(run)
    } else {
      for (let i = 0; i < run.length - 1; i++) bigrams.add(run.slice(i, i + 2))
    }
  }
  return { bigrams, units }
}

function diceScore(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const token of a) if (b.has(token)) intersection++
  return (2 * intersection) / (a.size + b.size)
}

export function briefSimilarity(a: string, b: string): number {
  const coreA = stripPhaseCore(a)
  const coreB = stripPhaseCore(b)
  if (!coreA || !coreB) return 0
  if (coreA === coreB) return 1
  const ta = briefTokens(a)
  const tb = briefTokens(b)
  return tokenSimilarity(ta, tb)
}

type Tokens = ReturnType<typeof briefTokens>
function tokenSimilarity(ta: Tokens, tb: Tokens) {
  if (ta.bigrams.size < 4 || tb.bigrams.size < 4) return 0
  return diceScore(ta.bigrams, tb.bigrams) * 0.65 + diceScore(ta.units, tb.units) * 0.35
}

// A matching score requires a common bigram (the units component alone
// contributes at most .35). Only compare those candidates, in insertion order.
export function createBriefClusters() {
  const exact = new Map<string, string>()
  const postings = new Map<string, number[]>()
  const entries: { key: string; tokens: Tokens }[] = []
  return (core: string, brief: string, stage: number): string => {
    const prior = core && exact.get(core)
    if (prior) return prior
    const key = 'stage:' + stage
    const tokens = briefTokens(brief)
    if (tokens.bigrams.size >= 4) {
      const candidates = new Set<number>()
      for (const gram of tokens.bigrams) for (const i of postings.get(gram) ?? []) candidates.add(i)
      for (const i of [...candidates].sort((a, b) => a - b)) {
        if (tokenSimilarity(tokens, entries[i].tokens) >= BRIEF_SIMILARITY_THRESHOLD) return entries[i].key
      }
      for (const gram of tokens.bigrams) {
        const list = postings.get(gram)
        if (list) list.push(entries.length)
        else postings.set(gram, [entries.length])
      }
      entries.push({ key, tokens })
    }
    if (core) exact.set(core, key)
    return key
  }
}
