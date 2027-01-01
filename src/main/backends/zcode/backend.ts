import fs from 'node:fs'
import { resolveBackendCwd, type JsonObject } from '../cli-common'
import type { AgentBackend } from '../types'
import {
  buildModelSelectionFromCliConfig as buildModelSelection,
  ensureZcodeCliConfig as ensureCliConfig,
  ensureZcodeCliProviderConfig as ensureProviderConfig,
  findZcodeBundle as findBundle,
  modelLevelAdjustment,
  resolveNodeRuntime as resolveNode,
  zcodeProviderRuntimeEnv
} from '../zcode-config'
import { zcodeRecord, zcodeString } from '../zcode-protocol'
import { ZcodeConnection } from '../zcode-transport'
import { createZcodeBgState } from './background'
import { queryZcodeBackgroundTask } from './bg-query'
import { attachBgWaitController } from './bg-wait'
import { startCallbackTurn } from './callback-turn'
import { createCompactOfflineSession } from './compact'
import { setModelWithLevelFallback } from './config'
import { attachZcodeMessageHandler } from './events'
import { createZcodeMonitorState } from './monitor'
import { createZcodeSession } from './session'
import { detachDegraded, finalizeLogicalTurn, handleTurnEnd } from './turn-end'
import { createZcodeTurnState } from './turn-state'
import type { ZcodeTurnConfig, ZcodeTurnContext } from './types'
import { createZcodeContextState } from './usage'

const asString = zcodeString

export function createZcodeBackend(getPaths: () => { nodePath: string; zcodePath: string }): AgentBackend {
  const compactOfflineSession = createCompactOfflineSession(getPaths)

  return {
    id: 'zcode',
    label: 'ZCode (GLM)',
    thinkingSwitchMode: 'per-turn',
    systemPromptMode: 'fallback',
    delegationTransport: 'mcp',
    // resumeSessionId 走 session/resume（startDshAcpSession 同名参数表之外唯一的服务器端
    // 恢复入口）：对全新 app-server 连接请求恢复既有会话，跨进程生效
    supportsResume: true,
    // forkFromSessionId 走 session/resume → session/fork → session/close → session/resume(mcpServers)
    supportsFork: true,
    // 会话内原生上下文压缩：活会话走 BackendSession.compact，无活会话走 compactSession
    supportsCompact: true,
    compactSession: compactOfflineSession,
    async probe() {
      const { zcodePath, nodePath } = getPaths()
      const bundle = findBundle(zcodePath || undefined)
      if (!bundle) return { ok: false, detail: '找不到 zcode.cjs（可在设置里手动指定路径）' }
      const provider = ensureProviderConfig(bundle)
      if (!provider.ok) return { ok: false, detail: `${provider.detail}（ZCode 桌面端刚更新过的话重启一次 agentdeck 再试）` }
      const node = resolveNode(nodePath || undefined)
      const nodeNote =
        node.source === 'fallback-electron'
          ? '⚠ 未找到系统 Node（zcode 需要 Node ≥ 22.5），将退回内置运行时，可能失败'
          : `node: ${node.path}`
      const cfg = ensureCliConfig()
      if (!cfg.ok) return { ok: false, detail: `${cfg.detail} · ${nodeNote}` }
      return { ok: node.source !== 'fallback-electron', detail: `${bundle} · ${provider.detail} · ${cfg.detail} · ${nodeNote}` }
    },
    async start({ prompt, workdir, mode, model, thinking, thinkingProtocol, connection, mcpEndpoint, events: rawEvents, resumeSessionId, forkFromSessionId, taskId, turn }) {
      const { nodePath, zcodePath } = getPaths()
      const bundle = findBundle(zcodePath || undefined)
      if (!bundle) throw new Error('找不到 zcode.cjs')
      const provider = ensureProviderConfig(bundle)
      if (!provider.ok) throw new Error(provider.detail)
      const cfgCheck = ensureCliConfig()
      if (!cfgCheck.ok) throw new Error(cfgCheck.detail)

      const cwd = resolveBackendCwd(workdir)
      if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`工作目录不存在或不是目录：${cwd}`)
      const node = resolveNode(nodePath || undefined)
      // 模型解析（预设连接此时 upsert 进 v2 注册表）必须先于 spawn：app-server 启动时
      // 加载注册表快照，拉起后再写文件它看不到（setModel 报 provider-not-found）
      const modelSelection = model?.trim() ? buildModelSelection(model, connection, thinking, bundle, thinkingProtocol) : null
      // 内置 provider 目录显式指向本地最新一份：裸启动的 CLI 自行推导会卡在旧版本，新模型在注册表里不存在
      const conn = new ZcodeConnection(node.path, bundle, cwd, zcodeProviderRuntimeEnv(bundle), taskId)

      const config: ZcodeTurnConfig = {
        prompt,
        workdir,
        mode,
        model,
        thinking,
        thinkingProtocol,
        connection,
        mcpEndpoint,
        rawEvents,
        resumeSessionId,
        forkFromSessionId,
        turn,
        bundle,
        cwd,
        modelSelection,
        conn
      }
      const monitor = createZcodeMonitorState(() => turnState.channel())
      const turnState = createZcodeTurnState(rawEvents, resumeSessionId, forkFromSessionId, turn, monitor)
      const context = createZcodeContextState({
        model,
        bundle,
        initialThinking: thinking,
        getChannel: () => turnState.channel()
      })
      const ctx: ZcodeTurnContext = {
        config,
        monitor,
        turn: turnState,
        context,
        bg: undefined as unknown as ZcodeTurnContext['bg'],
        finalizeLogicalTurn: (ended, opts) => finalizeLogicalTurn(ctx, ended, opts),
        handleTurnEnd: (r, opts, turnId) => handleTurnEnd(ctx, r, opts, turnId),
        startCallbackTurn: () => startCallbackTurn(ctx),
        attachBgWaitController: () => attachBgWaitController(ctx),
        queryZcodeBackgroundTask: (taskId, signal) => queryZcodeBackgroundTask(conn, turnState.sessionIdHolder, ctx.bg, taskId, signal),
        detachDegraded: (reason) => detachDegraded(ctx, reason),
        // 真实实现由 attachZcodeMessageHandler 装配（连接级许可闸门在那里创建）
        revokeOpenPermissions: () => {}
      }
      const bg = createZcodeBgState(conn, turnState, monitor, {
        finalizeLogicalTurn: ctx.finalizeLogicalTurn,
        attachBgWaitController: ctx.attachBgWaitController
      })
      ctx.bg = bg

      attachZcodeMessageHandler(ctx)

      // 启动即注册硬停句柄：session/create 等握手请求挂死时（进程半死/连接无响应），
      // 调用方在 start 返回前也有手段杀掉进程，不会永久占住任务与并发槽。
      // completeBackgroundWait 同柄注册：等待态里 UI 可一键跳过后台等待
      // （runner.completeBackgroundWait → kernel.launchHandleOf；BackendSession 上另有同名出口）
      rawEvents.onLaunch?.({ stop: () => conn.kill(), detach: ctx.detachDegraded, completeBackgroundWait: bg.completeBackgroundWait })
      turnState.emit({ kind: 'status', text: 'starting app-server' })
      // 会话级隔离 MCP（ZCode 协议原生支持 type:'http' + isolation:'session' + alwaysLoad:true，零污染全局配置）
      const mcpServers = mcpEndpoint
        ? [{
            name: mcpEndpoint.serverName,
            type: 'http' as const,
            url: mcpEndpoint.url,
            headers: [{ name: 'Authorization', value: `Bearer ${mcpEndpoint.token}` }],
            isolation: 'session' as const,
            alwaysLoad: true
          }]
        : undefined
      const resumedId = (result: JsonObject, expected: string) => {
        const ids = [zcodeRecord(result.session).sessionId, result.sessionId]
        if (ids.some(id => id !== undefined && id !== expected)) throw new Error('ZCode 恢复返回的会话 ID 不匹配')
        return expected
      }
      let sessionId = ''
      let sending = false
      try {
        if (resumeSessionId) {
          const resumed = await conn.request<JsonObject>('session/resume', {
            sessionId: resumeSessionId,
            workspace: { workspaceKey: cwd, workspacePath: cwd },
            ...(mcpServers ? { mcpServers } : {})
          })
          sessionId = resumedId(resumed, resumeSessionId)
        } else if (forkFromSessionId) {
          const source = await conn.request<JsonObject>('session/resume', {
            sessionId: forkFromSessionId,
            workspace: { workspaceKey: cwd, workspacePath: cwd }
          })
          resumedId(source, forkFromSessionId)
          const forked = await conn.request<JsonObject>('session/fork', {
            sessionId: forkFromSessionId
          })
          const forkedId = asString(forked.forkedSessionId)
          if (!forkedId || forkedId === forkFromSessionId) {
            throw new Error('zcode session/fork 未返回新会话 ID')
          }
          // zcode.cjs 内部 fork 运行时不继承调用方 mcpServers：先关闭内存句柄，再以本单独立 mcpServers 重新 resume 挂载
          try { await conn.request('session/close', { sessionId: forkFromSessionId }) } catch {}
          try { await conn.request('session/close', { sessionId: forkedId }) } catch {}
          const mounted = await conn.request<JsonObject>('session/resume', {
            sessionId: forkedId,
            workspace: { workspaceKey: cwd, workspacePath: cwd },
            ...(mcpServers ? { mcpServers } : {})
          })
          sessionId = resumedId(mounted, forkedId)
        } else {
          const created = await conn.request<JsonObject>('session/create', {
            workspace: { workspaceKey: cwd, workspacePath: cwd },
            mode: mode || 'yolo',
            ...(mcpServers ? { mcpServers } : {})
          })
          sessionId = asString(zcodeRecord(created.session).sessionId)
        }
        // 新协议：模型一律经 session/setModel 设置（create 的 model 参数执行期带不住
        // options，reasoning 模型会报 "Reasoning level is required"；setModel 是
        // 官方 schema 里唯一带 options 的入口）。resume 无条件设置（钉选或目录默认）：
        // 旧协议会话的历史模型（内联注册表时代的 zai/*）在新注册表里不可解析，resume
        // 后会话无可用模型，回合在 model_creation 阶段报 CONFIGURATION_ERROR
        // "Select a model before continuing"——等价于旧 runtimeModel 每次 resume 重传。
        // create 不带模型时服务端自选默认（实测可用），仅钉选时设置
        context.selection = (resumeSessionId || forkFromSessionId) ? (modelSelection ?? buildModelSelection(undefined, undefined, undefined, bundle)) : modelSelection
        if (context.selection) {
          const level = await setModelWithLevelFallback(conn, sessionId, context.selection, thinking)
          turnState.emit({ kind: 'status', text: `模型已设置: ${context.selection.providerId}/${context.selection.modelId}` })
          const adjustment = modelLevelAdjustment(context.selection, thinking, level)
          if (adjustment) turnState.emit({ kind: 'status', text: adjustment })
        }
        if (!sessionId) throw new Error('会话创建/resume 未返回 sessionId')
        turnState.sessionIdHolder.value = sessionId
        turnState.channel()?.onSessionId?.(sessionId)
        await conn.request('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous' })
        turnState.currentText = ''
        turnState.lastSegment = ''
        turnState.lastTurnEnd = null
        turnState.lastTurnError = ''
        turnState.textOverflowed = false
        context.resetContextTurnState()
        bg.resetBgStartHints()
        turnState.turnActive = true
        turnState.turnInFlight = true
        turnState.logicalOpen = true
        bg.lastBgTerminalAt = 0
        bg.bgGraceTurnId = ''
        turnState.delegationScanAccum = ''
        bg.bgLedger.clear()
        turnState.openingResumed = false
        sending = true
        await conn.request('session/send', { sessionId, content: prompt })
      } catch (error) {
        await conn.kill().catch(() => {})
        if (!sending && error instanceof Error) throw Object.assign(error, { delivery: 'not_sent' })
        throw error
      }

      return createZcodeSession(ctx, sessionId)
    }
  }
}
