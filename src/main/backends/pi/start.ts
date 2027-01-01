import type { BackendSession, BackendSessionEvents, BackendTurnResult } from '../types'
import { resolveBackendCwd } from '../cli-common'
import { bindTurn } from '../types'
import { bindPermissionConnection } from '../permission-connection'
import { resolvePi } from './locator'
import { piThinkingLevel } from './thinking'
import { PiRpcConnection } from './rpc'
import { createTempFiles, cleanupFiles } from './temp-files'
import { touchTurn, stopActiveOrProcess, attachPiExitHandler } from './settlement'
import { createPiEventHandler } from './events'
import { createPiExecuteTurn, type PiExecuteTurn } from './run-turn'
import { performPiHandshake } from './handshake'
import { closePiSession, buildPiSession } from './session'
import type { PiSessionScope, PiStartInput } from './types'

/** 启动常驻 RPC 会话并派发首回合：准备注入文件与进程 → 安装回调 → 握手 → 首回合 → 返回会话（原 start 编排提升） */
export async function startPiSession(rawEvents: BackendSessionEvents, workdir: string, input: PiStartInput): Promise<BackendSession> {
  const resolved = resolvePi()
  if (!resolved) throw new Error('PATH 或默认安装路径上找不到 pi')

  const dir = resolveBackendCwd(workdir)
  const isForkStart = !input.resumeSessionId && !!input.forkFromSessionId
  const { sysFile, extFile, ext, tempFiles } = createTempFiles({
    systemPrompt: input.systemPrompt,
    mcpEndpoint: input.mcpEndpoint,
    extraMcpServers: input.extraMcpServers,
    connection: input.connection,
    model: input.model
  })

  const args = [
    '--mode', 'rpc',
    ...(sysFile ? ['--append-system-prompt', sysFile] : []),
    ...(extFile ? ['--extension', extFile] : []),
    ...(ext?.providerArg && ext?.modelArg
      ? ['--provider', ext.providerArg, '--model', ext.modelArg]
      : input.model?.trim()
        ? ['--model', input.model.trim()]
        : []),
    ...(input.thinking ? ['--thinking', piThinkingLevel(input.thinking, input.thinkingProtocol)] : []),
    ...(input.resumeSessionId
      ? ['--session', input.resumeSessionId]
      : input.forkFromSessionId
        ? ['--fork', input.forkFromSessionId]
        : [])
  ]

  let conn: PiRpcConnection
  try {
    conn = new PiRpcConnection(resolved.command, resolved.prefixArgs, args, dir, input.taskId)
  } catch (err) {
    cleanupFiles(tempFiles)
    throw err
  }

  const scope: PiSessionScope = {
    closed: false,
    handshook: false,
    firstTurnStarted: false,
    stopRequestedBeforeTurn: false,
    resolvedSessionId: '',
    activeModel: input.model?.trim() || '',
    activeProvider: ext?.providerArg ?? '',
    knownContextWindow: undefined,
    lastContextTokens: undefined,
    compactionRevision: 0,
    lastTurnEvents: bindTurn(rawEvents, input.turn),
    compactInFlight: false,
    compactObserver: undefined,
    supportsAgentSettled: false,
    activeTurn: null,
    turnChain: Promise.resolve(),
    // 连接级许可闸门：extension_ui 提问卡的唯一回包通道（按 conn 弱引用绑定，connectionId 会话内稳定）
    permission: bindPermissionConnection(conn),
    pendingDialogs: new Map()
  }
  const ctx = { input, rawEvents, conn, tempFiles, scope }

  conn.onWireActivity = () => {
    touchTurn(ctx.scope.activeTurn)
  }

  conn.onEvent = createPiEventHandler(ctx)

  attachPiExitHandler(ctx)

  rawEvents.onLaunch?.({ stop: () => stopActiveOrProcess(ctx) })

  // ---- 启动握手：get_state ----
  try {
    await performPiHandshake(ctx, isForkStart)
  } catch (err) {
    await closePiSession(ctx).catch(() => {})
    throw err
  }

  const executeTurn: PiExecuteTurn = createPiExecuteTurn(ctx)

  let first: BackendTurnResult
  try {
    first = await executeTurn(input.prompt, input.turn, undefined, false)
  } catch (err) {
    await closePiSession(ctx).catch(() => {})
    throw err
  }
  if (!first.ok) {
    await closePiSession(ctx).catch(() => {})
    throw new Error(first.error || 'Pi 回合失败')
  }

  return buildPiSession(ctx, executeTurn)
}
