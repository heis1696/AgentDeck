import { withReadOnlyDeliveryCapture } from './delivery-archive'
import { inspectDeliveryDetailed } from './delivery'
import { measureWorkspaceDigest } from './leader-delivery'
import type { InspectHistorySource } from './history-contract'

export const inspectHistorySource: InspectHistorySource = (source, targetSha) =>
  withReadOnlyDeliveryCapture(source, targetSha, async (root, captured) => {
    const { report, rows, plans, tracked, unsafe } = await inspectDeliveryDetailed({
      root, baseSha: source.baseSha, sourceSha: source.sourceSha, targetSha, archivedSnapshotSha: captured.snapshotSha
    })
    if (report.verdict === 'unknown') throw new Error(report.reason || '无法可靠核对交付状态')
    if ((report.verdict !== 'landed' && report.verdict !== 'empty' && !plans)
      || report.files.some(file => file.merge === 'unknown')) {
      throw new Error('交付路径包含不安全路径或无法安全核对的文件')
    }

    const workspaceDigest = await measureWorkspaceDigest(root, rows, { plans, tracked, unsafe })
    if (await measureWorkspaceDigest(root, rows) !== workspaceDigest) throw new Error('核对期间目标工作区内容已变化')
    return { report, indexTreeSha: captured.indexTreeSha, rawTreeSha: captured.rawTreeSha, dirty: captured.dirty, workspaceDigest }
  })
