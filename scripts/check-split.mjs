#!/usr/bin/env node
// 大文件拆分核对：证明「只是搬家」。
//   node scripts/check-split.mjs src/main/git.ts                # 与 HEAD 对比
//   node scripts/check-split.mjs src/main/git.ts --base <ref>   # 与指定提交对比
//   node scripts/check-split.mjs src/main/git.ts --base-file <路径>
//
// 核对三件事：门面导出的名字不多不少；原文件每个顶层声明在 X.ts 或 X/ 里原样存在；注释没有丢。
// 有意改写的声明会列出来，由审核人逐条看，退出码为 1。
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { moduleGroup } from './lib/source-mutation.mjs';

const root = path.resolve(import.meta.dirname, '..');
const [file, ...rest] = process.argv.slice(2);
const option = (name) => { const i = rest.indexOf(name); return i < 0 ? undefined : rest[i + 1]; };
if (!file) { console.error('用法：node scripts/check-split.mjs <文件> [--base ref | --base-file 路径]'); process.exit(2); }

const lf = (text) => text.replace(/\r\n/g, '\n');
const parse = (name, text) => ts.createSourceFile(name, lf(text), ts.ScriptTarget.Latest, true, name.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
const baseText = option('--base-file')
  ? readFileSync(option('--base-file'), 'utf8')
  : execFileSync('git', ['show', `${option('--base') ?? 'HEAD'}:${file}`], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });

const isExported = (node) => !!node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
const namesOf = (node) => ts.isVariableStatement(node)
  ? node.declarationList.declarations.map((d) => d.name.getText())
  : node.name ? [node.name.getText()] : [];

function exportsOf(source, full, seen = new Set()) {
  const names = new Set();
  if (seen.has(full)) return names;
  seen.add(full);
  for (const node of source.statements) {
    if (ts.isExportDeclaration(node)) {
      if (node.exportClause && ts.isNamedExports(node.exportClause)) for (const e of node.exportClause.elements) names.add(e.name.text);
      else if (!node.exportClause && node.moduleSpecifier) {
        const base = path.resolve(path.dirname(full), node.moduleSpecifier.text);
        const hit = [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')].find((p) => existsSync(p));
        if (hit) for (const name of exportsOf(parse(hit, readFileSync(hit, 'utf8')), hit, seen)) names.add(name);
      }
    } else if (isExported(node)) for (const name of namesOf(node)) names.add(name);
  }
  return names;
}

const body = (node) => node.getText().replace(/^export (default )?/, '');
const commentLines = (text) => lf(text).split('\n').map((l) => l.trim()).filter((l) => /^(\/\/|\/\*|\*)/.test(l) && l.length > 6);

const full = path.join(root, file);
const base = parse(file, baseText);
const group = moduleGroup(file, root);
const parts = group.map((f) => ({ f, source: parse(f, readFileSync(f, 'utf8')) }));
const problems = [];

const before = exportsOf(base, full);
const after = exportsOf(parts.find((p) => path.normalize(p.f) === path.normalize(full)).source, full);
for (const name of before) if (!after.has(name)) problems.push(`门面少了导出：${name}`);
for (const name of after) if (!before.has(name)) problems.push(`门面多了导出：${name}`);

const available = new Map();
for (const { source } of parts) for (const node of source.statements) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) continue;
  const key = body(node);
  available.set(key, (available.get(key) ?? 0) + 1);
}
let moved = 0;
for (const node of base.statements) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) continue;
  const key = body(node);
  if (available.get(key)) { available.set(key, available.get(key) - 1); moved++; }
  else problems.push(`声明缺失或被改写：${namesOf(node).join('、') || key.slice(0, 60)}`);
}
for (const [key, count] of available) if (count > 0) problems.push(`新增或重复的声明：${key.split('\n')[0].slice(0, 100)}`);

const comments = new Map();
for (const { source } of parts) for (const line of commentLines(source.text)) comments.set(line, (comments.get(line) ?? 0) + 1);
for (const line of commentLines(baseText)) {
  if (comments.get(line)) comments.set(line, comments.get(line) - 1);
  else problems.push(`注释丢失：${line.slice(0, 100)}`);
}

console.log(`${file}：${lf(baseText).split('\n').length - 1} 行 → ${parts.map((p) => `${path.relative(root, p.f).replace(/\\/g, '/')} ${p.source.text.split('\n').length - 1}`).join('，')}`);
console.log(`原样保留 ${moved} 个顶层声明，导出 ${after.size} 个`);
for (const problem of problems) console.log(`✗ ${problem}`);
if (problems.length) process.exitCode = 1;
else console.log('✓ 纯搬迁：导出、声明、注释全部一致');
