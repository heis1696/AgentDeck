import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const result = await build({ entryPoints: ['src/main/workspace-listing.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const { readWorkspaceFile, statWorkspaceFile, decodeWorkspaceText } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString('base64')}`)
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
  // —— 编码识别：UTF-8 BOM / GBK / UTF-16LE|BE ——
  // 带 UTF-8 BOM 的 JSON：前导 BOM 剥掉，渲染层 JSON.parse 不再报「解析失败」
  fs.writeFileSync(path.join(dir, 'bom.json'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}\n', 'utf8')]))
  assert.equal(readWorkspaceFile(dir, 'bom.json').content, '{"a":1}\n', 'UTF-8 BOM 剥掉')
  // GBK（gb18030）编码的文本/CSV 不再乱码
  fs.writeFileSync(path.join(dir, 'gbk.csv'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x2c, 0x31, 0x0d, 0x0a]))
  assert.equal(readWorkspaceFile(dir, 'gbk.csv').content, '中文,1\r\n', 'GBK 文本按 gb18030 解码')
  // UTF-16LE/BE BOM 文本按 BOM 解码且不判二进制
  fs.writeFileSync(path.join(dir, 'utf16le.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('中文16LE\n', 'utf16le')]))
  assert.equal(readWorkspaceFile(dir, 'utf16le.txt').content, '中文16LE\n', 'UTF-16LE BOM 文本解码')
  fs.writeFileSync(path.join(dir, 'utf16be.txt'), Buffer.from([0xfe, 0xff, 0x00, 0x41, 0x00, 0x42]))
  assert.equal(readWorkspaceFile(dir, 'utf16be.txt').content, 'AB', 'UTF-16BE BOM 文本解码')
  // 合法 UTF-8（无 BOM）与真二进制的结论保持不变
  fs.writeFileSync(path.join(dir, 'plain.txt'), '中文 UTF-8\n', 'utf8')
  assert.equal(readWorkspaceFile(dir, 'plain.txt').content, '中文 UTF-8\n', '合法 UTF-8 结果不变')
  fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.from([0x4c, 0x00, 0x00, 0x00, 0x01, 0x02]))
  assert.equal(readWorkspaceFile(dir, 'blob.bin').code, 'binary', 'NUL 二进制仍判二进制')
  assert.equal(statWorkspaceFile(dir, 'utf16le.txt').isBinary, false, 'UTF-16 BOM 文本嗅探不判二进制')
  assert.equal(statWorkspaceFile(dir, 'blob.bin').isBinary, true, '二进制嗅探结论不变')
  assert.equal(decodeWorkspaceText(Buffer.from([0x81, 0x30, 0x30, 0x30])), undefined, 'UTF-8/gb18030 都解不动时回退调用方兜底')
  await linkSmoke()
  console.log('workspace preview smoke passed')
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}

// 聊天文件引用核实：存在的给出真实路径，不存在、同名多份、越界一律 null
async function linkSmoke() {
  const outfile = path.resolve('out/smoke-workspace-links.cjs')
  await build({ entryPoints: ['src/main/workspace-links.ts'], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile })
  const { resolveWorkspaceLinks } = (await import(pathToFileURL(outfile).href)).default
  for (const git of [false, true]) {
    const repo = path.join(dir, git ? 'git-repo' : 'plain')
    for (const file of ['src/ui/tokens.css', 'src/a/index.ts', 'src/b/index.ts', 'docs/guide.md', 'node_modules/pkg/dep.js', 'gone.ts']) {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true })
      fs.writeFileSync(path.join(repo, file), 'x')
    }
    if (git) {
      fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n')
      execFileSync('git', ['init', '-q'], { cwd: repo })
      execFileSync('git', ['add', '.'], { cwd: repo })
    }
    fs.rmSync(path.join(repo, 'gone.ts'))
    const resolve = async (root, ...files) => (await resolveWorkspaceLinks(root, files)).map((link) => link && link.path)
    assert.deepEqual(await resolve(repo, 'docs/guide.md', 'tokens.css', 'ui/tokens.css', 'Tokens.css'),
      ['docs/guide.md', 'src/ui/tokens.css', 'src/ui/tokens.css', 'src/ui/tokens.css'])
    assert.deepEqual(await resolve(repo, 'gone.ts', 'index.ts', 'kens.css', 'dep.js', 'docs', '../x.ts', 'src/*.ts', ''), Array(8).fill(null))
    assert.deepEqual(await resolve(repo, 'a/index.ts'), ['src/a/index.ts'], '补足目录后唯一')
    assert.deepEqual(await resolve(repo, '/docs/guide.md', 'C:docs/guide.md', '//host/docs/guide.md'), [null, null, null], '绝对路径不改写成工作区内文件')
    // fresh 不吃旧索引：新增的文件和新出现的同名冲突立即生效
    fs.writeFileSync(path.join(repo, 'docs/late.md'), 'x')
    fs.writeFileSync(path.join(repo, 'docs/tokens.css'), 'x')
    await new Promise((done) => setTimeout(done, 120))
    assert.deepEqual((await resolveWorkspaceLinks(repo, ['late.md', 'tokens.css'], true)).map((link) => link && link.path), ['docs/late.md', null])
    if (git) assert.deepEqual(await resolve(path.join(repo, 'src'), 'src/a/index.ts'), ['a/index.ts'], '子目录工作区认得仓库根相对路径')
    // 归池的工作树目录仍在，但内容可能属于别的任务
    for (const [name, cleanupStatus] of [['t_pool', 'pooled'], ['t_live', 'active']]) {
      fs.mkdirSync(path.join(repo, '.agentdeck-worktrees', name, 'docs'), { recursive: true })
      fs.mkdirSync(path.join(repo, '.agentdeck-worktrees', '.metadata'), { recursive: true })
      fs.writeFileSync(path.join(repo, '.agentdeck-worktrees', name, 'docs/guide.md'), 'other')
      fs.writeFileSync(path.join(repo, '.agentdeck-worktrees', '.metadata', `${name}.json`), JSON.stringify({ cleanupStatus }))
    }
    assert.deepEqual(await resolve(repo, '.agentdeck-worktrees/t_pool/docs/guide.md', '.agentdeck-worktrees/t_live/docs/guide.md'), ['docs/guide.md', '.agentdeck-worktrees/t_live/docs/guide.md'])
    // 已删除的工作树退回主仓库；别的工作树路径只认同一位置
    const lost = path.join(repo, '.agentdeck-worktrees', 't_lost')
    assert.deepEqual(await resolveWorkspaceLinks(lost, ['docs/guide.md', 'nope.md']), [{ workdir: repo, path: 'docs/guide.md' }, null])
    assert.deepEqual(await resolve(repo, '.agentdeck-worktrees/t_lost/docs/guide.md', '.agentdeck-worktrees/t_lost/guide.md'), ['docs/guide.md', null])
    assert.deepEqual(await resolve(path.join(dir, 'never'), 'docs/guide.md'), [null])
  }
}
