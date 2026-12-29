// 提交日志解析与分支线计算：pretty 装饰解析、log 输出解析与泳道着色。

import type { GitCommitRef, GitLogCommit } from './types-log'

/* ============================================================
   Log Graph 解析与多轨泳道纯算法（主进程、渲染层、smoke 共用）
   ============================================================ */

function parseDecorations(raw: string): GitCommitRef[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  const refs: GitCommitRef[] = []
  for (const piece of trimmed.split(', ')) {
    const token = piece.trim()
    if (!token) continue
    if (token === 'HEAD') {
      refs.push({ name: 'HEAD', kind: 'head', isHead: true })
      continue
    }
    if (token.startsWith('HEAD -> ')) {
      const target = token.slice('HEAD -> '.length).trim()
      const name = target.startsWith('refs/heads/') ? target.slice('refs/heads/'.length) : target
      if (name) refs.push({ name, kind: 'head', isHead: true })
      continue
    }
    if (token.startsWith('tag: ')) {
      const target = token.slice('tag: '.length).trim()
      const name = target.startsWith('refs/tags/') ? target.slice('refs/tags/'.length) : target
      if (name) refs.push({ name, kind: 'tag' })
      continue
    }
    if (token.startsWith('refs/heads/')) {
      const name = token.slice('refs/heads/'.length)
      if (name) refs.push({ name, kind: name.startsWith('agentdeck/task-') ? 'integration' : 'branch' })
      continue
    }
    if (token.startsWith('refs/remotes/')) {
      const name = token.slice('refs/remotes/'.length)
      if (!name || name.endsWith('/HEAD')) continue
      refs.push({ name, kind: 'remote' })
      continue
    }
    if (token.startsWith('refs/tags/')) {
      const name = token.slice('refs/tags/'.length)
      if (name) refs.push({ name, kind: 'tag' })
      continue
    }
    if (token.endsWith('/HEAD') || token.startsWith('refs/stash')) continue
    refs.push({
      name: token,
      kind: token.startsWith('agentdeck/task-') ? 'integration' : 'branch'
    })
  }
  return refs
}
/**
 * 解析 `git log --decorate=full --format=%x1e%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%D%x1f%s` 原始输出。
 */
export function parseGitLogOutput(raw: string): GitLogCommit[] {
  if (!raw) return []
  const records = raw.split('\x1e')
  const commits: GitLogCommit[] = []
  for (const record of records) {
    const cleaned = record.replace(/^\r?\n/, '').replace(/\r?\n$/, '')
    if (!cleaned) continue
    const fields = cleaned.split('\x1f')
    if (fields.length < 8) continue
    const [hash, shortHash, parentsRaw, author, authorEmail, authorDate, decorRaw, ...subjectParts] = fields
    if (!hash) continue
    commits.push({
      hash,
      shortHash: shortHash || hash.slice(0, 7),
      parents: parentsRaw ? parentsRaw.trim().split(/\s+/).filter(Boolean) : [],
      subject: subjectParts.join('\x1f'),
      author: author || '',
      authorEmail: authorEmail || '',
      authorDate: authorDate || '',
      refs: parseDecorations(decorRaw || '')
    })
  }
  return commits
}
export interface CommitLaneEdge {
  fromCol: number
  toCol: number
  colorIndex: number
  kind: 'straight' | 'branch-out' | 'merge-in'
}
export interface CommitLaneRow {
  hash: string
  col: number
  colorIndex: number
  /** 行顶（y=0）连入本行节点或贯通的泳道边 */
  incoming: CommitLaneEdge[]
  /** 本行节点或贯通泳道连出行底（y=rowHeight）的泳道边 */
  outgoing: CommitLaneEdge[]
  /** 本行所需最大泳道列数 */
  laneCount: number
}
export interface CommitLineage {
  /** 属于目标提交上下游路径的提交哈希集合（含目标提交本身） */
  hashes: Set<string>
  /** 属于目标提交上下游路径的行索引集合 */
  rows: Set<number>
  /** 按行索引记录高亮入边下标集合（对应 CommitLaneRow.incoming） */
  incoming: Map<number, Set<number>>
  /** 按行索引记录高亮出边下标集合（对应 CommitLaneRow.outgoing） */
  outgoing: Map<number, Set<number>>
}
const LANE_COLOR_COUNT = 8
type LaneCommitInput = Pick<GitLogCommit, 'hash' | 'parents'> & Partial<Pick<GitLogCommit, 'refs'>>

function hashBranchName(name: string): number {
  let hash = 2166136261
  for (let i = 0; i < name.length; i++) {
    hash ^= name.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0) % LANE_COLOR_COUNT
}

function resolveBranchLaneColor(refs: readonly GitCommitRef[] | undefined): number | undefined {
  if (!refs || refs.length === 0) return undefined
  if (refs.some((ref) => ref.kind === 'head' || ref.isHead)) return 0
  const branchRef =
    refs.find((ref) => ref.kind === 'branch') ??
    refs.find((ref) => ref.kind === 'integration')
  return branchRef ? hashBranchName(branchRef.name) : undefined
}

/**
 * 单趟拓扑泳道布局算法：
 * - 为每个提交分配稳定列号与 0..7 语义色槽；
 * - 新开泳道按本地分支名取稳定哈希配色，HEAD 所在泳道固定 0 号色，其余回退循环配色；
 * - 同一父提交被多条分支共享时在当前行即收敛回收空槽，避免泳道无限右扩；
 * - 保证每一行 outgoing 边的目标列与下一行 incoming 边的起始列严格首尾相接。
 */
export function computeCommitLanes(commits: readonly LaneCommitInput[]): CommitLaneRow[] {
  const lanes: Array<{ hash: string; colorIndex: number } | null> = []
  const hasHead = commits.some((commit) => commit.refs?.some((ref) => ref.kind === 'head' || ref.isHead))
  let nextColor = hasHead ? 1 : 0
  const commitByHash = new Map<string, LaneCommitInput>()
  for (const commit of commits) commitByHash.set(commit.hash, commit)
  const rows: CommitLaneRow[] = []

  const allocSlot = (): number => {
    const empty = lanes.indexOf(null)
    if (empty !== -1) return empty
    lanes.push(null)
    return lanes.length - 1
  }

  const pickLaneColor = (refs: readonly GitCommitRef[] | undefined): number => {
    const branchColor = resolveBranchLaneColor(refs)
    if (branchColor !== undefined) {
      if (nextColor % LANE_COLOR_COUNT === branchColor) nextColor++
      return branchColor
    }
    return nextColor++ % LANE_COLOR_COUNT
  }

  for (const commit of commits) {
    const matching: number[] = []
    for (let k = 0; k < lanes.length; k++) {
      if (lanes[k]?.hash === commit.hash) matching.push(k)
    }

    let col: number
    let colorIndex: number
    if (matching.length > 0) {
      col = matching[0]
      colorIndex = lanes[col]!.colorIndex
    } else {
      col = allocSlot()
      colorIndex = pickLaneColor(commit.refs)
    }

    const incoming: CommitLaneEdge[] = []
    const outgoing: CommitLaneEdge[] = []

    // 1. 记录从行顶进入本行的全部已有泳道（含贯通与向本提交收敛的重复泳道）
    for (let k = 0; k < lanes.length; k++) {
      const slot = lanes[k]
      if (!slot) continue
      if (slot.hash === commit.hash) {
        incoming.push({
          fromCol: k,
          toCol: col,
          colorIndex: slot.colorIndex,
          kind: k === col ? 'straight' : 'merge-in'
        })
        lanes[k] = null
      } else {
        incoming.push({
          fromCol: k,
          toCol: k,
          colorIndex: slot.colorIndex,
          kind: 'straight'
        })
        outgoing.push({
          fromCol: k,
          toCol: k,
          colorIndex: slot.colorIndex,
          kind: 'straight'
        })
      }
    }

    // 2. 为父提交分配出边与下一行泳道槽（去重防畸形提交重复父引用）
    const uniqueParents: string[] = []
    for (const parent of commit.parents) {
      if (parent && !uniqueParents.includes(parent)) uniqueParents.push(parent)
    }

    for (let pIdx = 0; pIdx < uniqueParents.length; pIdx++) {
      const parent = uniqueParents[pIdx]
      const existingIdx = lanes.findIndex((slot) => slot?.hash === parent)
      if (existingIdx !== -1) {
        outgoing.push({
          fromCol: col,
          toCol: existingIdx,
          colorIndex: pIdx === 0 ? colorIndex : lanes[existingIdx]!.colorIndex,
          kind: pIdx === 0 ? 'merge-in' : 'branch-out'
        })
      } else if (pIdx === 0) {
        lanes[col] = { hash: parent, colorIndex }
        outgoing.push({
          fromCol: col,
          toCol: col,
          colorIndex,
          kind: 'straight'
        })
      } else {
        const slot = allocSlot()
        const branchColor = pickLaneColor(commitByHash.get(parent)?.refs)
        lanes[slot] = { hash: parent, colorIndex: branchColor }
        outgoing.push({
          fromCol: col,
          toCol: slot,
          colorIndex: branchColor,
          kind: 'branch-out'
        })
      }
    }

    let maxCol = col
    for (const edge of incoming) {
      if (edge.fromCol > maxCol) maxCol = edge.fromCol
      if (edge.toCol > maxCol) maxCol = edge.toCol
    }
    for (const edge of outgoing) {
      if (edge.fromCol > maxCol) maxCol = edge.fromCol
      if (edge.toCol > maxCol) maxCol = edge.toCol
    }

    rows.push({
      hash: commit.hash,
      col,
      colorIndex,
      incoming,
      outgoing,
      laneCount: maxCol + 1
    })

    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop()
  }

  return rows
}

function addEdgeIndex(map: Map<number, Set<number>>, rowIdx: number, edgeIdx: number): void {
  let set = map.get(rowIdx)
  if (!set) {
    set = new Set<number>()
    map.set(rowIdx, set)
  }
  set.add(edgeIdx)
}

/**
 * 沿泳道拓扑双向追踪目标提交的血缘路径（向下找祖先、向上找后代），
 * 覆盖贯通泳道、分叉边与合并汇入边，供渲染层高亮路径并淡化无关泳道。
 */
export function traceCommitLineage(rows: readonly CommitLaneRow[], hash: string): CommitLineage {
  const hashes = new Set<string>()
  const hitRows = new Set<number>()
  const incoming = new Map<number, Set<number>>()
  const outgoing = new Map<number, Set<number>>()
  if (!hash || rows.length === 0) return { hashes, rows: hitRows, incoming, outgoing }

  const targetIdx = rows.findIndex((row) => row.hash === hash)
  if (targetIdx === -1) return { hashes, rows: hitRows, incoming, outgoing }

  const targetRow = rows[targetIdx]
  hashes.add(targetRow.hash)
  hitRows.add(targetIdx)

  // 向下追踪祖先（更旧提交方向）
  let downCols = new Set<number>()
  for (let eIdx = 0; eIdx < targetRow.outgoing.length; eIdx++) {
    const edge = targetRow.outgoing[eIdx]
    if (edge.fromCol === targetRow.col) {
      addEdgeIndex(outgoing, targetIdx, eIdx)
      downCols.add(edge.toCol)
    }
  }
  for (let i = targetIdx + 1; i < rows.length && downCols.size > 0; i++) {
    const row = rows[i]
    let reachesNode = false
    for (let eIdx = 0; eIdx < row.incoming.length; eIdx++) {
      const edge = row.incoming[eIdx]
      if (!downCols.has(edge.fromCol)) continue
      addEdgeIndex(incoming, i, eIdx)
      if (edge.toCol === row.col) reachesNode = true
    }
    if (reachesNode) {
      hashes.add(row.hash)
      hitRows.add(i)
    }
    const nextDownCols = new Set<number>()
    for (let eIdx = 0; eIdx < row.outgoing.length; eIdx++) {
      const edge = row.outgoing[eIdx]
      const active = edge.fromCol === row.col ? reachesNode : downCols.has(edge.fromCol)
      if (!active) continue
      addEdgeIndex(outgoing, i, eIdx)
      nextDownCols.add(edge.toCol)
    }
    downCols = nextDownCols
  }

  // 向上追踪后代（更新提交方向）
  let upCols = new Set<number>()
  for (let eIdx = 0; eIdx < targetRow.incoming.length; eIdx++) {
    const edge = targetRow.incoming[eIdx]
    if (edge.toCol === targetRow.col) {
      addEdgeIndex(incoming, targetIdx, eIdx)
      upCols.add(edge.fromCol)
    }
  }
  for (let i = targetIdx - 1; i >= 0 && upCols.size > 0; i--) {
    const row = rows[i]
    let reachesNode = false
    const passCols = new Set<number>()
    for (let eIdx = 0; eIdx < row.outgoing.length; eIdx++) {
      const edge = row.outgoing[eIdx]
      if (!upCols.has(edge.toCol)) continue
      addEdgeIndex(outgoing, i, eIdx)
      if (edge.fromCol === row.col) reachesNode = true
      else passCols.add(edge.fromCol)
    }
    if (reachesNode) {
      hashes.add(row.hash)
      hitRows.add(i)
    }
    const nextUpCols = new Set<number>()
    for (let eIdx = 0; eIdx < row.incoming.length; eIdx++) {
      const edge = row.incoming[eIdx]
      if ((reachesNode && edge.toCol === row.col) || passCols.has(edge.toCol)) {
        addEdgeIndex(incoming, i, eIdx)
        nextUpCols.add(edge.fromCol)
      }
    }
    upCols = nextUpCols
  }

  return { hashes, rows: hitRows, incoming, outgoing }
}
