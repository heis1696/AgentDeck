// smoke 选测依赖图：smoke 脚本 → 直接引用的 src / fixtures → esbuild metafile 给出的 import 链。
// 纯类型 import 会被 esbuild 擦除，不计入链路：类型面由 typecheck 兜底。
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

const CODE_RE = /\.(tsx?|mjs|cjs)$/;
const REF_EXTENSIONS = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'];

function walk(root, rel) {
  return readdirSync(join(root, rel), { withFileTypes: true }).flatMap((entry) => {
    const child = `${rel}/${entry.name}`;
    return entry.isDirectory() ? walk(root, child) : [child];
  });
}

export function listSmokes(root) {
  return readdirSync(join(root, 'scripts')).filter((f) => /^smoke-.*\.mjs$/.test(f)).sort();
}

async function importGraph(root) {
  const files = [...walk(root, 'src'), ...walk(root, 'scripts/fixtures')];
  const entryPoints = files.filter((f) => CODE_RE.test(f) && !f.endsWith('.d.ts'));
  // 非代码资源只需成为图上的节点，不需要真实内容
  const assets = {
    name: 'assets-as-nodes',
    setup(builder) {
      builder.onResolve({ filter: /\?/ }, () => ({ external: true }));
      builder.onLoad({ filter: /.*/ }, ({ path }) => (/\.([mc]?[jt]s|[jt]sx|json)$/.test(path) ? undefined : { contents: '', loader: 'empty' }));
    },
  };
  const { metafile } = await build({
    absWorkingDir: root, entryPoints, bundle: true, write: false, metafile: true, outdir: 'out/.smoke-graph',
    packages: 'external', platform: 'node', format: 'esm', logLevel: 'silent', plugins: [assets],
  });
  const graph = new Map(files.map((f) => [f, []]));
  for (const [file, input] of Object.entries(metafile.inputs)) {
    graph.set(file, input.imports.filter((i) => !i.external).map((i) => i.path));
  }
  return graph;
}

/** 脚本正文里能静态认出的引用：字面路径、path.join 分段、以及 `src/main/${name}.ts` 配合字面量枚举。 */
export function extractRefs(text, known) {
  const refs = new Set();
  const add = (base) => {
    const hit = REF_EXTENSIONS.map((ext) => base + ext).find((p) => known.has(p));
    if (hit) refs.add(hit);
  };
  for (const m of text.matchAll(/(?:src|scripts\/(?:fixtures|lib))\/[\w./-]*\w/g)) add(m[0]);
  for (const m of text.matchAll(/\.\/((?:fixtures|lib)\/[\w./-]*\w)/g)) add(`scripts/${m[1]}`);
  for (const m of text.matchAll(/(['"])(src|scripts|fixtures)\1((?:\s*,\s*(['"])[^'"\n]+\4)+)/g)) {
    const tail = [...m[3].matchAll(/['"]([^'"\n]+)['"]/g)].map((x) => x[1]).join('/');
    add(`${m[2] === 'fixtures' ? 'scripts/fixtures' : m[2]}/${tail}`);
  }
  const literals = new Set([...text.matchAll(/['"`]([\w./-]{1,120})['"`]/g)].map((m) => m[1]));
  for (const m of text.matchAll(/((?:src|scripts\/fixtures)\/[\w./-]*)\$\{[^}]+\}([\w.]*)/g)) {
    for (const literal of literals) add(m[1] + literal + m[2]);
  }
  return refs;
}

/** smoke 文件名 → Map(它触达的文件 → 最短 import 距离，直接引用为 0) */
export async function loadSmokeReach(root) {
  const graph = await importGraph(root);
  const reach = new Map();
  for (const smoke of listSmokes(root)) {
    const distance = new Map([[`scripts/${smoke}`, 0]]);
    for (const ref of extractRefs(readFileSync(join(root, 'scripts', smoke), 'utf8'), graph)) distance.set(ref, 0);
    // Map 迭代期间追加的键会继续被访问，等价于 BFS 队列
    for (const [file, depth] of distance) {
      for (const next of graph.get(file) ?? []) if (!distance.has(next)) distance.set(next, depth + 1);
    }
    reach.set(smoke, distance);
  }
  return reach;
}

/**
 * 脚本写进仓库 out/ 的产物名；同名的脚本不能同时跑。
 * 路径经变量拼接（`path.join(root, 'out', name)`）时认不出具体名字，保守取脚本里全部 js 产物名。
 */
export function sharedOutputs(text) {
  const names = new Set();
  for (const m of text.matchAll(/['"`/]out(?:\/|['"]\s*,\s*['"])([\w.-]+)/g)) names.add(m[1]);
  if (/['"]out['"]\s*(?:,\s*[\w`]|\))/.test(text) || /['"`/]out\/\$\{/.test(text) || /path\.join\(root, out\)/.test(text)) {
    for (const m of text.matchAll(/['"`](?:out\/)?([\w.-]+\.(?:cjs|mjs|js))['"`]/g)) names.add(m[1]);
  }
  return names;
}
