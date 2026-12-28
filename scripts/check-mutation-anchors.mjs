#!/usr/bin/env node
// 变异定位点静态核对：几秒内确认 monitor-invariants 与 delegate-mutation 的查找文本仍各自唯一命中。
// 搬动或改写被变异测试锚定的源码后先跑这个，再决定是否跑完整变异测试（十分钟级）。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { mutateGroup } from './lib/source-mutation.mjs';

const root = path.resolve(import.meta.dirname, '..');
const SCRIPTS = ['smoke-monitor-invariants.mjs', 'smoke-delegate-mutation.mjs', 'smoke-dispatch-ownership.mjs', 'smoke-p2-integration.mjs', 'smoke-write-scope-runtime.mjs'];
const MIN_ANCHORS = 250;
const PAIR_CALLS = new Set(['makeMultiFileMutator', 'mutationPlugin']);

let checked = 0;
let dynamic = 0;
const problems = [];
const literal = (node) => (node && ts.isStringLiteralLike(node) ? node.text : undefined);

function check(id, file, find) {
  if (file === undefined || find === undefined) { dynamic++; return; }
  try { mutateGroup(id ?? find.slice(0, 40), file, [[find, '']], root); checked++; }
  catch (error) { problems.push(`${error.message}\n    ${JSON.stringify(find).slice(0, 200)}`); }
}

for (const script of SCRIPTS) {
  const source = ts.createSourceFile(script, readFileSync(path.join(root, 'scripts', script), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const visit = (node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const prop = (key) => node.properties.find((p) => p.name?.getText() === key)?.initializer;
      if (prop('find')) check(literal(prop('id')), literal(prop('file')), literal(prop('find')));
    } else if (ts.isCallExpression(node)) {
      const [id, file, third] = node.arguments;
      const callee = node.expression.getText();
      if (callee === 'makeSingleFileMutator') check(literal(id), literal(file), literal(third));
      else if (PAIR_CALLS.has(callee) && third && ts.isArrayLiteralExpression(third)) {
        for (const pair of third.elements) if (ts.isArrayLiteralExpression(pair)) check(literal(id), literal(file), literal(pair.elements[0]));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

for (const problem of problems) console.log(`✗ ${problem}`);
console.log(`变异定位点：${checked} 处命中，${problems.length} 处过期，${dynamic} 处为动态写法未核对`);
if (checked + problems.length < MIN_ANCHORS) { console.log(`✗ 只扫到 ${checked + problems.length} 处（下限 ${MIN_ANCHORS}），检查脚本可能已失效`); process.exitCode = 1; }
if (problems.length) process.exitCode = 1;
