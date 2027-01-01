// DeepSeek Harness 0.1.x 旧版 acp-demo 组合模板与 Windows 沙箱自愈（仅 legacy 模式使用）。
import fs from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import type { AutoCompactRule } from '../../shared/auto-compact'
import { dshCredentialsRedirectYaml, type DshCredentialsBridge } from './dsh-credentials'

/** 凭证代差桥接的落点：~/.dsh 凭证是 0.1.x 读不了的结构时，替换成把 path 指向老格式投影的 config */
const CREDENTIALS_CONFIG_MARKER = '__AGENTDECK_DSH_CREDENTIALS_CONFIG__'

/** ACP 组合 yml（运行期写入临时文件交给 dsh-acp-demo bin --config 加载）。
 *  `!!js` 表达式由 dsh 配置加载器在服务进程内求值，这里只保留字面文本。 */
const ACP_COMPOSITION = `# AgentDeck 的 dsh ACP 组合：基于 deepseek-harness examples/acp-agent/cordis.yml。
# stdout 只承载 JSON-RPC，诊断一律走 stderr；无日志行、无 HMR。
- id: llm-deepseek
  name: '@deepseek-ai/dsh-llm-deepseek'
  config:
    # thinking 只认 enabled|disabled；reasoningEffort 只认 off|high|max，且 disabled 时只允许 off。
    # 填了 schema 外的值（曾是默认 medium）不会在启动期报错：插件加载失败后桥被静默销毁，
    # 症状拖到 session/new 或首个 prompt 才炸（"the ACP bridge has been disposed"）。档位映射见 dshThinkingEnv。
    thinking: !!js "process.env.AGENTDECK_DSH_THINKING ?? 'enabled'"
    reasoningEffort: !!js "process.env.AGENTDECK_DSH_EFFORT ?? 'max'"
    models:
      - id: deepseek-v4-flash
      - id: deepseek-v4-pro

# 凭证：托管文档 ~/.dsh/.credentials.yaml 优先，继承环境与 .env 兜底
# （否则每次启动都要外部注入 DEEPSEEK_API_KEY）。
- id: credentials
  name: '@deepseek-ai/dsh-credentials-local'
${CREDENTIALS_CONFIG_MARKER}
- id: sandbox
  name: '@deepseek-ai/dsh-sandbox-local'

- id: sandbox-policy
  name: '@deepseek-ai/dsh-sandbox-policy'
  config:
    mode: !!js "process.env.DSH_PERMISSION_MODE ?? 'workspace-write'"
    workspaceRoot: !!js process.cwd()

- id: subprocess
  name: '@deepseek-ai/dsh-subprocess-local'

# shell 沙箱按平台分行（与 dsh-base 一致）：Windows 上 bash-sandbox 走
# Linux 服务隔离，会以 E_ACCESSDENIED 拒绝执行，必须换 pwsh 行。
- id: bash
  name: '@deepseek-ai/dsh-bash-sandbox'
  disabled: !!js process.platform === 'win32'
  config:
    timeoutMs: 60000

- id: pwsh
  name: '@deepseek-ai/dsh-pwsh-sandbox'
  disabled: !!js process.platform !== 'win32'

- id: approval
  name: '@deepseek-ai/dsh-user-approval'
  config:
    policy: !!js "(process.env.DSH_PERMISSION_MODE ?? 'workspace-write') === 'danger-full-access' ? 'never' : 'ask'"

- id: acp-agent
  name: '@deepseek-ai/dsh-acp-demo'
  config:
    provider: !!js "process.env.AGENTDECK_DSH_PROVIDER ?? 'deepseek-official'"
    model: !!js "process.env.AGENTDECK_DSH_MODEL ?? 'deepseek-v4-pro'"
    persistenceRoot: !!js "process.env.AGENTDECK_DSH_SESSIONS_ROOT ?? './.sessions'"
    persistenceCompression: zstd
    workspaceContext:
      maxBytes: 65536
    persona: |
      You are a coding assistant powered by the {{model}} model. Your working directory is {{cwd}}. Your bash tool runs under a file sandbox — a \`[sandbox: file access denied …]\` result is policy, not a command bug.

      Verify your work by running the code or tests. Keep answers brief and factual.

- id: token-meter
  name: '@deepseek-ai/dsh-token-meter'

- id: compaction-basic
  name: '@deepseek-ai/dsh-compaction-basic'
  config:
    thresholdRatio: 0.8
    retainRatio: 0.08
    maxTokens: 8192
    compactionRetries: 1

- id: session-projection
  name: '@deepseek-ai/dsh-session-projection'

- id: fs-sandbox
  name: '@deepseek-ai/dsh-fs-sandbox'
  config:
    cwd: !!js process.cwd()

- id: fs-observation-policy
  name: '@deepseek-ai/dsh-fs-observation-policy'

- id: tool-fs
  name: '@deepseek-ai/dsh-tool-fs'

- id: tool-todo
  name: '@deepseek-ai/dsh-tool-todo'
  config:
    allowParallelInProgress: true
`

/**
 * Windows 沙箱行自愈：组合配置引用 @deepseek-ai/dsh-pwsh-sandbox，但源码仓库的
 * examples 工作区（组合配置的解析锚）未链接它（demo 组合是 Linux 向的）。
 * 按需补一个 junction——与 pnpm 链接 workspace 包的方式一致，pnpm install
 * 会清掉、下次启动重建。失败不致命：boot 会给出缺包错误并回退 headless。
 */
function ensureWin32PwshLink(repoRoot: string): void {
  if (process.platform !== 'win32') return
  const scope = path.join(repoRoot, 'examples', 'node_modules', '@deepseek-ai')
  const link = path.join(scope, 'dsh-pwsh-sandbox')
  if (fs.existsSync(link)) return
  const target = path.join(repoRoot, 'packages', 'shell', 'pwsh-sandbox')
  if (!fs.existsSync(path.join(target, 'package.json'))) return
  fs.mkdirSync(scope, { recursive: true })
  try {
    fs.symlinkSync(target, link, 'junction')
  } catch {
    // 无权限或被策略拦截：留给 boot 报缺包错误
  }
}

/** 写入旧版 0.1.x acp-demo 的组合配置并返回配置路径 */
export function prepareLegacyAcpConfig(repoRoot: string, credentials: DshCredentialsBridge | null, rule?: AutoCompactRule): string {
  const configDir = path.join(repoRoot, 'examples', 'acp-agent')
  const configPath = path.join(configDir, rule ? `agentdeck-${randomBytes(8).toString('hex')}.cordis.yml` : 'agentdeck.cordis.yml')
  fs.mkdirSync(configDir, { recursive: true })
  ensureWin32PwshLink(repoRoot)
  const composition = ACP_COMPOSITION.replace(CREDENTIALS_CONFIG_MARKER, credentials ? dshCredentialsRedirectYaml('  ', credentials.documentPath) : '')
  const compactConfig = rule?.mode === 'on' ? `auto: true\n    thresholdRatio: ${rule.threshold / 100}` : 'auto: false\n    thresholdRatio: 0.8'
  fs.writeFileSync(
    configPath,
    rule ? composition.replace('thresholdRatio: 0.8', compactConfig) : composition,
    { encoding: 'utf8', ...(rule ? { mode: 0o600, flag: 'wx' } : {}) }
  )
  return configPath
}
