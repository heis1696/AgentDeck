#!/usr/bin/env node
// 静态检查：scripts/**/*.mjs 不允许把 DOM 节点直接传给 node:assert 的比较函数。
// 断言失败时 node:assert 会把整个节点（连带 document/window/React fiber）展开成文本做差异比对，
// 内存随行数平方增长，单个节点曾占到 73GB；--max-old-space-size 限不住。
// 正确写法：先算布尔值再断言，如 assert.ok(X === null, 文案)。无基线、无豁免，命中退出 1。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const COMPARE_FNS = new Set([
  'equal', 'strictEqual', 'notEqual', 'notStrictEqual',
  'deepEqual', 'deepStrictEqual', 'notDeepEqual', 'notDeepStrictEqual',
]);
// 无歧义返回单个节点的 DOM 方法
const NODE_CALLS = new Set(['querySelector', 'getElementById', 'closest']);
// 无歧义返回节点集合的 DOM 方法
const COLLECTION_CALLS = new Set(['querySelectorAll', 'getElementsByTagName', 'getElementsByClassName', 'getElementsByName']);
// 无歧义返回节点的 DOM 属性（.host/.parent/.target/.body 等歧义名不在列）
const NODE_PROPS = new Set([
  'activeElement', 'parentElement', 'parentNode', 'firstElementChild', 'lastElementChild', 'firstChild', 'lastChild',
  'nextElementSibling', 'previousElementSibling', 'nextSibling', 'previousSibling',
  'ownerDocument', 'documentElement', 'defaultView', 'offsetParent', 'frameElement', 'contentDocument',
]);
// 返回节点集合的 DOM 属性
const COLLECTION_PROPS = new Set(['children', 'childNodes']);
// 顶层 DOM 全局标识
const NODE_IDENTIFIERS = new Set(['document', 'window']);
const ASSERT_SOURCES = /^node:assert(\/strict)?$/;

// —— AST 工具 ————————————————————————————————————————————————————————

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

// 括号、as/非空断言、await 都不改变表达式取值
function unwrap(node) {
  let e = node;
  while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isTypeAssertionExpression(e)
    || ts.isNonNullExpression(e) || ts.isAwaitExpression(e) || ts.isSatisfiesExpression(e))) {
    e = e.expression;
  }
  return e;
}

// 表达式求值是不是节点或节点集合：'node' | 'collection' | null。vars 记录由节点表达式初始化的变量名。
function classify(expr, vars) {
  const e = unwrap(expr);
  if (!e) return null;
  if (ts.isIdentifier(e)) {
    if (NODE_IDENTIFIERS.has(e.text)) return 'node';
    return vars.get(e.text) ?? null;
  }
  if (ts.isCallExpression(e)) {
    const callee = unwrap(e.expression);
    if (callee && ts.isPropertyAccessExpression(callee)) {
      if (NODE_CALLS.has(callee.name.text)) return 'node';
      if (COLLECTION_CALLS.has(callee.name.text)) return 'collection';
      // Array.from(节点集合) 还是节点集合
      if (callee.name.text === 'from' && unwrap(callee.expression)?.text === 'Array') {
        const inner = classify(e.arguments[0], vars);
        return inner ? 'collection' : null;
      }
    }
    return null;
  }
  if (ts.isPropertyAccessExpression(e)) {
    if (NODE_PROPS.has(e.name.text)) return 'node';
    if (COLLECTION_PROPS.has(e.name.text)) return 'collection';
    return null;
  }
  // 节点集合取下标（rows[0]）得到的还是节点
  if (ts.isElementAccessExpression(e)) return classify(e.expression, vars) ? 'node' : null;
  if (ts.isSpreadElement(e)) return classify(e.expression, vars);
  if (ts.isArrayLiteralExpression(e)) {
    return e.elements.some((el) => ts.isSpreadElement(el) && classify(el, vars)) ? 'collection' : null;
  }
  return null;
}

// 本文件里 assert 的绑定形态：ns 记录「宿主.比较函数」的宿主名（含 strict 与否），fns 记录解构出的比较函数别名。
function collectAssertBindings(sf) {
  const ns = new Map();
  const fns = new Map();
  const noteNamespace = (name, strict) => { if (name) ns.set(name, strict); };
  walk(sf, (node) => {
    if (ts.isImportDeclaration(node) && ASSERT_SOURCES.test(node.moduleSpecifier.text)) {
      const strict = /strict$/.test(node.moduleSpecifier.text);
      const clause = node.importClause;
      if (!clause) return;
      noteNamespace(clause.name?.text, strict);
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) noteNamespace(bindings.name.text, strict);
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const imported = el.propertyName?.text ?? el.name.text;
          if (imported === 'strict') noteNamespace(el.name.text, true);
          else if (COMPARE_FNS.has(imported)) fns.set(el.name.text, { fn: imported, strict });
        }
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)
      && ts.isIdentifier(node.initializer.expression) && node.initializer.expression.text === 'require'
      && ts.isStringLiteral(unwrap(node.initializer.arguments[0]))
      && ASSERT_SOURCES.test(unwrap(node.initializer.arguments[0]).text)) {
      const strict = /strict$/.test(unwrap(node.initializer.arguments[0]).text);
      if (ts.isIdentifier(node.name)) noteNamespace(node.name.text, strict);
      if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          const imported = el.propertyName?.text ?? el.name.text;
          if (imported === 'strict') noteNamespace(el.name.text, true);
          else if (COMPARE_FNS.has(imported)) fns.set(el.name.text, { fn: imported, strict });
        }
      }
    }
  });
  return { ns, fns };
}

// 是否为 assert 比较函数调用；是则返回该绑定的比较函数名与 strict 与否
function matchCompareCall(node, bindings) {
  if (!ts.isCallExpression(node) || node.arguments.length < 2) return null;
  if (ts.isSpreadElement(node.arguments[0]) || ts.isSpreadElement(node.arguments[1])) return null;
  const callee = unwrap(node.expression);
  if (ts.isIdentifier(callee)) return bindings.fns.get(callee.text) ?? null;
  if (ts.isPropertyAccessExpression(callee) && COMPARE_FNS.has(callee.name.text)) {
    let base = callee.expression;
    while (base && ts.isPropertyAccessExpression(unwrap(base))) base = unwrap(base).expression;
    const root = unwrap(base);
    if (root && ts.isIdentifier(root) && bindings.ns.has(root.text)) {
      return { fn: callee.name.text, strict: bindings.ns.get(root.text) };
    }
  }
  return null;
}

function nullishLiteral(expr, sf) {
  const text = unwrap(expr)?.getText(sf);
  return text === 'null' || text === 'undefined' ? text : null;
}

export function detect(source, file = 'inline.mjs') {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, /* setParentNodes */ true, ts.ScriptKind.JS);
  const bindings = collectAssertBindings(sf);
  // 收集「由节点表达式（或已判定变量的成员）初始化」的变量，不动点收敛
  const vars = new Map();
  const work = [];
  walk(sf, (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name)) work.push({ name: node.name.text, kind: () => classify(node.initializer, vars) });
      if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          const prop = el.propertyName?.text ?? el.name.text;
          work.push({
            name: el.name.text,
            kind: () => {
              const of = classify(node.initializer, vars);
              return of && (NODE_PROPS.has(prop) ? 'node' : COLLECTION_PROPS.has(prop) ? 'collection' : null);
            },
          });
        }
      }
    }
    if (ts.isAssignmentExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
      work.push({ name: node.left.text, kind: () => classify(node.right, vars) });
    }
  });
  for (let dirty = true; dirty;) {
    dirty = false;
    for (const item of work) {
      if (vars.has(item.name)) continue;
      const kind = item.kind();
      if (kind) { vars.set(item.name, kind); dirty = true; }
    }
  }
  const hits = [];
  walk(sf, (node) => {
    const binding = matchCompareCall(node, bindings);
    if (!binding) return;
    const argKinds = [classify(node.arguments[0], vars), classify(node.arguments[1], vars)];
    if (!argKinds[0] && !argKinds[1]) return;
    hits.push({ node, fn: binding.fn, strict: binding.strict, argKinds, file });
  });
  return { sf, hits };
}

// —— 改法建议 ————————————————————————————————————————————————————————

function flatText(expr, sf, source) {
  return source.slice(expr.getStart(sf), expr.getEnd()).replace(/\s*[\r\n]+\s*/g, ' ');
}

function quoteMessage(text) {
  if (!text.includes("'") && !text.includes('\\')) return `'${text}'`;
  if (!text.includes('"') && !text.includes('\\')) return `"${text}"`;
  if (!text.includes('`') && !text.includes('\\') && !text.includes('${')) return `\`${text}\``;
  return null;
}

// 返回 { start, end, text }：start/end 是原调用的替换区间，text 是 assert.ok(…) 的完整替身
export function suggestFor(hit, sf, source) {
  const args = hit.node.arguments;
  let a = args[0];
  let b = args[1];
  if (nullishLiteral(a, sf) && !nullishLiteral(b, sf)) [a, b] = [b, a]; // 节点在前，null/undefined 字面量在后
  const neg = hit.fn.startsWith('not');
  const op = hit.strict ? (neg ? '!==' : '===') : (neg ? '!=' : '==');
  const ta = flatText(a, sf, source);
  const tb = flatText(b, sf, source);
  const extra = args.slice(2);
  let msg = null;
  if (extra.length) {
    msg = source.slice(extra[0].getStart(sf), extra[extra.length - 1].getEnd());
  } else {
    const lit = nullishLiteral(b, sf);
    const what = lit ?? tb;
    msg = quoteMessage(`${ta} ${neg ? '不应' : '应'}为 ${what}`) ?? `'DOM 节点比较失败'`;
  }
  return { start: hit.node.getStart(sf), end: hit.node.getEnd(), text: `assert.ok(${ta} ${op} ${tb}${msg ? `, ${msg}` : ''})`, fn: hit.fn, op };
}

// —— 自检：内联正反例，保证检查本身有效 ————————————————————————————————

const POSITIVE_CASES = [
  { src: "import assert from 'node:assert/strict';\nassert.equal(host.querySelector('#a'), null);", want: 1 },
  { src: "import assert from 'node:assert/strict';\nconst el = root.getElementById('b');\nassert.strictEqual(el, null);", want: 1 },
  { src: "import assert from 'node:assert/strict';\nassert.notEqual(btn?.closest('.x'), null, '要能找到');", want: 1 },
  { src: "import assert from 'node:assert/strict';\nassert.equal(document.activeElement, trigger);", want: 1 },
  { src: "import assert from 'node:assert/strict';\nconst row = tr.parentElement;\nassert.equal(row, null);", want: 1 },
  { src: "import assert from 'node:assert/strict';\nconst rows = list.querySelectorAll('tr');\nassert.notStrictEqual(rows[0], undefined);", want: 1 },
  { src: "import assert from 'node:assert/strict';\nassert.deepEqual([...host.querySelectorAll('i')], []);", want: 1 },
  { src: "import assert from 'node:assert/strict';\nassert.equal((host.querySelector('.c')), null);", want: 1 },
  { src: "import assert from 'node:assert/strict';\nassert.equal(\n  document.activeElement,\n  null,\n);", want: 1 },
  { src: "import { strict as assert } from 'node:assert';\nconst el = host.querySelector('.x');\nassert.equal(el, null);", want: 1 },
  { src: "const assert = require('node:assert/strict');\nconst el = host.querySelector('.x');\nassert.equal(el, null);", want: 1 },
  { src: "const { equal } = require('node:assert/strict');\nconst el = host.querySelector('.x');\nequal(el, null);", want: 1 },
  // 宽松导入：equal(x, null) 对 undefined 也成立，建议用 ==
  { src: "import assert from 'node:assert';\nconst el = host.querySelector('.x');\nassert.equal(el, null);", want: 1, loose: true },
];
const NEGATIVE_CASES = [
  "import assert from 'node:assert/strict';\nassert.equal(host.querySelector('.x')?.textContent, 'a');",
  "import assert from 'node:assert/strict';\nassert.equal(list.querySelectorAll('i').length, 2);",
  "import assert from 'node:assert/strict';\nconst t = host.querySelector('.x')?.textContent;\nassert.equal(t, null);",
  "import assert from 'node:assert/strict';\nassert.ok(el === null);",
  "import assert from 'node:assert/strict';\nconst n = list.querySelectorAll('i').length;\nassert.equal(n, 0);",
  "import assert from 'node:assert/strict';\nassert.equal(res.body, null);",
  "import assert from 'node:assert/strict';\nassert.equal(el.getAttribute('x'), null);",
  "import assert from 'node:assert/strict';\nassert.equal(payload.name, null);",
  "import assert from 'node:assert/strict';\nassert.equal(win.parent, win);",
  "import assert from 'node:assert/strict';\nassert.equal(cfg.host, 'localhost');",
];

function selfTest() {
  const problems = [];
  for (const { src, want, loose } of POSITIVE_CASES) {
    const { sf, hits } = detect(src);
    if (hits.length !== want) { problems.push(`正例漏检（${hits.length}/${want}）：${src.split('\n')[1]}`); continue; }
    const { text, op } = suggestFor(hits[0], sf, src);
    const neg = hits[0].fn.startsWith('not');
    const expected = loose ? (neg ? '!=' : '==') : (neg ? '!==' : '===');
    if (op !== expected) problems.push(`严格/宽松判断错了：期望 ${expected}，建议 ${text}`);
    // 建议文本必须可解析且替换后不再命中
    const start = hits[0].node.getStart(sf);
    const after = detect(src.slice(0, start) + text + src.slice(hits[0].node.getEnd()));
    if (after.hits.length) problems.push(`替换后仍命中：${text}`);
  }
  for (const src of NEGATIVE_CASES) {
    const { hits } = detect(src);
    if (hits.length) problems.push(`负例误报：${src.split('\n').pop()} → ${hits.length} 处`);
  }
  if (problems.length) {
    console.error('✗ check-smoke-asserts 自检失败：');
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(2);
  }
}

// —— 扫描 scripts/**/*.mjs ————————————————————————————————————————————————

function listMjs(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listMjs(full));
    else if (name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

function main() {
  selfTest();
  const scriptsDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptsDir, '..');
  const problems = [];
  for (const file of listMjs(scriptsDir)) {
    const source = readFileSync(file, 'utf8');
    const { sf, hits } = detect(source, file);
    for (const hit of hits) {
      const line = ts.getLineAndCharacterOfPosition(sf, hit.node.getStart(sf)).line + 1;
      const original = flatText(hit.node, sf, source);
      const { text } = suggestFor(hit, sf, source);
      problems.push(`${relative(repoRoot, file).replaceAll('\\', '/')}:${line}: ${original}\n    改为 ${text}`);
    }
  }
  if (problems.length) {
    console.error(`✗ 发现 ${problems.length} 处把 DOM 节点直接传给 assert 比较函数（失败时会展开整棵文档、内存爆炸）：`);
    for (const problem of problems) console.error(problem);
    console.error('  改法：先算布尔值再断言，如 assert.ok(X === null, 文案)；not 系列用 !==。');
    process.exit(1);
  }
  console.log(`✓ scripts/**/*.mjs 无 DOM 节点直传 assert 比较函数（自检 ${POSITIVE_CASES.length} 正例 / ${NEGATIVE_CASES.length} 负例通过）`);
}

const isMain = process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isMain) main();
