/**
 * 渲染层离线单文件沙箱编译器（懒加载 sucrase + 离线 React 18 UMD 运行时）。
 *
 * 特点：
 * - 零主进程依赖、零启动体积开销（全部通过动态 import 按需拆包）；
 * - 支持 HTML / SVG / JSX / TSX 独立组件 100% 离线编译与运行；
 * - 编译结果经 workspaceRegisterSandbox 托管至 127.0.0.1 独立回环源，与主渲染进程彻底跨源隔离。
 */
import { workspaceRegisterSandbox } from '../../api'

export type SandboxKind = 'html' | 'svg' | 'jsx' | 'tsx'

export function sandboxKindFor(langOrPath?: string): SandboxKind | null {
  if (!langOrPath) return null
  const token = langOrPath.toLowerCase().trim()
  const ext = token.includes('.') ? token.slice(token.lastIndexOf('.') + 1) : token
  if (ext === 'html' || ext === 'htm') return 'html'
  if (ext === 'svg') return 'svg'
  if (ext === 'tsx') return 'tsx'
  if (ext === 'jsx' || ext === 'react') return 'jsx'
  return null
}

function escapeScriptClose(source: string): string {
  return source.replace(/<\/script/gi, '<\\/script')
}

function preprocessReactSource(raw: string): { source: string; autoMountName?: string } {
  // 去掉相对样式表副作用 import（如 import './App.css'），避免独立沙箱报错
  let source = raw.replace(/^\s*import\s+['"][^'"]+\.(?:css|scss|sass|less)['"]\s*;?\s*$/gm, '')
  const hasExport = /\bexport\s+(?:default|function|const|class|let|var|\{)/.test(source)
  if (hasExport) return { source }
  // 无 export 时尝试自动定位顶层组件（App / Demo / Page / Component 等 PascalCase 声明）
  const named = source.match(/(?:function|const|let|var|class)\s+([A-Z][A-Za-z0-9_]*)\b/)
  if (named) {
    return { source: `${source}\nexport default ${named[1]};\n`, autoMountName: named[1] }
  }
  // 裸 JSX 片段（例如 <div className="box">Hello</div>）直接包成默认导出组件
  const trimmed = source.trim()
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) {
    return { source: `export default function SandboxFragment() { return (${trimmed}); }\n`, autoMountName: 'SandboxFragment' }
  }
  return { source }
}

function buildSvgSandboxHtml(svg: string, title: string, dark: boolean): string {
  const safeTitle = title.replace(/[<>&"]/g, '')
  const scheme = dark ? 'dark' : 'light'
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${safeTitle}</title>
  <style>
    :root { color-scheme: ${scheme}; }
    * { box-sizing: border-box; }
    html, body { margin: 0; width: 100%; height: 100%; display: grid; place-items: center; padding: 24px; background: Canvas; color: CanvasText; font-family: system-ui, -apple-system, sans-serif; }
    svg { max-width: 100%; max-height: 100%; height: auto; }
  </style>
</head>
<body>${svg}</body>
</html>`
}

function buildReactSandboxHtml(compiledJs: string, title: string, dark: boolean): string {
  const safeTitle = title.replace(/[<>&"]/g, '')
  const safeCode = escapeScriptClose(compiledJs)
  const scheme = dark ? 'dark' : 'light'
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${safeTitle}</title>
  <style>
    :root { color-scheme: ${scheme}; }
    * { box-sizing: border-box; }
    html, body { margin: 0; min-height: 100%; background: Canvas; color: CanvasText; font-family: system-ui, -apple-system, 'Segoe UI', 'Microsoft YaHei', sans-serif; line-height: 1.55; }
    #root { min-height: 100vh; padding: 16px; }
    .ad-sb-error { margin: 16px; padding: 14px 16px; border: 1px solid currentColor; border-radius: 8px; font-family: Consolas, monospace; white-space: pre-wrap; word-break: break-word; }
    .ad-sb-hint { opacity: 0.78; margin-top: 8px; font-family: system-ui, sans-serif; }
  </style>
  <script src="__AGENTDECK_VENDOR_BASE__/react.js"></script>
  <script src="__AGENTDECK_VENDOR_BASE__/react-dom.js"></script>
</head>
<body>
  <div id="root"></div>
  <script>
    (function () {
      var React = window.React;
      var ReactDOM = window.ReactDOM;
      var rootEl = document.getElementById('root');
      function renderError(title, detail, showDevHint) {
        var box = document.createElement('div');
        box.className = 'ad-sb-error';
        box.textContent = title + '\\n\\n' + String(detail || '');
        if (showDevHint) {
          var hint = document.createElement('div');
          hint.className = 'ad-sb-hint';
          hint.textContent = '提示：该组件依赖本地项目模块或第三方包，建议点击上方「启动 Dev Server」用项目真实编译环境运行。';
          box.appendChild(hint);
        }
        rootEl.innerHTML = '';
        rootEl.appendChild(box);
      }
      function createIconProxy() {
        return new Proxy({}, {
          get: function (_t, prop) {
            if (prop === '__esModule') return true;
            if (typeof prop !== 'string') return undefined;
            return function FallbackIcon(props) {
              var size = (props && props.size) || 16;
              return React.createElement('svg', {
                width: size,
                height: size,
                viewBox: '0 0 24 24',
                fill: 'none',
                stroke: 'currentColor',
                strokeWidth: 2,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
                className: props && props.className,
                'aria-hidden': 'true'
              }, React.createElement('circle', { cx: 12, cy: 12, r: 9 }), React.createElement('path', { d: 'M12 8v4m0 4h.01' }));
            };
          }
        });
      }
      var reactModule = Object.assign({ __esModule: true, default: React }, React);
      var reactDomModule = Object.assign({ __esModule: true, default: ReactDOM }, ReactDOM);
      var lucideModule = createIconProxy();
      function sandboxRequire(id) {
        if (id === 'react' || id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return reactModule;
        if (id === 'react-dom' || id === 'react-dom/client') return reactDomModule;
        if (id === 'lucide-react') return lucideModule;
        var err = new Error('单文件沙箱暂不支持外部依赖模块: "' + id + '"');
        err.__adMissingDep = true;
        throw err;
      }
      class SandboxErrorBoundary extends React.Component {
        constructor(props) { super(props); this.state = { error: null }; }
        static getDerivedStateFromError(error) { return { error: error }; }
        render() {
          if (this.state.error) {
            return React.createElement('div', { className: 'ad-sb-error' }, '组件渲染异常\\n\\n' + (this.state.error.stack || this.state.error.message || String(this.state.error)));
          }
          return this.props.children;
        }
      }
      try {
        var exports = {};
        var module = { exports: exports };
        var fn = new Function('require', 'module', 'exports', 'React', 'ReactDOM', ${JSON.stringify(safeCode)});
        fn(sandboxRequire, module, exports, React, ReactDOM);
        var exported = module.exports;
        var Comp = (exported && typeof exported === 'function')
          ? exported
          : (exported && typeof exported.default === 'function')
            ? exported.default
            : null;
        if (!Comp && exported && typeof exported === 'object') {
          var keys = Object.keys(exported);
          for (var i = 0; i < keys.length; i++) {
            var k = keys[i];
            if (/^[A-Z]/.test(k) && typeof exported[k] === 'function') {
              Comp = exported[k];
              break;
            }
          }
        }
        if (Comp) {
          var root = ReactDOM.createRoot(rootEl);
          root.render(React.createElement(SandboxErrorBoundary, null, React.createElement(Comp)));
        } else if (exported && React.isValidElement(exported.default || exported)) {
          var elRoot = ReactDOM.createRoot(rootEl);
          elRoot.render(React.createElement(SandboxErrorBoundary, null, exported.default || exported));
        } else {
          renderError('未找到可渲染的 React 组件导出', '请使用 export default function App() { ... } 或声明首字母大写的组件函数。', false);
        }
      } catch (err) {
        console.error(err);
        renderError('单文件沙箱运行失败', (err && (err.stack || err.message)) || String(err), Boolean(err && err.__adMissingDep));
      }
    })();
  </script>
</body>
</html>`
}

export interface SandboxCompileResult {
  ok: boolean
  url?: string
  error?: string
  durationMs?: number
}

export async function compileAndRegisterSandbox(params: {
  code: string
  kind: SandboxKind
  title?: string
  workdir?: string
  dark?: boolean
}): Promise<SandboxCompileResult> {
  const start = performance.now()
  const title = params.title || 'AgentDeck Sandbox'
  const dark = params.dark ?? !document.documentElement.classList.contains('light')

  try {
    if (params.kind === 'html') {
      const reg = await workspaceRegisterSandbox({ html: params.code, workdir: params.workdir })
      if (!reg.ok || !reg.url) return { ok: false, error: reg.error || '注册 HTML 沙箱失败' }
      return { ok: true, url: reg.url, durationMs: Math.round(performance.now() - start) }
    }
    if (params.kind === 'svg') {
      const html = buildSvgSandboxHtml(params.code, title, dark)
      const reg = await workspaceRegisterSandbox({ html, workdir: params.workdir })
      if (!reg.ok || !reg.url) return { ok: false, error: reg.error || '注册 SVG 沙箱失败' }
      return { ok: true, url: reg.url, durationMs: Math.round(performance.now() - start) }
    }

    // JSX / TSX 离线编译（离线 React 18 UMD 运行时由主进程 PreviewStaticServer 静态托管）
    const { transform } = await import('sucrase')
    const { source } = preprocessReactSource(params.code)
    const transforms: Array<'typescript' | 'jsx' | 'imports'> = params.kind === 'tsx'
      ? ['typescript', 'jsx', 'imports']
      : ['jsx', 'imports']
    const compiled = transform(source, {
      transforms,
      jsxRuntime: 'classic',
      jsxPragma: 'React.createElement',
      jsxFragmentPragma: 'React.Fragment',
      production: true
    })
    const html = buildReactSandboxHtml(compiled.code, title, dark)
    const reg = await workspaceRegisterSandbox({
      html,
      workdir: params.workdir
    })
    if (!reg.ok || !reg.url) {
      return { ok: false, error: reg.error || '注册 React 沙箱失败' }
    }
    return { ok: true, url: reg.url, durationMs: Math.round(performance.now() - start) }
  } catch (cause) {
    return {
      ok: false,
      error: cause instanceof Error ? cause.message : String(cause),
      durationMs: Math.round(performance.now() - start)
    }
  }
}
