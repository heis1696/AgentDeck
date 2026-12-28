import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { BackendExtraMcpServer, BackendMcpEndpoint } from '../types'
import { buildPiExtensionSource, type PiConnectionPreset, type PiExtensionBuildResult } from './extension'

export function cleanupFiles(files: string[]) {
  for (const file of files.splice(0)) {
    try { fs.rmSync(file, { force: true }) } catch {}
  }
}

export function createTempFiles(opts: {
  systemPrompt?: string
  mcpEndpoint?: BackendMcpEndpoint
  extraMcpServers?: readonly BackendExtraMcpServer[]
  connection?: PiConnectionPreset
  model?: string
}): { sysFile?: string; extFile?: string; ext: PiExtensionBuildResult | null; tempFiles: string[] } {
  const tempFiles: string[] = []
  try {
    let sysFile: string | undefined
    if (opts.systemPrompt?.trim()) {
      sysFile = path.join(os.tmpdir(), `agentdeck-pi-sys-${randomBytes(8).toString('hex')}.md`)
      fs.writeFileSync(sysFile, opts.systemPrompt, 'utf8')
      tempFiles.push(sysFile)
    }
    const ext = buildPiExtensionSource({
      mcpEndpoint: opts.mcpEndpoint,
      extraMcpServers: opts.extraMcpServers,
      connection: opts.connection,
      model: opts.model
    })
    let extFile: string | undefined
    if (ext) {
      extFile = path.join(os.tmpdir(), `agentdeck-pi-ext-${randomBytes(8).toString('hex')}.mjs`)
      fs.writeFileSync(extFile, ext.source, { encoding: 'utf8', mode: 0o600 })
      tempFiles.push(extFile)
    }
    return { sysFile, extFile, ext, tempFiles }
  } catch (err) {
    cleanupFiles(tempFiles)
    throw err instanceof Error ? err : new Error(String(err))
  }
}
