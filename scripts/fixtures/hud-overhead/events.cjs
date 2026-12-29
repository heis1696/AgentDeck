const assert = require('node:assert/strict')

// Fixed post-merge TaskEvent envelopes, alternating tasks with independent seq.
async function measureEvents(transport, send) {
  const input = Array.from({ length: 515 }, (_, index) => ({
    taskId: index % 2 ? 'task-b' : 'task-a',
    event: {
      seq: Math.floor(index / 2) + 1, ts: 1700000000000 + index,
      kind: 'text', text: '合成片段🙂'.repeat(8) + index
    }
  }))
  async function measure(batchSize) {
    const frames = []
    const channel = batchSize === 1 ? 'task:event' : 'fixture:task-batch'
    let tail
    for (let offset = 0; offset < input.length; offset += batchSize) {
      const slice = input.slice(offset, offset + batchSize)
      frames.push(batchSize === 1 ? slice[0] : slice)
      tail = slice.length
    }
    const delivered = await send(channel, frames)
    assert.deepEqual(delivered, frames)
    const received = batchSize === 1 ? delivered : delivered.flat()
    const sizes = frames.map(payload => Buffer.byteLength(JSON.stringify(payload), 'utf8'))
    assert.deepEqual(received, input)
    const lastSeq = {}
    for (const { taskId, event } of received) {
      assert.equal(event.seq, (lastSeq[taskId] ?? 0) + 1)
      lastSeq[taskId] = event.seq
    }
    return {
      channel, batchSize, sends: sizes.length, tail, lastSeq, orderedAndIdentical: true,
      totalJsonUtf8Bytes: sizes.reduce((sum, size) => sum + size, 0),
      minFrameBytes: Math.min(...sizes), maxFrameBytes: Math.max(...sizes), lastFrameBytes: sizes.at(-1)
    }
  }
  return { transport, eventCount: input.length, single: await measure(1), batched: await measure(32) }
}

module.exports = { measureEvents }
