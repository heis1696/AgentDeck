// Git UI 阶段 4 统一错误分类冒烟测试：
// 覆盖 shared 元数据穷举、classifyGitStderr 全部正反规则、main 统一判定、
// 渲染层 gitErrorTitle/gitErrorHint 纯函数以及 ErrorBanner JSDOM 渲染验证。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const parent = fs.realpathSync(os.tmpdir())
const temp = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'agentdeck-git-ui-errors-')))

const VALID_KINDS = new Set([
  'param', 'access', 'state', 'conflict', 'dirty', 'auth', 'identity',
  'cancelled', 'timeout', 'git', 'ai', 'missing', 'unsupported'
])

const EXPECTED_TIMEOUT_HINT =
  '操作超时：请检查网络连接、VPN/代理配置或远端服务状态后重试；大仓拉取已下载的 Git 对象会保存在本地，重新拉取无需从头下载。'

let window
try {
  window = new JSDOM('<div id=app></div>', { url: 'http://localhost/', pretendToBeVisual: true }).window
  for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent']) {
    globalThis[key] = window[key]
  }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator })
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  window.PointerEvent ||= window.MouseEvent
  window.HTMLElement.prototype.setPointerCapture ||= () => {}
  window.HTMLElement.prototype.releasePointerCapture ||= () => {}

  const outfile = path.join(temp, 'git-ui-errors.cjs')
  await build({
    stdin: {
      contents: `
        export * from './src/shared/git-ui'
        export { classifyFailure, resolveErrorCode, toGitFailure } from './src/main/git-ui/git-errors'
        export { gitErrorTitle, gitErrorHint, isWarnGitError, authBannerHint } from './src/renderer/src/components/git/gitErrorText'
        export { ErrorBanner } from './src/renderer/src/components/git/GitBanners'
        export { act, createElement } from 'react'
        export { createRoot } from 'react-dom/client'
      `,
      resolveDir: root,
      loader: 'tsx'
    },
    plugins: [{
      name: 'electron-stub',
      setup(builder) {
        builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
        builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export const ipcMain = { handle: () => {} }; export const safeStorage = { isEncryptionAvailable: () => false }'
        }))
      }
    }],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    outfile
  })

  const load = createRequire(import.meta.url)
  const mod = load(outfile)
  const {
    GIT_UI_ERROR_CODES,
    GIT_UI_ERROR_META,
    describeGitUiError,
    classifyGitStderr,
    classifyFailure,
    resolveErrorCode,
    toGitFailure,
    gitErrorTitle,
    gitErrorHint,
    ErrorBanner,
    act,
    createElement,
    createRoot
  } = mod

  const groups = []
  function runGroup(name, fn) {
    fn()
    console.log(`[ok] ${name}`)
    groups.push(name)
  }

  // ① 元数据表完整性与字段校验
  runGroup('meta-catalog-17-codes', () => {
    assert.equal(GIT_UI_ERROR_CODES.length, 17, 'GIT_UI_ERROR_CODES 应为 17 项')
    assert.equal(new Set(GIT_UI_ERROR_CODES).size, 17, 'GIT_UI_ERROR_CODES 不得重复')
    assert.deepEqual(
      [...Object.keys(GIT_UI_ERROR_META)].sort(),
      [...GIT_UI_ERROR_CODES].sort(),
      'GIT_UI_ERROR_META 键集合必须与 GIT_UI_ERROR_CODES 完全一致'
    )
    for (const code of GIT_UI_ERROR_CODES) {
      const meta = GIT_UI_ERROR_META[code]
      assert.equal(meta.code, code)
      assert.ok(VALID_KINDS.has(meta.kind), `非法 kind: ${meta.kind}`)
      assert.equal(typeof meta.title, 'string')
      assert.ok(meta.title.trim().length > 0, `${code} title 不能为空`)
      assert.equal(typeof meta.hint, 'string')
      assert.ok(meta.hint.trim().length > 0, `${code} hint 不能为空`)
      assert.equal(typeof meta.retryable, 'boolean')
      assert.deepEqual(describeGitUiError(code), meta)
    }
  })

  // ② classifyGitStderr 每条规则正反各一例 + 优先级 / overwriteKind / fallback
  runGroup('classify-git-stderr-rules', () => {
    const cases = [
      // timeout
      ['fatal: Git command timed out after 120000 ms', { code: 'timeout', timedOut: true }],
      ['unrelated message about timing without match', { code: 'git-failed' }],
      // no-git-identity
      ['Author identity unknown\n*** Please tell me who you are.', { code: 'no-git-identity' }],
      ['fatal: unable to auto-detect email address (got user@host)', { code: 'no-git-identity' }],
      ['fatal: empty ident name (for <a@b.c>) not allowed', { code: 'no-git-identity' }],
      ['user.name configured properly', { code: 'git-failed' }],
      // not-a-repo
      ['fatal: not a git repository (or any of the parent directories): .git', { code: 'not-a-repo' }],
      ['initialized empty repository', { code: 'git-failed' }],
      // not-found
      ['fatal: bad object deadbeef', { code: 'not-found' }],
      ["fatal: ambiguous argument 'nope': unknown revision or path not in the working tree.", { code: 'not-found' }],
      ["fatal: invalid object name 'refs/heads/nope'.", { code: 'not-found' }],
      ["fatal: bad revision 'nope..HEAD'", { code: 'not-found' }],
      ["error: pathspec 'missing.txt' did not match any file(s) known to git", { code: 'not-found' }],
      ['ordinary file diff output', { code: 'git-failed' }],
      // dirty-worktree (tracked & untracked)
      ['error: The following untracked working tree files would be overwritten by merge:\n\ta.txt', { code: 'dirty-worktree', overwriteKind: 'untracked' }],
      ['error: Your local changes to the following files would be overwritten by checkout:\n\ta.txt', { code: 'dirty-worktree' }],
      ['Please commit your changes or stash them before you switch branches.', { code: 'dirty-worktree' }],
      ['error: cannot pull with rebase: You have unstaged changes.', { code: 'dirty-worktree' }],
      ['working tree clean', { code: 'git-failed' }],
      // conflict
      ['CONFLICT (content): Merge conflict in src/index.ts', { code: 'conflict' }],
      ['Automatic merge failed; fix conflicts and then commit the result.', { code: 'conflict' }],
      ['error: could not apply 1234567... feat: change', { code: 'conflict' }],
      ['merged cleanly without issues', { code: 'git-failed' }],
      // stale-ref
      ["fatal: cannot lock ref 'refs/heads/main': is at 1111111 but expected 2222222", { code: 'stale-ref' }],
      ["fatal: update_ref failed for ref 'refs/heads/a': reference already exists", { code: 'stale-ref' }],
      ['branch updated successfully', { code: 'git-failed' }],
      // auth-required
      ["fatal: Authentication failed for 'https://git.example.com/repo.git'", { code: 'auth-required' }],
      ["fatal: could not read Username for 'https://git.example.com': terminal prompts disabled", { code: 'auth-required' }],
      ['fatal: unable to access https://example.com/: The requested URL returned error: 403', { code: 'auth-required' }],
      ['fatal: unable to access https://example.com/: The requested URL returned error: 401', { code: 'auth-required' }],
      ['Permission denied (publickey).', { code: 'auth-required' }],
      ['Host key verification failed.', { code: 'auth-required' }],
      ['remote: Invalid username or password.', { code: 'auth-required' }],
      ['remote: HTTP 200 OK', { code: 'git-failed' }],
      // index.lock -> git-failed
      ["fatal: Unable to create '/repo/.git/index.lock': File exists.", { code: 'git-failed' }],
      // push rejected -> git-failed
      ['error: failed to push some refs to origin\n! [rejected] main -> main (non-fast-forward)\nhint: Updates were rejected because the tip of your current branch is behind (fetch first)', { code: 'git-failed' }],
    ]
    for (const [stderr, expected] of cases) {
      assert.deepEqual(classifyGitStderr(stderr), expected, `classifyGitStderr mismatch for: ${stderr}`)
    }
    // 大小写不敏感与优先级、自定义 fallback
    assert.deepEqual(classifyGitStderr('OPERATION TIMED OUT\nCONFLICT (content)'), { code: 'timeout', timedOut: true })
    assert.deepEqual(classifyGitStderr('nothing special', 'unsupported'), { code: 'unsupported' })
    assert.deepEqual(classifyGitStderr('', 'not-found'), { code: 'not-found' })
  })

  // ②.5 主进程 git-errors.ts 收口函数验证
  runGroup('main-git-errors-helpers', () => {
    assert.equal(classifyFailure({ stderr: '', timedOut: true }), 'timeout')
    assert.equal(classifyFailure({ stderr: 'fatal: not a git repository' }), 'not-a-repo')
    assert.equal(classifyFailure({ stderr: 'unknown err' }, 'bad-request'), 'bad-request')
    assert.equal(resolveErrorCode({ code: 'stale-ref' }), 'stale-ref')
    assert.equal(resolveErrorCode({ code: 'ENOENT' }), 'git-failed')
    assert.equal(resolveErrorCode(new Error('boom')), 'git-failed')
    const wrapped = toGitFailure({ code: 'cancelled', message: 'https://user:secret@host/repo', outputId: 'out-1', interruptedWrite: true })
    assert.equal(wrapped.ok, false)
    assert.equal(wrapped.code, 'cancelled')
    assert.equal(wrapped.cancelled, true)
    assert.equal(wrapped.interruptedWrite, true)
    assert.equal(wrapped.outputId, 'out-1')
    assert.doesNotMatch(wrapped.error, /secret/)
  })

  // ③ gitErrorTitle / gitErrorHint 对全部 17 码返回预期
  runGroup('renderer-error-text-17-codes', () => {
    for (const code of GIT_UI_ERROR_CODES) {
      const title = gitErrorTitle(code, '合并分支')
      assert.equal(typeof title, 'string')
      assert.ok(title.length > 0, `gitErrorTitle(${code}) 不能为空`)
      const hint = gitErrorHint({ ok: false, code, error: 'err' })
      if (code === 'git-failed' || code === 'cancelled') {
        assert.equal(hint, undefined, `gitErrorHint(${code}) 应为 undefined`)
      } else {
        assert.equal(typeof hint, 'string', `gitErrorHint(${code}) 应为字符串`)
        assert.ok(hint.trim().length > 0, `gitErrorHint(${code}) 不能为空`)
      }
    }
    assert.equal(gitErrorTitle('git-failed', '合并分支'), '合并分支失败')
    assert.equal(gitErrorTitle('timeout', '拉取'), '拉取超时')
    assert.equal(gitErrorTitle('conflict', '变基'), '变基产生冲突')
    assert.equal(gitErrorTitle('auth-required', '获取'), '获取 · 凭据失效')
    assert.equal(gitErrorTitle('stale-ref', '合并分支'), '合并分支 · 已被改动')
    assert.equal(gitErrorTitle('git-failed', '拉取', { interruptedWrite: true }), '拉取写入中断')
    assert.equal(gitErrorTitle('git-failed', '拉取', { staleLockDetected: true }), '拉取遇死锁')
    assert.equal(gitErrorHint({ ok: false, code: 'timeout', error: 'timed out' }), EXPECTED_TIMEOUT_HINT)
  })

  // ④ UI ErrorBanner 渲染验证
  const host = document.querySelector('#app')
  const app = createRoot(host)
  const renderBanner = (failure) => act(async () => {
    app.render(createElement(ErrorBanner, { failure, dismiss: () => {} }))
  })

  await (async () => {
    // (a) stale-ref
    await renderBanner({ ok: false, code: 'stale-ref', error: 'ref changed', operation: '合并分支' })
    let banner = host.querySelector('.gw-error-banner[role=alert]')
    assert.ok(banner, '应渲染 .gw-error-banner')
    const pill = banner.querySelector('.gw-error-pill')
    assert.ok(pill, '应渲染胶囊 .gw-error-pill')
    assert.match(pill.textContent, /已被改动/)
    assert.ok(pill.classList.contains('is-warn'), 'stale-ref 胶囊应带 .is-warn')
    let hintRow = banner.querySelector('.gw-error-hint')
    assert.ok(hintRow, 'stale-ref 应渲染 .gw-error-hint')
    assert.match(hintRow.textContent, /处置建议/)
    assert.match(hintRow.textContent, /刷新后重新选择目标/)
    assert.equal(hintRow.querySelector('.gw-error-code')?.textContent.trim(), 'stale-ref')

    // (b) timeout
    await renderBanner({ ok: false, code: 'timeout', error: 'timed out', operation: '拉取' })
    banner = host.querySelector('.gw-error-banner[role=alert]')
    assert.match(banner.querySelector('.gw-error-pill')?.textContent || '', /拉取超时/)
    hintRow = banner.querySelector('.gw-error-hint')
    assert.ok(hintRow, 'timeout 应渲染 .gw-error-hint')
    assert.ok(hintRow.textContent.includes(EXPECTED_TIMEOUT_HINT), 'timeout 建议行应包含既有超时文案')
    assert.equal(hintRow.querySelector('.gw-error-code')?.textContent.trim(), 'timeout')

    // (c) git-failed
    await renderBanner({ ok: false, code: 'git-failed', error: 'boom', operation: '合并分支' })
    banner = host.querySelector('.gw-error-banner[role=alert]')
    assert.equal(banner.querySelector('.gw-error-pill')?.textContent.trim(), '合并分支失败')
    assert.ok(banner.querySelector('.gw-error-hint') === null, 'git-failed 不应渲染 .gw-error-hint 行')

    // unmount
    await act(async () => { app.unmount() })
    console.log('[ok] ui-error-banner-rendering')
    groups.push('ui-error-banner-rendering')
  })()

  console.log(`✅ GIT UI ERRORS SMOKE PASSED (${groups.length}/5 groups)`)
} catch (error) {
  console.error('✗ GIT UI ERRORS SMOKE FAILED:', error)
  process.exitCode = 1
} finally {
  if (window) window.close()
  fs.rmSync(temp, { recursive: true, force: true })
  if (!process.exitCode) process.exit(0)
}
