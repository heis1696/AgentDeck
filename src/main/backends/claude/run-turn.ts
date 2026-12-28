import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { BackendExtraMcpServer, BackendMcpEndpoint, BackendSessionEvents, BackendTurnResult } from '../types'
import { buildClaudeMcpConfig } from '../mcp-injection'
import type { ThinkingLevel, ToolEditMeta } from '../../../shared/types'
import { runCliJsonl, type CliJsonlRunner } from '../cli-common'
import { resolveCli } from '../cli-locator'
import { claudeThinkingEnv } from './thinking'
import { createClaudeUsageState } from './usage'
import { createClaudeSettlementState } from './settlement'
import { createClaudeBgState } from './background'
import { createClaudeLineHandler } from './events'
import type { ClaudeTurnConfig, ClaudeTurnContext } from './types'

/** 跑一次（新会话或 resume）；resolve 于回合终态（最终 result 或进程退出） */
export function runClaudeTurn(
  prompt: string,
  workdir: string,
  resumeSessionId: string | undefined,
  events: BackendSessionEvents,
  model?: string,
  connection?: { name: string; baseURL: string; apiKey: string },
  thinking?: ThinkingLevel,
  /** 本会话当前进程句柄落点：stop/close 只杀自己会话的进程，多任务并发不再串杀/漏杀；escape 供会话透传 completeBackgroundWait 逃生舱；detachDegraded 供监测降级无损释放逻辑回合 */
  onSpawn?: (runner: Pick<CliJsonlRunner, 'kill' | 'isDetached'>, escape: () => Promise<{ ok: boolean; error?: string }>, detachDegraded?: (reason?: string) => void) => void,
  systemPrompt?: string,
  mcpEndpoint?: BackendMcpEndpoint,
  forkSession?: boolean,
  idleTimeoutMs?: number,
  thinkingProtocol?: string,
  extraMcpServers?: readonly BackendExtraMcpServer[]
): Promise<{ sessionId: string } & BackendTurnResult> {
  const config: ClaudeTurnConfig = {
    prompt,
    workdir,
    resumeSessionId,
    events,
    model,
    connection,
    thinking,
    systemPrompt,
    mcpEndpoint,
    forkSession,
    idleTimeoutMs,
    thinkingProtocol,
    extraMcpServers
  }
  const resolved = resolveCli('claude')
  if (!resolved) return Promise.reject(new Error('PATH 上找不到 claude'))
  // 宿主系统提示与会话级 MCP 配置均经临时文件传入（规避 Windows CreateProcess 32767 字符上限与引号转义，
  // 且不加 --strict-mcp-config 以完整保留用户自身 MCP 服务器）；回合退出后立即清理临时文件。
  const tempFiles: string[] = []
  const cleanupTempFiles = () => {
    for (const file of tempFiles.splice(0)) {
      try { fs.rmSync(file, { force: true }) } catch {}
    }
  }
  let sysPromptFile: string | undefined
  let mcpConfigFile: string | undefined
  try {
    if (systemPrompt?.trim()) {
      sysPromptFile = path.join(os.tmpdir(), `agentdeck-claude-sys-${randomBytes(8).toString('hex')}.txt`)
      fs.writeFileSync(sysPromptFile, systemPrompt, 'utf8')
      tempFiles.push(sysPromptFile)
    }
    const mcpConfig = buildClaudeMcpConfig(mcpEndpoint, extraMcpServers)
    if (mcpConfig) {
      mcpConfigFile = path.join(os.tmpdir(), `agentdeck-claude-mcp-${randomBytes(8).toString('hex')}.json`)
      fs.writeFileSync(mcpConfigFile, JSON.stringify(mcpConfig), { encoding: 'utf8', mode: 0o600 })
      tempFiles.push(mcpConfigFile)
    }
  } catch (err) {
    cleanupTempFiles()
    return Promise.reject(err instanceof Error ? err : new Error(String(err)))
  }
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--dangerously-skip-permissions',
    '--max-turns', '80',
    ...(sysPromptFile ? ['--append-system-prompt-file', sysPromptFile] : []),
    ...(mcpConfigFile ? ['--mcp-config', mcpConfigFile] : []),
    ...(model ? ['--model', model] : []),
    ...(resumeSessionId ? ['--resume', resumeSessionId, ...(forkSession ? ['--fork-session'] : [])] : [])
  ]
  const usage = createClaudeUsageState(model)
  const settlement = createClaudeSettlementState(config, usage)
  const bg = createClaudeBgState(events, usage, settlement)
  settlement.onBeforeFinish = (waitOutcome) => bg.exitBgWait(waitOutcome)
  const ctx: ClaudeTurnContext = {
    config,
    usage,
    settlement,
    bg,
    pendingEdits: new Map<string, ToolEditMeta>()
  }

  const runner = runCliJsonl({
    idleTimeoutMs,
    onTurnMonitorStart: events.onTurnMonitorStart,
    onStderr: () => events.onTurnActivity?.('stderr'),
    command: resolved.command,
    prefixArgs: resolved.prefixArgs,
    args,
    cwd: workdir,
    stdin: prompt,
    // API 预设连接覆盖：与 cc-switch 同机制（env 快照），但不写全局 settings.json；
    // 思考强度走同一 env 对象注入（effort 档 + 兼容老模型的预算），互不覆盖
    ...(connection || thinking
      ? {
          env: {
            ...(connection ? { ANTHROPIC_BASE_URL: connection.baseURL, ANTHROPIC_AUTH_TOKEN: connection.apiKey } : {}),
            ...(thinking ? claudeThinkingEnv(thinking, thinkingProtocol, model) : {})
          }
        }
      : {}),
    onLine: createClaudeLineHandler(ctx)
  })
  settlement.runner = runner
  onSpawn?.(runner, bg.completeBackgroundWait, settlement.detachDegraded)
  events.onLaunch?.({
    stop: () => (runner.isDetached() ? Promise.resolve({ ok: true }) : runner.kill()),
    detach: settlement.detachDegraded,
    completeBackgroundWait: bg.completeBackgroundWait
  })

  void runner.exited.then((exitInfo) => {
    cleanupTempFiles()
    if (!settlement.settled) {
      if (bg.bgTasks.size > 0) {
        // I06/I07：仍有未决后台任务时进程提前退出，绝不复用首段 result 伪造 ok:true 或发 final（保留用量）
        const exitErr = `claude 进程提前退出 (code=${exitInfo.code})，仍有 ${bg.bgTasks.size} 个后台任务结果未确认（${bg.bgLabels()}）${exitInfo.stderrTail ? ': ' + exitInfo.stderrTail.slice(0, 200) : ''}`
        if (usage.latestResult) usage.usagePending = true
        settlement.finish(false, usage.latestResult?.response ?? '', exitErr, { suppressFinal: true, waitOutcome: 'released' })
        return
      }
      if (usage.latestResult) {
        // 等待/收口路径：后台台账已全部清空且进程退出，用最后一段 result 收口（delegationText 含跨回调回合的全部主回复）
        usage.usagePending = true
        settlement.finish(usage.latestResult.ok, usage.latestResult.response, usage.latestResult.error)
        return
      }
      if (forkSession && !settlement.sessionId) settlement.sessionIdResolve('')
      settlement.finish(
        exitInfo.code === 0,
        '',
        `claude 退出 code=${exitInfo.code}${exitInfo.stderrTail ? ': ' + exitInfo.stderrTail.slice(0, 200) : ''}`
      )
    }
  })
  // init 30 秒没到也给个占位（后续 resume 用真实 id 或退化为新会话；fork 失败时留空不占位）
  setTimeout(() => settlement.sessionIdResolve(settlement.sessionId || (forkSession ? '' : `unknown_${Date.now()}`)), 30000).unref?.()
  return settlement.done.then(async (r) => ({ ...r, sessionId: r.ok ? ((await settlement.sessionIdReady) || r.sessionId) : '' }))
}
