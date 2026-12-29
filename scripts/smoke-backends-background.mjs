// 四个 CLI 后端（claude / agy / codex / opencode-server）后台任务治理的综合离线冒烟：
// 零网络、零真实 API，用临时目录假 CLI 垫片（与 npm 全局安装一致的 .cmd / bin 布局）覆盖：
// 1. Claude Bash 后台回调：首 result("STARTED") 不早断 → 等待期心跳 + onBackgroundWait →
//    回调回合第 2 个 result("CALLBACK_DONE") 收口，<delegate> 标记保留在 delegationText。
// 2. Claude Subagent 背靠背双 result：子代理文本（parent_tool_use_id）不混入主回复流；取最后一段 result。
// 3. Claude 孤儿后台静默超时自动收尾（AGENTDECK_BG_STALE_CAP_MS）+ 手动逃生舱 completeBackgroundWait()。
// 4. Claude 普通无后台任务回合：唯一 result 即刻收尾（零回归，usage 与旧形状逐字段一致）。
// 5. Agy 后台子代理 + schedule + 异步 run_command + 队头阻塞旁路穿透：subagent 步骤映射工具事件、
//    短 idleTimeoutMs（400ms）不被误杀（心跳 + runner.touchIdle() 续命）、system_message 唤醒收尾；
//    逃生舱无损收尾；run_command 真实 ACTIVE 队头阻塞时只读穿透 transcript.jsonl（实时补播、日志活性感知、
//    stdout 解阻零重复、孤儿静默超时自动脱困、--resume 历史隔离与 transcript_full.jsonl 截断恢复）。
// 6. Codex collab_agent_tool_call 与 sleep：tool started/result 正确配对发射。
// 7. OpenCode Server 工具运行期间的过渡 session.idle：不提前 finish，工具归还后才收口。
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'

const root = path.resolve(import.meta.dirname, '..')
const bundle = async (entry, outfile) => {
  await build({
    entryPoints: [path.join(root, entry)],
    outfile: path.join(root, 'out', outfile),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent'
  })
}
await bundle('src/main/backends/claude.ts', 'smoke-bg-claude.cjs')
await bundle('src/main/backends/agy.ts', 'smoke-bg-agy.cjs')
await bundle('src/main/backends/codex.ts', 'smoke-bg-codex.cjs')
await bundle('src/main/backends/opencode-server.ts', 'smoke-bg-opencode-server.cjs')

const { createClaudeBackend } = await import(pathToFileURL(path.join(root, 'out', 'smoke-bg-claude.cjs')).href)
const { createAgyBackend } = await import(pathToFileURL(path.join(root, 'out', 'smoke-bg-agy.cjs')).href)
const { createCodexBackend } = await import(pathToFileURL(path.join(root, 'out', 'smoke-bg-codex.cjs')).href)
const { createOpencodeServerBackend } = await import(pathToFileURL(path.join(root, 'out', 'smoke-bg-opencode-server.cjs')).href)

let failures = 0
const ok = (cond, label) => {
  console.log(`  ${cond ? '✓' : '✗'} ${label}`)
  if (!cond) failures++
}

const withTimeout = (promise, ms, label) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} 超时（${ms}ms 未收口）`)), ms))
  ])

const isPidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (err) { return err && err.code === 'EPERM' }
}

// ---- 假 CLI 垫片：按 stdin 提示词内容路由到对应脚本场景 ----
// 注意：内层脚本字符串不使用反引号，且 \n 全部写成 \\n。
const fakeClaudeJs = [
  'const fs = require("node:fs")',
  'const chunks = []',
  'process.stdin.setEncoding("utf8")',
  'process.stdin.on("data", (c) => chunks.push(c))',
  'process.stdin.on("end", () => {',
  '  const prompt = chunks.join("")',
  '  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n")',
  '  if (prompt.startsWith("BG_BASH")) {',
  '    emit({ type: "system", subtype: "init", session_id: "ses_bg_bash_1", claude_code_version: "2.1.286", model: "fake-model" })',
  '    emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "启动后台构建 <delegate to=\\"Codex\\">请继续</delegate>" }] } })',
  '    emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: { command: "npm run build", run_in_background: true } }] } })',
  '    emit({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "tu-1", content: "Background task started" }] } })',
  '    emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "bg-1", task_type: "local_bash", description: "npm run build" }] })',
  '    emit({ type: "system", subtype: "task_started", task_id: "bg-1", tool_use_id: "tu-1", description: "npm run build", is_backgrounded: true, task_type: "local_bash" })',
  '    emit({ type: "result", result: "STARTED", is_error: false, duration_ms: 120, num_turns: 1, total_cost_usd: 0.01, usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 6 } })',
  '    setTimeout(() => {',
  '      emit({ type: "system", subtype: "background_tasks_changed", tasks: [] })',
  '      emit({ type: "system", subtype: "task_updated", task_id: "bg-1", patch: { status: "completed" } })',
  '      emit({ type: "system", subtype: "task_notification", task_id: "bg-1", tool_use_id: "tu-1", status: "completed" })',
  '      emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "CALLBACK_DONE" }] } })',
  '      emit({ type: "result", result: "CALLBACK_DONE", is_error: false, duration_ms: 300, num_turns: 2, total_cost_usd: 0.02, usage: { input_tokens: 200, output_tokens: 20, cache_read_input_tokens: 7, cache_creation_input_tokens: 8 } })',
  '      process.exit(0)',
  '    }, 150)',
  '    return',
  '  }',
  '  if (prompt.startsWith("BG_ACTIVE_PROGRESS")) {',
  '    emit({ type: "system", subtype: "init", session_id: "ses_bg_prog", claude_code_version: "2.1.286", model: "fake-model" })',
  '    emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "RUNNING" }] } })',
  '    emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "bg-p", task_type: "local_bash", description: "long build" }] })',
  '    emit({ type: "result", result: "RUNNING", is_error: false, duration_ms: 40, num_turns: 1, total_cost_usd: 0.004, usage: { input_tokens: 10, output_tokens: 2 } })',
  '    let ticks = 0',
  '    const iv = setInterval(() => {',
  '      ticks++',
  '      emit({ type: "system", subtype: "task_updated", task_id: "bg-p", patch: { output: "step " + ticks } })',
  '      if (ticks >= 4) {',
  '        clearInterval(iv)',
  '        emit({ type: "system", subtype: "background_tasks_changed", tasks: [] })',
  '        emit({ type: "system", subtype: "task_notification", task_id: "bg-p", status: "completed" })',
  '        emit({ type: "result", result: "LONG_BUILD_OK", is_error: false, duration_ms: 500, num_turns: 2, total_cost_usd: 0.008, usage: { input_tokens: 20, output_tokens: 4 } })',
  '        process.exit(0)',
  '      }',
  '    }, 120)',
  '    return',
  '  }',
  '  if (prompt.startsWith("BG_SUBAGENT")) {',
  '    emit({ type: "system", subtype: "init", session_id: "ses_bg_agent_1", claude_code_version: "2.1.286", model: "fake-model" })',
  '    emit({ type: "assistant", parent_tool_use_id: "tu-agent-1", message: { content: [{ type: "text", text: "SUBAGENT_NOISE 这段属于子代理内部发言" }] } })',
  '    emit({ type: "assistant", parent_tool_use_id: "tu-agent-1", message: { content: [{ type: "tool_use", id: "sub-tool-1", name: "Read", input: { file_path: "src/x.ts" } }] } })',
  '    emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "主回复 <delegate to=\\"ZCode\\">请接手</delegate>" }] } })',
  '    emit({ type: "system", subtype: "task_started", task_id: "bg-2", tool_use_id: "tu-agent-1", description: "审查子代理", is_backgrounded: true, task_type: "local_agent" })',
  '    emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "bg-2", task_type: "local_agent", description: "审查子代理" }] })',
  '    emit({ type: "result", result: "STARTED", is_error: false, duration_ms: 80, num_turns: 1, total_cost_usd: 0.01, usage: { input_tokens: 11, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })',
  '    emit({ type: "system", subtype: "task_notification", task_id: "bg-2", tool_use_id: "tu-agent-1", status: "completed" })',
  '    emit({ type: "system", subtype: "background_tasks_changed", tasks: [] })',
  '    emit({ type: "result", result: "FINAL_FROM_CALLBACK", is_error: false, duration_ms: 200, num_turns: 3, total_cost_usd: 0.03, usage: { input_tokens: 22, output_tokens: 2, cache_read_input_tokens: 1, cache_creation_input_tokens: 1 } })',
  '    process.exit(0)',
  '    return',
  '  }',
  '  if (prompt.startsWith("BG_STALE") || prompt.startsWith("BG_ESCAPE")) {',
  '    if (process.env.AGENTDECK_SMOKE_PID_FILE) fs.writeFileSync(process.env.AGENTDECK_SMOKE_PID_FILE, String(process.pid), "utf8")',
  '    const reply = prompt.startsWith("BG_STALE") ? "STALE_REPLY" : "ESCAPE_REPLY"',
  '    emit({ type: "system", subtype: "init", session_id: "ses_bg_" + reply.toLowerCase(), claude_code_version: "2.1.286", model: "fake-model" })',
  '    emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: reply }] } })',
  '    emit({ type: "system", subtype: "task_started", task_id: "bg-orphan", tool_use_id: "tu-orphan", description: "永不完成的孤儿后台任务", is_backgrounded: true, task_type: "local_bash" })',
  '    emit({ type: "result", result: reply, is_error: false, duration_ms: 60, num_turns: 1, total_cost_usd: 0.005, usage: { input_tokens: 9, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })',
  '    setTimeout(() => process.exit(0), 30000)',
  '    return',
  '  }',
  '  // PLAIN：普通无后台任务回合',
  '  emit({ type: "system", subtype: "init", session_id: "ses_plain_1", claude_code_version: "2.1.286", model: "fake-model" })',
  '  emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "PLAIN_OK" }] } })',
  '  emit({ type: "result", result: "PLAIN_OK", is_error: false, duration_ms: 40, num_turns: 1, total_cost_usd: 0.002, usage: { input_tokens: 50, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } })',
  '  process.exit(0)',
  '})'
].join('\n')

const fakeCodexJs = [
  'const chunks = []',
  'process.stdin.setEncoding("utf8")',
  'process.stdin.on("data", (c) => chunks.push(c))',
  'process.stdin.on("end", () => {',
  '  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n")',
  '  emit({ type: "thread.started", thread_id: "thr_bg_1" })',
  '  emit({ type: "item.started", item: { id: "c1", type: "collab_agent_tool_call", tool: "reviewer", arguments: "{\\"goal\\":\\"review diff\\"}" } })',
  '  emit({ type: "item.completed", item: { id: "c1", type: "collab_agent_tool_call", tool: "reviewer", status: "completed" } })',
  '  emit({ type: "item.started", item: { id: "s1", type: "sleep", duration_ms: 5 } })',
  '  emit({ type: "item.completed", item: { id: "s1", type: "sleep", status: "completed" } })',
  '  emit({ type: "item.completed", item: { type: "agent_message", text: "CODEX_BG_OK" } })',
  '  emit({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } })',
  '  process.exit(0)',
  '})'
].join('\n')

const fakeAgyJs = [
  'const fs = require("node:fs")',
  'const path = require("node:path")',
  'const chunks = []',
  'process.stdin.setEncoding("utf8")',
  'process.stdin.on("data", (c) => chunks.push(c))',
  'process.stdin.on("end", () => {',
  '  let content = ""',
  '  try {',
  '    const line = chunks.join("").trim().split(/\\r?\\n/).filter(Boolean)[0] || ""',
  '    const msg = JSON.parse(line)',
  '    content = msg && msg.message && typeof msg.message.content === "string" ? msg.message.content : ""',
  '  } catch {}',
  '  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n")',
  '  const su = (s) => emit({ event: "step_update", step_update: s })',
  '  const brainDir = process.env.AGENTDECK_AGY_BRAIN_DIR || ""',
  '  const appendTranscript = (convId, row, full = false) => {',
  '    const logsDir = path.join(brainDir, convId, ".system_generated", "logs")',
  '    fs.mkdirSync(logsDir, { recursive: true })',
  '    fs.appendFileSync(path.join(logsDir, full ? "transcript_full.jsonl" : "transcript.jsonl"), JSON.stringify(row) + "\\n", "utf8")',
  '  }',
  '  const writeBgLog = (convId, shortId, text, append = false) => {',
  '    const tasksDir = path.join(brainDir, convId, ".system_generated", "tasks")',
  '    fs.mkdirSync(tasksDir, { recursive: true })',
  '    const fp = path.join(tasksDir, shortId + ".log")',
  '    if (append) fs.appendFileSync(fp, text, "utf8")',
  '    else fs.writeFileSync(fp, text, "utf8")',
  '  }',
  '  if (content.startsWith("AGY_HOL_UNBLOCK")) {',
  '    const cid = "conv_hol_ok"',
  '    emit({ event: "init", conversation_id: cid, init: { model: "gemini-fake" } })',
  '    su({ conversation_id: cid, step_index: 10, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { toolSummary: "Deploy feed", CommandLine: "node scripts/deploy-feed.mjs" } } })',
  '    setTimeout(() => {',
  '      writeBgLog(cid, "task-10", "uploading 1/5\\n")',
  '      appendTranscript(cid, { step_index: 10, source: "MODEL", type: "GENERIC", status: "RUNNING", created_at: new Date().toISOString(), content: "Tool is running as a background task with task id: " + cid + "/task-10\\nTask Description: Deploy feed" })',
  '      appendTranscript(cid, { step_index: 11, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date().toISOString(), input_tokens: 40, output_tokens: 10, content: "正在部署热更产物" })',
  '    }, 20)',
  '    setTimeout(() => {',
  '      writeBgLog(cid, "task-10", "uploading 5/5 done\\n", true)',
  '    }, 180)',
  '    setTimeout(() => {',
  '      appendTranscript(cid, { step_index: 12, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: new Date().toISOString(), content: "[Message] sender=" + cid + "/task-10 content=Task id \\"" + cid + "/task-10\\" finished with result: ok" })',
  '      su({ conversation_id: cid, step_index: 10, state: "DONE", step_type: "tool", duration_seconds: 0.35, tool_info: { name: "run_command", parameters: { toolSummary: "Deploy feed" }, output: "Command exited with code 0." } })',
  '      su({ conversation_id: cid, step_index: 11, state: "ACTIVE", step_type: "agent_response", text_delta: "正在部署热更产物" })',
  '      su({ conversation_id: cid, step_index: 11, state: "DONE", step_type: "agent_response", usage: { input_tokens: 40, output_tokens: 10, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 50 } })',
  '      su({ conversation_id: cid, step_index: 12, state: "DONE", step_type: "system_message", text_delta: "done" })',
  '      su({ conversation_id: cid, step_index: 13, state: "ACTIVE", step_type: "agent_response", text_delta: "部署完成" })',
  '      su({ conversation_id: cid, step_index: 13, state: "DONE", step_type: "agent_response", usage: { input_tokens: 30, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 35 } })',
  '      emit({ event: "result", result: { conversation_id: cid, status: "SUCCESS", response: "部署完成", duration_seconds: 0.4, num_turns: 2 } })',
  '      process.exit(0)',
  '    }, 360)',
  '    return',
  '  }',
  '  if (content.startsWith("AGY_HOL_ORPHAN_")) {',
  '    if (process.env.AGENTDECK_SMOKE_PID_FILE) fs.writeFileSync(process.env.AGENTDECK_SMOKE_PID_FILE, String(process.pid), "utf8")',
  '    const cid = content.startsWith("AGY_HOL_ORPHAN_ESC") ? "conv_hol_esc" : "conv_hol_stale"',
  '    emit({ event: "init", conversation_id: cid, init: { model: "gemini-fake" } })',
  '    su({ conversation_id: cid, step_index: 11, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { toolSummary: "Broken ssh grep", CommandLine: "ssh host grep -E channel" } } })',
  '    setTimeout(() => {',
  '      writeBgLog(cid, "task-11", "bash: line 1: name: command not found\\n")',
  '      appendTranscript(cid, { step_index: 11, source: "MODEL", type: "GENERIC", status: "RUNNING", created_at: new Date().toISOString(), content: "Tool is running as a background task with task id: " + cid + "/task-11\\nTask Description: Broken ssh grep" })',
  '      appendTranscript(cid, { step_index: 12, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date().toISOString(), input_tokens: 20, output_tokens: 5, tool_calls: [{ name: "run_command", args: { toolSummary: "Real ship", CommandLine: "npm run ship" } }] })',
  '      appendTranscript(cid, { step_index: 13, source: "MODEL", type: "GENERIC", status: "DONE", exit_code: 0, created_at: new Date().toISOString(), content: "Command exited with code 0.\\nSHIPPED_OK" })',
  '      appendTranscript(cid, { step_index: 14, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date().toISOString(), input_tokens: 100, output_tokens: 20, content: "v0.35.0 全流程发包已完成上线" })',
  '    }, 20)',
  '    setTimeout(() => process.exit(0), 30000)',
  '    return',
  '  }',
  '  if (content.startsWith("AGY_HOL_RESUME_TRUNC")) {',
  '    const cid = "conv_hol_res"',
  '    emit({ event: "init", conversation_id: cid, init: { model: "gemini-fake" } })',
  '    su({ conversation_id: cid, step_index: 21, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { toolSummary: "Hung resume cmd" } } })',
  '    setTimeout(() => {',
  '      writeBgLog(cid, "task-21", "stuck\\n")',
  '      appendTranscript(cid, { step_index: 21, source: "MODEL", type: "GENERIC", status: "RUNNING", created_at: new Date().toISOString(), content: "Tool is running as a background task with task id: " + cid + "/task-21\\nTask Description: Hung resume cmd" })',
  '      appendTranscript(cid, { step_index: 22, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date().toISOString(), input_tokens: 50, output_tokens: 15, content: "截断预览…", truncated_fields: ["content"] })',
  '      appendTranscript(cid, { step_index: 22, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date().toISOString(), input_tokens: 50, output_tokens: 15, content: "完整未截断的新回合最终交付报告_FULL_BODY" }, true)',
  '    }, 20)',
  '    setInterval(() => {}, 1000)',
  '    return',
  '  }',
  '  if (content.startsWith("AGY_BG")) {',
  '    emit({ event: "init", conversation_id: "conv_bg_1", init: { model: "gemini-fake" } })',
  '    su({ conversation_id: "conv_bg_1", step_index: 2, state: "ACTIVE", step_type: "subagent", tool_name: "invoke_subagent", tool_info: { name: "invoke_subagent", parameters: { Role: "Tester" } } })',
  '    su({ conversation_id: "conv_bg_1", step_index: 2, state: "DONE", step_type: "subagent", duration_seconds: 0.5, tool_info: { name: "invoke_subagent", parameters: { Role: "Tester" }, output: "subagent launched" } })',
  '    su({ conversation_id: "conv_bg_1", step_index: 3, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { toolSummary: "Dev server startup", CommandLine: "npm run dev" } } })',
  '    su({ conversation_id: "conv_bg_1", step_index: 3, state: "DONE", step_type: "tool", duration_seconds: 0.1, tool_info: { name: "run_command", parameters: { toolSummary: "Dev server startup", CommandLine: "npm run dev" }, output: "running in background task with task id bg-77" } })',
  '    su({ conversation_id: "conv_bg_1", step_index: 4, state: "ACTIVE", step_type: "tool", tool_name: "schedule", tool_info: { name: "schedule", parameters: { name: "refresh-cache" } } })',
  '    su({ conversation_id: "conv_bg_1", step_index: 4, state: "DONE", step_type: "tool", duration_seconds: 0.05, tool_info: { name: "schedule", parameters: { name: "refresh-cache" }, output: "scheduled" } })',
  '    su({ conversation_id: "conv_bg_1", step_index: 5, state: "ACTIVE", step_type: "agent_response", text_delta: "后台已启动 " })',
  '    su({ conversation_id: "conv_bg_1", step_index: 5, state: "DONE", step_type: "agent_response", usage: { input_tokens: 100, output_tokens: 10, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 110 } })',
  '    setTimeout(() => {',
  '      su({ conversation_id: "conv_bg_1", step_index: 6, state: "ACTIVE", step_type: "system_message", text_delta: "subagent 回调已到达" })',
  '      su({ conversation_id: "conv_bg_1", step_index: 6, state: "DONE", step_type: "system_message", text_delta: "subagent 回调已到达" })',
  '      su({ conversation_id: "conv_bg_1", step_index: 7, state: "ACTIVE", step_type: "agent_response", text_delta: "收到第 1 个回调，继续等其余 2 个" })',
  '      su({ conversation_id: "conv_bg_1", step_index: 7, state: "DONE", step_type: "agent_response", usage: { input_tokens: 50, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 55 } })',
  '      setTimeout(() => {',
  '        su({ conversation_id: "conv_bg_1", step_index: 8, state: "DONE", step_type: "system_message", text_delta: "其余回调全部到达" })',
  '        emit({ event: "result", result: { conversation_id: "conv_bg_1", status: "SUCCESS", response: "AGY_BG_DONE", duration_seconds: 1.0, num_turns: 2, usage: { input_tokens: 150, output_tokens: 15, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 165 } } })',
  '        process.exit(0)',
  '      }, 150)',
  '    }, 600)',
  '    return',
  '  }',
  '  if (content.startsWith("AGY_ESCAPE")) {',
  '    emit({ event: "init", conversation_id: "conv_bg_esc", init: { model: "gemini-fake" } })',
  '    su({ conversation_id: "conv_bg_esc", step_index: 2, state: "ACTIVE", step_type: "subagent", tool_name: "invoke_subagent", tool_info: { name: "invoke_subagent", parameters: { Role: "Escalator" } } })',
  '    su({ conversation_id: "conv_bg_esc", step_index: 2, state: "DONE", step_type: "subagent", duration_seconds: 0.2, tool_info: { name: "invoke_subagent", parameters: { Role: "Escalator" }, output: "launched" } })',
  '    su({ conversation_id: "conv_bg_esc", step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: "部分回复，后台未完" })',
  '    su({ conversation_id: "conv_bg_esc", step_index: 3, state: "DONE", step_type: "agent_response", usage: { input_tokens: 20, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 22 } })',
  '    setInterval(() => {}, 1000)',
  '    return',
  '  }',
  '  emit({ event: "init", conversation_id: "conv_plain", init: { model: "gemini-fake" } })',
  '  emit({ event: "result", result: { conversation_id: "conv_plain", status: "SUCCESS", response: "AGY_PLAIN_OK", duration_seconds: 0.1, num_turns: 1, usage: { input_tokens: 5, output_tokens: 1, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 6 } } })',
  '  process.exit(0)',
  '})'
].join('\n')

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-bg-smoke-'))
const fakeBinDir = path.join(tmpRoot, 'bin')
const fakePkgDir = path.join(fakeBinDir, 'node_modules', 'fake-bg-cli')
fs.mkdirSync(fakePkgDir, { recursive: true })
for (const [name, script] of [['claude', fakeClaudeJs], ['codex', fakeCodexJs], ['agy', fakeAgyJs]]) {
  fs.writeFileSync(path.join(fakePkgDir, name + '.js'), '#!/usr/bin/env node\n' + script + '\n', 'utf8')
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(fakeBinDir, name + '.cmd'), '@ECHO OFF\r\nnode "%~dp0\\node_modules\\fake-bg-cli\\' + name + '.js" %*\r\n', 'utf8')
  } else {
    const shim = path.join(fakeBinDir, name)
    fs.writeFileSync(shim, '#!/bin/sh\nexec node "' + path.join(fakePkgDir, name + '.js') + '" "$@"\n', { mode: 0o755 })
  }
}

const origPath = process.env.PATH
const bgEnvKeys = [
  'AGENTDECK_BG_KEEPALIVE_MS',
  'AGENTDECK_BG_QUIET_MS',
  'AGENTDECK_BG_STALE_CAP_MS',
  'AGENTDECK_BG_WAIT_CAP_MS',
  'AGENTDECK_BG_QUERY_POLL_MS',
  'AGENTDECK_BG_DRAIN_GRACE_MS',
  'AGENTDECK_BG_CALLBACK_GRACE_MS',
  'AGENTDECK_AGY_BRAIN_DIR',
  'AGENTDECK_AGY_HOL_PROBE_MS',
  'AGENTDECK_AGY_HOL_POLL_MS'
]
const origBgEnv = Object.fromEntries(bgEnvKeys.map((k) => [k, process.env[k]]))
process.env.PATH = `${fakeBinDir}${path.delimiter}${origPath ?? ''}`
process.env.AGENTDECK_BG_KEEPALIVE_MS = '50'
const agyBrainDir = path.join(tmpRoot, 'agy-brain')
process.env.AGENTDECK_AGY_BRAIN_DIR = agyBrainDir
process.env.AGENTDECK_AGY_HOL_PROBE_MS = '60'
process.env.AGENTDECK_AGY_HOL_POLL_MS = '40'

const waitUntil = async (getter, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (getter()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return false
}

try {
  // ============================================================
  console.log('场景 1-4：Claude 后台 Bash / 子代理双 result / 静默超时 / 逃生舱 / 普通回合')
  // ============================================================
  const claudeBackend = createClaudeBackend()

  // —— 场景 1：Bash 后台回调（等待 → 回调回合 → 第 2 个 result 收口） ——
  {
    const events = []
    const turnEnds = []
    const bgWaits = []
    let launch = null
    let waitHeartbeats = 0
    let bgWaitActive = false
    const turn = { seq: 1, id: 'c-bg-1' }
    const session = await withTimeout(claudeBackend.start({
      prompt: 'BG_BASH',
      workdir: tmpRoot,
      mode: 'yolo',
      turn,
      idleTimeoutMs: 10_000,
      events: {
        onLaunch: (h) => { launch = h },
        onEvent: (e) => events.push(e),
        onHeartbeat: () => { if (bgWaitActive) waitHeartbeats++ },
        onBackgroundWait: (w) => { bgWaits.push(w); bgWaitActive = !!w },
        onTurnEnd: (r) => turnEnds.push(r)
      }
    }), 8000, '场景 1')
    ok(!!launch?.completeBackgroundWait, 'onLaunch 提供 completeBackgroundWait 逃生舱句柄')
    ok(typeof session.completeBackgroundWait === 'function', '会话声明 completeBackgroundWait')
    ok(turnEnds.length === 1 && turnEnds[0].ok && turnEnds[0].response === 'CALLBACK_DONE', `首 result("STARTED") 不早断，最终取回调回合 result（response=${turnEnds[0]?.response}）`)
    ok(turnEnds[0]?.durationMs !== undefined && turnEnds[0].durationMs >= 100, `回合等满回调窗口才收口（durationMs=${Math.round(turnEnds[0]?.durationMs ?? -1)}）`)
    const delegation = turnEnds[0]?.delegationText ?? ''
    ok(delegation.includes('<delegate to="Codex">') && delegation.includes('STARTED') && delegation.includes('CALLBACK_DONE'), 'delegationText 跨回调回合保留 <delegate> 标记与各段回复')
    const finals = events.filter((e) => e.kind === 'final')
    ok(finals.length === 1 && finals[0].text === 'CALLBACK_DONE', 'final 事件只发一次且为真实交付')
    ok(events.some((e) => e.kind === 'status' && e.text?.startsWith('⏳ 后台任务还在跑（1 个')), '等待期发 ⏳ 状态行')
    ok(events.some((e) => e.kind === 'status' && e.text === '▶ 后台任务跑完了，继续执行'), '回调到达发 ▶ 唤醒状态行')
    ok(events.some((e) => e.kind === 'status' && e.text === '后台任务已启动: npm run build'), 'task_started 打「后台任务已启动」状态行')
    ok(events.some((e) => e.kind === 'status' && e.text === '后台任务已完成: npm run build'), 'task_notification 打「后台任务已完成」状态行')
    ok(bgWaits.length >= 2 && !!bgWaits[0] && bgWaits.at(-1) === null, 'onBackgroundWait 首次非空、收尾归 null（task_updated 刷新可多次非空）')
    ok(bgWaits[0]?.tasks.length === 1 && bgWaits[0].tasks[0].taskId === 'bg-1' && bgWaits[0].tasks[0].kind === 'bash' && bgWaits[0].canCompleteNow === true, '等待快照含后台任务台账（bash）且 canCompleteNow=true')
    ok(waitHeartbeats === 0, `M6 I05：等待期零伪造续命心跳（改由 runner.pauseIdle + 宿主 pauseWatchdog 冻结看门狗，got ${waitHeartbeats} 次）`)
    const usage = events.find((e) => e.kind === 'usage')?.data
    ok(usage?.inputTokens === 300 && usage?.outputTokens === 30 && usage?.costUsd === 0.02, `多段 result token 累加 (300/30)、cost 取进程最新 (0.02)`)
    ok(usage?.input_tokens === 200 && usage?.output_tokens === 20, '原始 snake_case usage 保留最新段值')
    await session.close()
  }

  // —— 场景 2：Subagent 背靠背双 result + 子代理文本过滤 ——
  {
    const events = []
    const turnEnds = []
    const bgWaits = []
    const turn = { seq: 2, id: 'c-bg-2' }
    await withTimeout(claudeBackend.start({
      prompt: 'BG_SUBAGENT',
      workdir: tmpRoot,
      mode: 'yolo',
      turn,
      events: {
        onEvent: (e) => events.push(e),
        onBackgroundWait: (w) => bgWaits.push(w),
        onTurnEnd: (r) => turnEnds.push(r)
      }
    }), 8000, '场景 2')
    ok(turnEnds.length === 1 && turnEnds[0].response === 'FINAL_FROM_CALLBACK' && turnEnds[0].ok, `背靠背双 result 取最后一段（response=${turnEnds[0]?.response}）`)
    ok(!events.some((e) => e.kind === 'text' && e.text?.includes('SUBAGENT_NOISE')), '子代理内部发言不混入主回复流')
    ok(!(turnEnds[0]?.delegationText ?? '').includes('SUBAGENT_NOISE'), '子代理文本不进 delegationText')
    ok((turnEnds[0]?.delegationText ?? '').includes('<delegate to="ZCode">'), '主会话 <delegate> 标记保留')
    ok(!events.some((e) => e.kind === 'tool' && e.data?.toolId === 'sub-tool-1'), '子代理内部 tool_use 不发工具事件')
    ok(bgWaits.length === 2 && bgWaits[0]?.tasks[0]?.kind === 'subagent' && bgWaits[0]?.tasks[0]?.label === '审查子代理', '后台子代理登记进等待快照（kind=subagent）')
    ok(events.some((e) => e.kind === 'status' && e.text === '▶ 后台任务跑完了，继续执行'), 'task_notification 唤醒等待态')
  }

  // —— 场景 3a（§14.4 有意识更新）：静默跨过 bgStaleCapMs 不误杀/不按成功收尾，仅总上限 capped 以 ok=false 未确认收尾 ——
  {
    const events = []
    const turnEnds = []
    const bgWaits = []
    let sawStalledWhileWaiting = false
    const savedQuiet = process.env.AGENTDECK_BG_QUIET_MS
    const savedStale = process.env.AGENTDECK_BG_STALE_CAP_MS
    const savedCap = process.env.AGENTDECK_BG_WAIT_CAP_MS
    const pidFile = path.join(tmpRoot, 'claude-3a.pid')
    process.env.AGENTDECK_BG_QUIET_MS = '100'
    process.env.AGENTDECK_BG_STALE_CAP_MS = '220'
    process.env.AGENTDECK_BG_WAIT_CAP_MS = '680'
    process.env.AGENTDECK_SMOKE_PID_FILE = pidFile
    let startError = null
    let cliPid = 0
    try {
      await withTimeout(claudeBackend.start({
        prompt: 'BG_STALE',
        workdir: tmpRoot,
        mode: 'yolo',
        events: {
          onEvent: (e) => events.push(e),
          onBackgroundWait: (w) => {
            bgWaits.push(w)
            if (w?.progress === 'stalled' && turnEnds.length === 0) sawStalledWhileWaiting = true
          },
          onTurnEnd: (r) => turnEnds.push(r)
        }
      }), 8000, '场景 3a')
    } catch (err) {
      startError = err
    } finally {
      if (savedQuiet === undefined) delete process.env.AGENTDECK_BG_QUIET_MS
      else process.env.AGENTDECK_BG_QUIET_MS = savedQuiet
      if (savedStale === undefined) delete process.env.AGENTDECK_BG_STALE_CAP_MS
      else process.env.AGENTDECK_BG_STALE_CAP_MS = savedStale
      if (savedCap === undefined) delete process.env.AGENTDECK_BG_WAIT_CAP_MS
      else process.env.AGENTDECK_BG_WAIT_CAP_MS = savedCap
      delete process.env.AGENTDECK_SMOKE_PID_FILE
      try { cliPid = Number(fs.readFileSync(pidFile, 'utf8').trim()) } catch {}
    }
    await new Promise((r) => setTimeout(r, 120))
    const survivedCap = isPidAlive(cliPid)
    if (cliPid > 0) { try { process.kill(cliPid, 'SIGKILL') } catch {} }
    ok(sawStalledWhileWaiting, 'I06：静默跨过 bgStaleCapMs 先进入 stalled 提醒且不提前结束等待')
    ok(events.some((e) => e.kind === 'status' && /未自动取消/.test(e.text ?? '')), 'I06：静默停滞写入未自动取消提醒状态行')
    ok(survivedCap, `I06/I07：Claude 总上限 capped 走 runner.detach() 绝不树杀后台进程（pid=${cliPid} 存活=${survivedCap}）`)
    ok(turnEnds.length === 1 && turnEnds[0].ok === false && turnEnds[0].response === 'STALE_REPLY' && /达到总上限/.test(turnEnds[0].error ?? '') && /结果尚未确认/.test(turnEnds[0].error ?? ''), `I06/I07：仅总上限 capped 以 ok=false + 未确认错误收尾（ok=${turnEnds[0]?.ok}, err=${turnEnds[0]?.error}）`)
    ok(Boolean(startError), 'Claude start 在 capped 未确认时抛错而非伪造成功')
    ok(events.some((e) => e.kind === 'usage') && !events.some((e) => e.kind === 'final'), 'I07/I11：capped 保留 usage 且绝不把首段半截回复发成 final')
    ok(bgWaits.at(-1) === null && bgWaits.some((w) => !!w), '收尾时退出等待态（onBackgroundWait(null)）')
  }

  // —— 场景 3b：手动逃生舱 completeBackgroundWait ——
  {
    const turnEnds = []
    const bgWaits = []
    let launch = null
    let escapeResult = null
    let bgWaitActive = false
    const sessionPromise = withTimeout(claudeBackend.start({
      prompt: 'BG_ESCAPE',
      workdir: tmpRoot,
      mode: 'yolo',
      events: {
        onLaunch: (h) => { launch = h },
        onEvent: () => {},
        onHeartbeat: () => {},
        onBackgroundWait: (w) => { bgWaits.push(w); bgWaitActive = !!w },
        onTurnEnd: (r) => turnEnds.push(r)
      }
    }), 8000, '场景 3b')
    const entered = await waitUntil(() => bgWaitActive)
    ok(entered, '进入后台等待态（onBackgroundWait 非空）')
    if (launch?.completeBackgroundWait) escapeResult = await launch.completeBackgroundWait()
    ok(escapeResult?.ok === true, '逃生舱返回 ok=true')
    await sessionPromise
    ok(turnEnds.length === 1 && turnEnds[0].ok === true && turnEnds[0].response === 'ESCAPE_REPLY', `跳过等待按已有回复收口（response=${turnEnds[0]?.response}）`)
    ok(bgWaits.at(-1) === null, '逃生后退出等待态')
  }

  // —— 场景 3c：活跃长跑后台任务收到 task_updated 进展后重置静默计时器，不被误判孤儿 ——
  {
    const turnEnds = []
    const savedStale = process.env.AGENTDECK_BG_STALE_CAP_MS
    process.env.AGENTDECK_BG_STALE_CAP_MS = '280'
    try {
      await withTimeout(claudeBackend.start({
        prompt: 'BG_ACTIVE_PROGRESS',
        workdir: tmpRoot,
        mode: 'yolo',
        events: {
          onEvent: () => {},
          onBackgroundWait: () => {},
          onTurnEnd: (r) => turnEnds.push(r)
        }
      }), 8000, '场景 3c')
    } finally {
      if (savedStale === undefined) delete process.env.AGENTDECK_BG_STALE_CAP_MS
      else process.env.AGENTDECK_BG_STALE_CAP_MS = savedStale
    }
    ok(turnEnds.length === 1 && turnEnds[0].ok && turnEnds[0].response === 'LONG_BUILD_OK', `活跃任务每 120ms 收到 task_updated 持续重置 280ms 静默计时器，跑完 480ms 拿到真实交付（response=${turnEnds[0]?.response}）`)
  }

  // —— 场景 4：普通无后台任务回合（零回归） ——
  {
    const events = []
    const turnEnds = []
    const bgWaits = []
    let launch = null
    const startedAt = Date.now()
    const session = await withTimeout(claudeBackend.start({
      prompt: 'PLAIN',
      workdir: tmpRoot,
      mode: 'yolo',
      events: {
        onLaunch: (h) => { launch = h },
        onEvent: (e) => events.push(e),
        onBackgroundWait: (w) => bgWaits.push(w),
        onTurnEnd: (r) => turnEnds.push(r)
      }
    }), 8000, '场景 4')
    ok(turnEnds.length === 1 && turnEnds[0].ok && turnEnds[0].response === 'PLAIN_OK' && Date.now() - startedAt < 5000, '普通回合收到唯一 result 即刻收尾')
    ok(bgWaits.length === 0, '普通回合零 onBackgroundWait 噪音')
    const usage = events.find((e) => e.kind === 'usage')?.data
    ok(usage?.input_tokens === 50 && usage?.output_tokens === 5 && usage?.costUsd === 0.002, '单段 result usage 与旧行为逐字段一致（不多发累加键）')
    const escape = await session.completeBackgroundWait?.()
    ok(escape?.ok === false && !!escape.error, `非等待态逃生舱明确拒绝（${escape?.error}）`)
    const escapeViaLaunch = await launch?.completeBackgroundWait?.()
    ok(escapeViaLaunch?.ok === false, 'onLaunch 逃生舱在非等待态同样拒绝')
    await session.close()
  }

  // —— 场景 4b：Claude sessions/<pid>.json 可选进程证据（合法维持 alive 但不替代 stalled/capped；缺失收敛 unknown） ——
  {
    const pidRegHome = path.join(tmpRoot, 'claude-pid-home')
    const pidRegSessions = path.join(pidRegHome, 'sessions')
    fs.mkdirSync(pidRegSessions, { recursive: true })
    const nowSec = Math.floor(Date.now() / 1000)
    const formatCtime = (sec) => {
      const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
      const d = new Date(sec * 1000)
      return `${days[d.getUTCDay()]} ${months[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, ' ')} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')} ${d.getUTCFullYear()}`
    }

    const savedEnv = {
      AGENTDECK_BG_QUIET_MS: process.env.AGENTDECK_BG_QUIET_MS,
      AGENTDECK_BG_STALE_CAP_MS: process.env.AGENTDECK_BG_STALE_CAP_MS,
      AGENTDECK_BG_WAIT_CAP_MS: process.env.AGENTDECK_BG_WAIT_CAP_MS,
      AGENTDECK_BG_QUERY_POLL_MS: process.env.AGENTDECK_BG_QUERY_POLL_MS,
      AGENTDECK_SMOKE_PID_FILE: process.env.AGENTDECK_SMOKE_PID_FILE
    }
    const pidFile = path.join(tmpRoot, 'claude-4b.pid')
    process.env.AGENTDECK_BG_QUIET_MS = '70'
    process.env.AGENTDECK_BG_STALE_CAP_MS = '150'
    process.env.AGENTDECK_BG_WAIT_CAP_MS = '320'
    process.env.AGENTDECK_BG_QUERY_POLL_MS = '35'
    process.env.AGENTDECK_SMOKE_PID_FILE = pidFile
    let pidObserved = 0
    try {
      let regWritten = false
      const verifiedBackend = createClaudeBackend({
        pidRegistry: {
          configHomes: [pidRegHome],
          processProbe: async (pid) => ({ state: 'alive', startedAtSec: nowSec })
        }
      })
      const waits = []
      const turnEnds = []
      let cappedErr = null
      const startP = withTimeout(verifiedBackend.start({
        prompt: 'BG_STALE',
        workdir: tmpRoot,
        mode: 'yolo',
        events: {
          onEvent: () => {},
          onBackgroundWait: (w) => {
            waits.push(w)
            if (w && !regWritten && fs.existsSync(pidFile)) {
              const p = Number(fs.readFileSync(pidFile, 'utf8').trim())
              if (Number.isInteger(p) && p > 0) {
                pidObserved = p
                regWritten = true
                fs.writeFileSync(path.join(pidRegSessions, `${p}.json`), JSON.stringify({
                  pid: p,
                  sessionId: 'ses_bg_stale_reply',
                  pidDomain: process.platform,
                  procStart: formatCtime(nowSec),
                  cwd: tmpRoot,
                  status: 'busy'
                }), 'utf8')
              }
            }
          },
          onTurnEnd: (r) => turnEnds.push(r)
        }
      }), 8000, '场景 4b-verified')
      try { await startP } catch (err) { cappedErr = err }
      ok(Boolean(cappedErr) && turnEnds.length === 1 && turnEnds[0].ok === false, '场景 4b：合法注册文件不阻止 capped(ok=false)')
      ok(waits.some((w) => w && w.progress === 'stalled' && w.tasks[0]?.liveness === 'alive'), '场景 4b：合法注册文件维持 liveness=alive 且不掩盖 stalled 提醒')
      if (pidObserved > 0) { try { process.kill(pidObserved, 'SIGKILL') } catch {} }

      // 无注册文件 → liveness 收敛为 unknown
      const emptyRegHome = path.join(tmpRoot, 'claude-pid-empty')
      fs.mkdirSync(emptyRegHome, { recursive: true })
      const missingBackend = createClaudeBackend({
        pidRegistry: {
          configHomes: [emptyRegHome],
          processProbe: async () => ({ state: 'alive', startedAtSec: nowSec })
        }
      })
      const waitsMissing = []
      let pidMissing = 0
      const pidFile2 = path.join(tmpRoot, 'claude-4b-missing.pid')
      process.env.AGENTDECK_SMOKE_PID_FILE = pidFile2
      try {
        await withTimeout(missingBackend.start({
          prompt: 'BG_STALE',
          workdir: tmpRoot,
          mode: 'yolo',
          events: {
            onEvent: () => {},
            onBackgroundWait: (w) => waitsMissing.push(w),
            onTurnEnd: () => {}
          }
        }), 8000, '场景 4b-missing')
      } catch {}
      try { pidMissing = Number(fs.readFileSync(pidFile2, 'utf8').trim()) } catch {}
      if (pidMissing > 0) { try { process.kill(pidMissing, 'SIGKILL') } catch {} }
      ok(waitsMissing.some((w) => w && w.tasks[0]?.liveness === 'unknown'), '场景 4b：无 sessions/<pid>.json 证据时 liveness 降级为 unknown')
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  }

  // ============================================================
  console.log('场景 5：Agy 后台子代理 + schedule + 异步 run_command + 逃生舱')
  // ============================================================
  const agyBackend = createAgyBackend()

  // —— 5a：等待 → system_message 唤醒 → result 收口（短 idleTimeoutMs 验证续命） ——
  {
    const events = []
    const turnEnds = []
    const bgWaits = []
    const turn = { seq: 10, id: 'a-bg-1' }
    const session = await withTimeout(agyBackend.start({
      prompt: 'AGY_BG',
      workdir: tmpRoot,
      mode: 'yolo',
      turn,
      idleTimeoutMs: 400,
      events: {
        onEvent: (e) => events.push(e),
        onBackgroundWait: (w) => bgWaits.push(w),
        onTurnEnd: (r) => turnEnds.push(r)
      }
    }), 10000, '场景 5a')
    ok(turnEnds.length === 1 && turnEnds[0].ok && turnEnds[0].response === 'AGY_BG_DONE', `system_message 唤醒后正常收口（response=${turnEnds[0]?.response}）`)
    ok((turnEnds[0]?.durationMs ?? 0) >= 500, `600ms 静默回调间隙未被 400ms 空闲看门狗误杀（durationMs=${Math.round(turnEnds[0]?.durationMs ?? -1)}）`)
    const subStart = events.find((e) => e.kind === 'tool' && e.data?.phase === 'started' && e.text === 'invoke_subagent')
    const subResult = events.find((e) => e.kind === 'tool' && e.data?.phase === 'result' && e.text === 'invoke_subagent')
    ok(!!subStart && !!subResult && subResult.data?.ok === true, 'step_type=subagent 映射为可见工具事件并正确配对归还')
    ok(events.some((e) => e.kind === 'tool' && e.data?.phase === 'started' && e.text === 'run_command') && events.some((e) => e.kind === 'tool' && e.data?.phase === 'result' && e.text === 'run_command'), '异步 run_command 工具事件不受影响')
    ok(bgWaits.some((w) => w && w.tasks.length === 3 && w.tasks.map((t) => t.kind).join(',') === 'subagent,bash,timer' && w.tasks[1].label === 'Dev server startup'), '等待快照登记 subagent+bash(toolSummary)+timer 三类后台活动')
    ok(bgWaits.some((w) => w && w.tasks.length === 2), '首条 system_message(ACTIVE+DONE 去重) 只出队 1 个，其余 2 个后台任务继续受等待保护')
    ok(bgWaits.some((w) => w && w.canCompleteNow === true), 'agy 尚未发 result 但已有流出文本：canCompleteNow=true')
    ok(bgWaits.at(-1) === null, '唤醒后退出等待态')
    ok(events.some((e) => e.kind === 'status' && e.text?.includes('⏳ Antigravity 后台任务/子代理运行中（3 个')), '等待期发 ⏳ 状态行')
    ok(events.some((e) => e.kind === 'status' && e.text === '▶ 后台回调已到达，继续执行'), 'system_message 唤醒发 ▶ 状态行')
    const usage = events.find((e) => e.kind === 'usage')?.data
    ok(usage?.totalTokens === 165, `usage 按 DONE 步骤增量汇总 (110+55=165)`)
    ok((turnEnds[0]?.delegationText ?? '').includes('后台已启动') && (turnEnds[0]?.delegationText ?? '').includes('收到第 1 个回调'), 'delegationText 保留全轮中间发言')
    await session.close()
  }

  // —— 5b：逃生舱按最新已流出文本无损收尾 ——
  {
    const events = []
    const turnEnds = []
    let launch = null
    let escapeResult = null
    let bgWaitActive = false
    const sessionPromise = withTimeout(agyBackend.start({
      prompt: 'AGY_ESCAPE',
      workdir: tmpRoot,
      mode: 'yolo',
      events: {
        onLaunch: (h) => { launch = h },
        onEvent: (e) => events.push(e),
        onBackgroundWait: (w) => { bgWaitActive = !!w },
        onTurnEnd: (r) => turnEnds.push(r)
      }
    }), 8000, '场景 5b')
    const entered = await waitUntil(() => bgWaitActive)
    ok(entered, '进入后台等待态')
    if (launch?.completeBackgroundWait) escapeResult = await launch.completeBackgroundWait()
    ok(escapeResult?.ok === true, 'agy 逃生舱返回 ok=true')
    await sessionPromise
    ok(turnEnds.length === 1 && turnEnds[0].ok && turnEnds[0].response === '部分回复，后台未完', `按最新已流出文本无损收尾（response=${turnEnds[0]?.response}）`)
    ok(turnEnds[0]?.tokenCount === 22, '逃生收尾带上已流出步骤的 tokenCount')
    ok(events.some((e) => e.kind === 'final' && e.text === '部分回复，后台未完'), '逃生收尾补发 final 事件确保气泡持久落盘')
    ok(events.some((e) => e.kind === 'usage' && e.data?.totalTokens === 22), '逃生收尾补发 usage 事件保留用量')
  }

  // —— 5c：run_command 真实 ACTIVE 队头阻塞 → 旁路补播 + 日志活性 + stdout 解阻零重复 ——
  {
    const events = []
    const turnEnds = []
    const bgWaits = []
    const session = await withTimeout(agyBackend.start({
      prompt: 'AGY_HOL_UNBLOCK',
      workdir: tmpRoot,
      mode: 'yolo',
      events: {
        onEvent: (e) => events.push(e),
        onBackgroundWait: (w) => bgWaits.push(w),
        onTurnEnd: (r) => turnEnds.push(r)
      }
    }), 8000, '场景 5c')
    const midTexts = events.filter((e) => e.kind === 'text' && e.text?.includes('正在部署热更产物'))
    const midTextIdx = events.findIndex((e) => e.kind === 'text' && e.text?.includes('正在部署热更产物'))
    const step10DoneIdx = events.findIndex((e) => e.kind === 'tool' && e.data?.phase === 'result' && e.data?.toolId === '10')
    ok(midTexts.length === 1, `被队头阻塞的中间发言由 transcript 旁路补播且 stdout 解阻后零重复（实际 ${midTexts.length} 次）`)
    ok(midTextIdx >= 0 && step10DoneIdx > midTextIdx, '旁路补播严格早于 stdout 的 step 10 DONE（彻底穿透队头阻塞）')
    ok(bgWaits.some((w) => w && w.tasks.length === 1 && w.tasks[0].taskId === 'conv_hol_ok/task-10' && w.tasks[0].label === 'Deploy feed' && w.canCompleteNow === true), '队头阻塞态正确登记真实后台 run_command 并激活等待横幅')
    ok(bgWaits.some((w) => w && (w.tasks[0]?.outputBytes ?? 0) > 15), '后台日志字节增长被旁路 stat 实时感知并刷新等待快照')
    ok(bgWaits.at(-1) === null, '后台完成后退出等待态')
    ok(turnEnds.length === 1 && turnEnds[0].ok && turnEnds[0].response === '部署完成', `stdout 解阻后正常以 result 收口（response=${turnEnds[0]?.response}）`)
    await session.close()
  }

  // —— 5d：2026-12-13 真实事故复现（早期孤儿后台永不退出导致 stdout 卡死，模型已在内部完成后续工具与最终回复） ——
  {
    // 5d-1：实时穿透补播 + 手动逃生舱一键完成
    const events = []
    const turnEnds = []
    const bgWaits = []
    let launch = null
    let bgWaitActive = false
    const sessionPromise = withTimeout(agyBackend.start({
      prompt: 'AGY_HOL_ORPHAN_ESC',
      workdir: tmpRoot,
      mode: 'yolo',
      events: {
        onLaunch: (h) => { launch = h },
        onEvent: (e) => events.push(e),
        onBackgroundWait: (w) => { bgWaits.push(w); bgWaitActive = !!w },
        onTurnEnd: (r) => turnEnds.push(r)
      }
    }), 8000, '场景 5d-1')
    ok(await waitUntil(() => bgWaitActive), '5d-1：孤儿阻塞下 transcript 旁路及时拉起后台等待态')
    ok(events.some((e) => e.kind === 'tool' && e.data?.phase === 'result' && e.data?.toolId === '13' && e.data?.ok === true), '5d-1：被阻塞的后续工具（step 13）经旁路实时补播')
    ok(events.some((e) => e.kind === 'text' && e.text?.includes('v0.35.0 全流程发包已完成上线')), '5d-1：被阻塞的最终回复（step 14）经旁路实时流出，不再黑屏')
    ok(bgWaits.some((w) => w && w.tasks.length === 1 && w.tasks[0].taskId === 'conv_hol_esc/task-11' && w.tasks[0].label === 'Broken ssh grep' && w.canCompleteNow === true), '5d-1：等待横幅精确指出卡住的孤儿命令并开放跳过按钮')
    const esc = await launch?.completeBackgroundWait?.()
    ok(esc?.ok === true, '5d-1：手动逃生舱一键跳过孤儿返回 ok=true')
    await sessionPromise
    ok(turnEnds.length === 1 && turnEnds[0].ok && turnEnds[0].response === 'v0.35.0 全流程发包已完成上线', '5d-1：按旁路已交付最终回复无损收尾')
    ok(events.some((e) => e.kind === 'final' && e.text === 'v0.35.0 全流程发包已完成上线'), '5d-1：补发 final 事件确保气泡持久落盘')
    ok(events.some((e) => e.kind === 'usage' && e.data?.totalTokens === 145), '5d-1：累计旁路步骤用量 (25+120=145)')
  }
  {
    // 5d-2（§14.4 有意识更新）：孤儿后台静默跨过 bgStaleCapMs 不误杀/不按成功收尾，仅到总上限 bgWaitCapMs 输出 capped（ok=false）
    const events = []
    const turnEnds = []
    const bgWaits = []
    let sawStalledWhileWaiting = false
    const savedQuiet = process.env.AGENTDECK_BG_QUIET_MS
    const savedStale = process.env.AGENTDECK_BG_STALE_CAP_MS
    const savedCap = process.env.AGENTDECK_BG_WAIT_CAP_MS
    const pidFile = path.join(tmpRoot, 'agy-5d2.pid')
    process.env.AGENTDECK_BG_QUIET_MS = '100'
    process.env.AGENTDECK_BG_STALE_CAP_MS = '220'
    process.env.AGENTDECK_BG_WAIT_CAP_MS = '680'
    process.env.AGENTDECK_SMOKE_PID_FILE = pidFile
    let startError = null
    let cliPid = 0
    try {
      await withTimeout(agyBackend.start({
        prompt: 'AGY_HOL_ORPHAN_STALE',
        workdir: tmpRoot,
        mode: 'yolo',
        events: {
          onEvent: (e) => events.push(e),
          onBackgroundWait: (w) => {
            bgWaits.push(w)
            if (w?.progress === 'stalled' && turnEnds.length === 0) sawStalledWhileWaiting = true
          },
          onTurnEnd: (r) => turnEnds.push(r)
        }
      }), 8000, '场景 5d-2')
    } catch (err) {
      startError = err
    } finally {
      if (savedQuiet === undefined) delete process.env.AGENTDECK_BG_QUIET_MS
      else process.env.AGENTDECK_BG_QUIET_MS = savedQuiet
      if (savedStale === undefined) delete process.env.AGENTDECK_BG_STALE_CAP_MS
      else process.env.AGENTDECK_BG_STALE_CAP_MS = savedStale
      if (savedCap === undefined) delete process.env.AGENTDECK_BG_WAIT_CAP_MS
      else process.env.AGENTDECK_BG_WAIT_CAP_MS = savedCap
      delete process.env.AGENTDECK_SMOKE_PID_FILE
      try { cliPid = Number(fs.readFileSync(pidFile, 'utf8').trim()) } catch {}
    }
    await new Promise((r) => setTimeout(r, 120))
    const survivedCap = isPidAlive(cliPid)
    if (cliPid > 0) { try { process.kill(cliPid, 'SIGKILL') } catch {} }
    ok(sawStalledWhileWaiting, '5d-2（I06）：静默跨过 bgStaleCapMs 先进入 stalled 提醒且不提前收口')
    ok(events.some((e) => e.kind === 'status' && /未自动取消/.test(e.text ?? '')), '5d-2（I06）：时间线写入停滞未自动取消提醒状态行')
    ok(survivedCap, `5d-2（I06/I07）：AGY 总上限 capped 走 runner.detach() 绝不树杀后台进程（pid=${cliPid} 存活=${survivedCap}）`)
    ok(turnEnds.length === 1 && turnEnds[0].ok === false && turnEnds[0].response === 'v0.35.0 全流程发包已完成上线' && /达到总上限/.test(turnEnds[0].error ?? '') && /结果尚未确认/.test(turnEnds[0].error ?? ''), `5d-2（I06/I07）：仅总上限 capped 以 ok=false + 未确认错误收口（ok=${turnEnds[0]?.ok}, err=${turnEnds[0]?.error}）`)
    ok(Boolean(startError), '5d-2：AGY start 在 capped 未确认时抛错而非假成功返回')
    ok(events.some((e) => e.kind === 'usage') && !events.some((e) => e.kind === 'final'), '5d-2（I07/I11）：capped 保留用量且不把未确认回复发成 final')
    ok(bgWaits.at(-1) === null, '5d-2：capped 收口后退出等待态')
  }

  // —— 5e：--resume 历史步严格隔离 + transcript_full.jsonl 截断内容完整恢复 ——
  // M4 不再借旧静默成功自动收尾退出循环，改为旁路恢复全文进入等待态后经显式人工逃生舱 completeBackgroundWait() 收口
  {
    const resLogsDir = path.join(agyBrainDir, 'conv_hol_res', '.system_generated', 'logs')
    fs.mkdirSync(resLogsDir, { recursive: true })
    fs.writeFileSync(path.join(resLogsDir, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: conv_hol_res/task-old-5\nTask Description: Old orphan' }),
      JSON.stringify({ step_index: 20, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'OLD_TURN_REPLY' })
    ].join('\n') + '\n', 'utf8')
    const events = []
    const turnEnds = []
    const bgWaits = []
    let launch = null
    let bgWaitActive = false
    const sessionPromise = withTimeout(agyBackend.start({
      prompt: 'AGY_HOL_RESUME_TRUNC',
      resumeSessionId: 'conv_hol_res',
      workdir: tmpRoot,
      mode: 'yolo',
      events: {
        onLaunch: (h) => { launch = h },
        onEvent: (e) => events.push(e),
        onBackgroundWait: (w) => { bgWaits.push(w); bgWaitActive = !!w },
        onTurnEnd: (r) => turnEnds.push(r)
      }
    }), 8000, '场景 5e')
    ok(await waitUntil(() => bgWaitActive && events.some((e) => e.kind === 'text' && e.text?.includes('完整未截断的新回合最终交付报告_FULL_BODY'))), '5e：旁路实时恢复全文并进入等待态')
    const esc = await launch?.completeBackgroundWait?.()
    ok(esc?.ok === true, '5e：显式人工跳过返回 ok=true')
    await sessionPromise
    ok(!events.some((e) => e.kind === 'text' && e.text?.includes('OLD_TURN_REPLY')), '5e：--resume 严格隔离历史回合文本，绝不回放旧回复')
    ok(!bgWaits.some((w) => w && w.tasks.some((t) => t.taskId === 'conv_hol_res/task-old-5')), '5e：--resume 绝不误把历史回合的旧 RUNNING 记录当成本轮孤儿')
    ok(turnEnds.length === 1 && turnEnds[0].ok && turnEnds[0].response === '完整未截断的新回合最终交付报告_FULL_BODY', `5e：truncated_fields=['content'] 从 transcript_full.jsonl 无损恢复全文（response=${turnEnds[0]?.response}）`)
  }

  // ============================================================
  console.log('场景 6：Codex collab_agent_tool_call 与 sleep 工具事件配对')
  // ============================================================
  {
    const events = []
    const turnEnds = []
    await withTimeout(createCodexBackend().start({
      prompt: 'CODEX_BG',
      workdir: tmpRoot,
      mode: 'yolo',
      events: {
        onEvent: (e) => events.push(e),
        onTurnEnd: (r) => turnEnds.push(r)
      }
    }), 8000, '场景 6')
    const started = events.filter((e) => e.kind === 'tool' && e.data?.phase === 'started')
    const results = events.filter((e) => e.kind === 'tool' && e.data?.phase === 'result')
    ok(started.map((e) => e.text).join(',') === 'reviewer,Sleep', `collab_agent_tool_call → reviewer、sleep → Sleep（${started.map((e) => e.text).join(',')}）`)
    ok(results.length === 2 && results.every((e) => e.data?.ok === true) && results.map((e) => e.text).join(',') === 'reviewer,Sleep', 'item.completed 正确配对归还 tool result')
    ok(results.every((e) => !!e.data?.toolId && started.some((s) => s.data?.toolId === e.data?.toolId)), 'started/result 按 toolId 配对')
    ok(turnEnds.length === 1 && turnEnds[0].ok && turnEnds[0].response === 'CODEX_BG_OK', '回合正常收口不受新映射影响')
    ok(events.some((e) => e.kind === 'status' && e.text?.startsWith('codex thr_bg_1')), 'thread.started 行为不变')
  }

  // ============================================================
  console.log('场景 7：OpenCode Server 工具运行期间的过渡 session.idle 不早断')
  // ============================================================
  {
    const wireEvents = [
      { id: 'txt-ev', type: 'message.part.updated', properties: { sessionID: 'ses_bg_oc', part: { id: 'txt-1', type: 'text', text: 'OPENCODE_BG_OK' } } },
      { id: 'tool-start-ev', type: 'message.part.updated', properties: { sessionID: 'ses_bg_oc', part: { id: 'tool-1', type: 'tool', tool: 'Bash', callID: 'call-bg-1', state: { status: 'running', input: { command: 'sleep 30' } } } } },
      { id: 'idle-early', type: 'session.idle', properties: { sessionID: 'ses_bg_oc' } },
      { id: 'tool-done-ev', type: 'message.part.updated', properties: { sessionID: 'ses_bg_oc', part: { id: 'tool-1', type: 'tool', tool: 'Bash', callID: 'call-bg-1', state: { status: 'completed', input: { command: 'sleep 30' }, output: 'done' } } } },
      { id: 'idle-final', type: 'session.idle', properties: { sessionID: 'ses_bg_oc' } }
    ]
    const fakeFetch = async (input, init = {}) => {
      const url = new URL(input)
      if (url.pathname === '/global/health') return new Response(JSON.stringify({ healthy: true, version: '1.14.46' }))
      if (url.pathname === '/session' && init.method === 'POST') return new Response(JSON.stringify({ id: 'ses_bg_oc' }))
      if (url.pathname === '/session/ses_bg_oc/prompt_async') return new Response(null, { status: 204 })
      if (url.pathname === '/event') {
        const body = wireEvents.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
      }
      if (url.pathname === '/session/ses_bg_oc/message') return new Response('[]')
      if (url.pathname === '/session/ses_bg_oc' && init.method === 'DELETE') return new Response('true')
      if (url.pathname === '/session/ses_bg_oc/abort') return new Response('true')
      throw new Error(`unexpected ${init.method ?? 'GET'} ${url.pathname}`)
    }
    const trace = []
    const turnEnds = []
    const session = await withTimeout(createOpencodeServerBackend({ baseUrl: 'http://fake', fetch: fakeFetch }).start({
      prompt: 'run with background tool',
      workdir: tmpRoot,
      mode: 'yolo',
      events: {
        onEvent: (e) => trace.push({ kind: 'ev', phase: e.kind === 'tool' ? e.data?.phase : e.kind }),
        onTurnEnd: (r) => { trace.push({ kind: 'turnEnd' }); turnEnds.push(r) }
      }
    }), 8000, '场景 7')
    ok(turnEnds.length === 1 && turnEnds[0].ok && turnEnds[0].response === 'OPENCODE_BG_OK', `工具运行中的过渡 idle 不提前收口，最终回复完整（response=${turnEnds[0]?.response}）`)
    const toolResultIdx = trace.findIndex((t) => t.kind === 'ev' && t.phase === 'result')
    const turnEndIdx = trace.findIndex((t) => t.kind === 'turnEnd')
    ok(toolResultIdx >= 0 && turnEndIdx > toolResultIdx, '收口发生在工具归还之后（旧实现会在过渡 idle 提前 finish）')
    await session.close()
  }
} catch (err) {
  failures++
  console.error('✗ 冒烟执行异常:', err instanceof Error ? err.stack : err)
} finally {
  process.env.PATH = origPath
  for (const key of bgEnvKeys) {
    if (origBgEnv[key] === undefined) delete process.env[key]
    else process.env[key] = origBgEnv[key]
  }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
}

if (failures) {
  console.error(`\n❌ BACKENDS BACKGROUND SMOKE FAILED (${failures})`)
  process.exit(1)
}
console.log('\n✅ BACKENDS BACKGROUND SMOKE PASSED')
process.exit(0)
