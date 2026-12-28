import fs from 'node:fs'
import path from 'node:path'
import { checkpointDirectory, readCheckpointFile, safeCheckpointPath, type FileStamp } from './checkpoint-code-files'
import { listWorktreeMetadata, verifyWorktreeGeneration } from './git/worktree-metadata'

interface DeliveryReceipt {
  source: string
  sourceBranch: string
  sourceTaskId: string
  sourceGeneration: string
  base: string
  replay?: string
  targetTaskId: string
  targetGeneration?: string
  branch: string
  previous: string
  rootKey: string
  observedAt: number
  files: Array<{ name: string; parentKey: string; before: FileStamp | null; after: FileStamp | null }>
}

const subdir = 'agentdeck-checkpoint-deliveries'
const maxReceiptSize = 256 * 1024
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/** Called while the delivery path lock is held. Failure merely leaves a proof gap. */
export async function observeCheckpointDelivery(input: {
  root: string; repoDir?: string; gitDir: string; names: string[]; source: string; sourceBranch: string; targetTaskId?: string;
  targetGeneration?: string; branch: string; previous: string; replay?: string
}) {
  try {
    if (!input.targetTaskId || !input.names.length || input.names.length > 256) return undefined
    const root = checkpointDirectory(input.root)
    const sources = listWorktreeMetadata(input.repoDir ?? root.path).filter(tree => tree.branch === input.sourceBranch)
    if (sources.length !== 1) return undefined
    const tree = sources[0]
    if (!tree.generationId || tree.replay?.commitSha !== input.replay
      || !oid.test(tree.baseSha) || !['active', 'retained'].includes(tree.cleanupStatus)
      || await verifyWorktreeGeneration(tree.repoDir, tree.path, tree.generationId, tree.branch)) return undefined
    const stamps = new Map<string, ReturnType<typeof readCheckpointFile>>()
    for (const name of input.names) {
      try { stamps.set(name, readCheckpointFile(root.path, name)) } catch { /* Individual path is unproved. */ }
    }
    return (deliverySha: string) => {
      try {
        if (!oid.test(deliverySha) || checkpointDirectory(root.path).key !== root.key) return
        const files: DeliveryReceipt['files'] = []
        for (const [name, before] of stamps) {
          try {
            const after = readCheckpointFile(root.path, name)
            if (before.parent.key === after.parent.key) files.push({ name, parentKey: before.parent.key, before: before.stamp, after: after.stamp })
          } catch { /* Individual path is unproved. */ }
        }
        if (!files.length) return
        const receipt: DeliveryReceipt = {
          source: input.source, sourceBranch: input.sourceBranch, sourceTaskId: tree.ownerTaskId,
          sourceGeneration: tree.generationId!, base: tree.baseSha, replay: input.replay,
          targetTaskId: input.targetTaskId!, targetGeneration: input.targetGeneration,
          branch: input.branch, previous: input.previous, rootKey: root.key, observedAt: Date.now(), files
        }
        const contents = JSON.stringify(receipt)
        if (Buffer.byteLength(contents) > maxReceiptSize) return
        return () => {
          try {
            const dir = path.join(checkpointDirectory(input.gitDir).path, subdir)
            try { fs.mkdirSync(dir, { mode: 0o700 }) }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
            fs.writeFileSync(path.join(checkpointDirectory(dir).path, `${deliverySha}.json`), contents, { flag: 'wx', mode: 0o600 })
          } catch { /* Git delivery and its durable snapshot take precedence. */ }
        }
      } catch { /* Git delivery and its durable snapshot take precedence. */ }
    }
  } catch { return undefined }
}

export function readCheckpointDeliveryReceipt(gitDir: string, snapshot: string): DeliveryReceipt | undefined {
  if (!oid.test(snapshot)) return undefined
  try {
    const file = path.join(checkpointDirectory(path.join(gitDir, subdir)).path, `${snapshot}.json`)
    const info = fs.lstatSync(file)
    if (!info.isFile() || info.nlink !== 1 || info.size > maxReceiptSize) return undefined
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8')) as DeliveryReceipt
    if (!oid.test(receipt.source) || !oid.test(receipt.previous) || !Number.isFinite(receipt.observedAt)
      || !Array.isArray(receipt.files) || receipt.files.length > 256
      || receipt.files.some(file => !safeCheckpointPath(file.name))
      || new Set(receipt.files.map(file => file.name)).size !== receipt.files.length) return undefined
    return receipt
  } catch { return undefined }
}
