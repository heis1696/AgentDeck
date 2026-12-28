// 变异测试与打桩的源码定位。大文件拆分约定：X.ts 保留为门面，实现放进同名目录 X/。
// 测试仍按 X.ts 声明定位点，这里在 X.ts 与 X/ 下所有文件里找到唯一命中的那一个，
// 因此把代码从 X.ts 搬进 X/ 不需要改测试；定位点消失或出现多处则报「变异过期」。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const normalize = (text) => text.replace(/\r\n/g, '\n');

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

const sourceCache = new Map();
function sourceFiles(root) {
  if (!sourceCache.has(root)) sourceCache.set(root, walk(path.join(root, 'src')));
  return sourceCache.get(root);
}

/** file 可以是仓库相对路径、路径后缀（main/inner-council.ts）或文件名（git.ts）。返回门面与同名目录下的全部文件。 */
export function moduleGroup(file, root = process.cwd()) {
  const suffix = `/${file.replace(/\\/g, '/')}`;
  const facades = sourceFiles(root).filter((full) => full.replace(/\\/g, '/').endsWith(suffix));
  return facades.flatMap((facade) => {
    const dir = facade.replace(/\.tsx?$/, '');
    return existsSync(dir) && statSync(dir).isDirectory() ? [facade, ...walk(dir)] : [facade];
  });
}

/** 依次应用 [查找, 替换]，每个查找文本必须在模块组内恰好出现一次。返回 绝对路径 → 改后内容。 */
export function mutateGroup(id, file, pairs, root = process.cwd()) {
  const contents = new Map(moduleGroup(file, root).map((full) => [full, normalize(readFileSync(full, 'utf8'))]));
  const changed = new Map();
  for (const [find, replacement] of pairs) {
    const hits = [...contents].map(([full, text]) => [full, text.split(find)]).filter(([, parts]) => parts.length > 1);
    const matches = hits.reduce((sum, [, parts]) => sum + parts.length - 1, 0);
    if (matches !== 1) throw new Error(`变异过期: ${id} (${matches} matches in ${file})`);
    const [full, parts] = hits[0];
    const next = parts.join(replacement);
    contents.set(full, next);
    changed.set(full, next);
  }
  return changed;
}

/** esbuild 插件：打包时用改后的内容替换命中的源文件。 */
export function mutationPlugin(id, file, pairs, root = process.cwd()) {
  return {
    name: `mutate-${id}`,
    setup(builder) {
      const changed = mutateGroup(id, file, pairs, root);
      builder.onLoad({ filter: /\.tsx?$/ }, (args) => {
        const contents = changed.get(path.normalize(args.path));
        return contents === undefined ? undefined : { contents, loader: args.path.endsWith('x') ? 'tsx' : 'ts' };
      });
    },
  };
}
