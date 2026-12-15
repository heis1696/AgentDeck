import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const result = await build({ entryPoints: ['src/main/workspace-listing.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const { readWorkspaceFile } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString('base64')}`)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-preview-'))
assert.equal(path.dirname(dir), path.resolve(os.tmpdir()))
try {
  const files = [
    ['picture.png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), 'image/png'],
    ['picture.jpg', Buffer.from([255, 216, 255, 0]), 'image/jpeg'],
    ['picture.gif', Buffer.from('GIF89a'), 'image/gif'],
    ['picture.webp', Buffer.from('RIFF1234WEBP'), 'image/webp']
  ]
  for (const [name, bytes, mime] of files) {
    fs.writeFileSync(path.join(dir, name), bytes)
    const read = readWorkspaceFile(dir, name)
    assert.equal(read.image?.mime, mime)
    assert.deepEqual(Buffer.from(read.image.base64, 'base64'), bytes)
  }
  fs.writeFileSync(path.join(dir, 'fake.png'), '<script>no execution</script>')
  assert.equal(readWorkspaceFile(dir, 'fake.png').image, undefined)
  fs.writeFileSync(path.join(dir, 'large.txt'), Buffer.alloc(512 * 1024 + 1, 65))
  assert.equal(readWorkspaceFile(dir, 'large.txt').code, 'too-large')
  fs.writeFileSync(path.join(dir, 'large.png'), Buffer.concat([files[0][1], Buffer.alloc(512 * 1024)]))
  assert.equal(readWorkspaceFile(dir, 'large.png').image?.mime, 'image/png')
  fs.writeFileSync(path.join(dir, 'oversize.png'), Buffer.concat([files[0][1], Buffer.alloc(10 * 1024 * 1024)]))
  assert.equal(readWorkspaceFile(dir, 'oversize.png').code, 'too-large')
  assert.equal(readWorkspaceFile(dir, '../escape').code, 'bad-path')
  console.log('workspace preview smoke passed')
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
