import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { build } from 'esbuild'
import electronPath from 'electron'

const dir = mkdtempSync(path.join(tmpdir(), 'agentdeck-smoke-web-pick-'))
const entry = path.join(dir, 'test.cjs')
try {
  await build({
    entryPoints: ['scripts/fixtures/web-pick/electron.cjs'],
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: entry
  })
  const env = { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir }
  delete env.ELECTRON_RUN_AS_NODE
  for (const scale of [1, 1.5]) {
    const result = spawnSync(electronPath, [entry, String(scale)], { env, encoding: 'utf8', timeout: 60_000 })
    process.stdout.write(result.stdout || '')
    process.stderr.write(result.stderr || '')
    assert.ifError(result.error)
    assert.equal(result.status, 0, `Electron exited with ${result.status} at display scale ${scale}`)
    assert.match(result.stdout, /web pick Electron smoke passed/)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
