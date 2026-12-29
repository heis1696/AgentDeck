import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const structureFile = 'scripts/baselines/architecture-structure.baseline.json';
const legacyFile = 'scripts/baselines/architecture.baseline.json';
const architecture = 'scripts/architecture-check.mjs';
const root = mkdtempSync(join(tmpdir(), 'agentdeck-file-growth-'));
const deleted = 'src/main/deleted.ts';
const small = 'src/main/small.ts';
const large = 'src/main/large.ts';
const strict = 'src/main/strict.ts';
const artifact = 'src/renderer/out/renderer/assets/generated.js';
const base = {
  defaultMaxLines: 6,
  maxLines: { [deleted]: 12, [small]: 10, [large]: 15, [strict]: 4, [artifact]: 8 },
  runtimeCycleFiles: [],
};

// Run the actual CLI against synthetic sources and intercept each Git process before it starts.
const launcher = `
  import assert from 'node:assert/strict';
  import childProcess from 'node:child_process';
  import { syncBuiltinESMExports } from 'node:module';
  import { resolve } from 'node:path';
  import { pathToFileURL } from 'node:url';
  const [cli, raw, ...args] = process.argv.slice(1);
  const config = JSON.parse(raw);
  const structureFile = ${JSON.stringify(structureFile)};
  const commit = 'a'.repeat(40);
  const result = (status, stdout = '', stderr = '') => ({ status, stdout, stderr });
  childProcess.spawnSync = (file, argv, options) => {
    assert.equal(file, 'git');
    assert.equal(options.cwd, process.cwd());
    assert.equal(options.shell, undefined);
    assert.equal(options.env.GIT_ALLOW_PROTOCOL, '');
    assert.equal(options.env.GIT_NO_LAZY_FETCH, '1');
    switch (argv[0]) {
      case 'show-ref':
        assert.deepEqual(argv, ['show-ref', '--verify', '--quiet', 'refs/heads/main']);
        return result(config.main === false ? 1 : 0);
      case 'rev-parse':
        assert.deepEqual(argv.slice(0, 3), ['rev-parse', '--verify', '--end-of-options']);
        assert.equal(argv.length, 4);
        if (argv[3] === (config.ref ?? 'refs/heads/main') + '^{commit}') return result(0, commit + '\\n');
        return result(128, '', 'unknown fixture ref');
      case 'cat-file':
        assert.deepEqual(argv, ['cat-file', 'blob', commit + ':' + structureFile]);
        if (config.contents === null) return result(128, '', 'fixture baseline absent');
        return result(0, config.contents);
      default:
        assert.fail('unexpected Git command: ' + argv[0]);
    }
  };
  syncBuiltinESMExports();
  process.argv = [process.execPath, cli, ...args];
  await import(pathToFileURL(resolve(cli)));
`;

function write(file, contents) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof contents === 'string' ? contents : JSON.stringify(contents));
}

function run(status, args, git = {}) {
  const settings = { contents: JSON.stringify(base), ...git };
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', launcher, architecture, JSON.stringify(settings), ...args], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 20_000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, status, child.stderr + child.stdout);
  return child;
}

const json = (status, args = [], git) => JSON.parse(run(status, ['--json', ...args], git).stdout);
const compare = (status, git) => json(status, [], git).fileGrowthBaseline.comparison;

try {
  for (const file of [architecture, 'scripts/lib/source-mask.mjs']) {
    write(file, readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));
  }
  // AST platform behavior is exercised separately by smoke-platform-boundaries.
  write('scripts/lib/platform-boundaries.mjs', `
    export const PLATFORM_BASELINE = 'scripts/baselines/platform-boundaries.baseline.json';
    export const isPlatformTest = () => false;
    export const scanPlatformBoundaries = () => [];
    export const comparePlatformBaseline = () => ({ fresh: [], repaid: [] });
  `);
  write('package.json', '{}');
  write('scripts/baselines/platform-boundaries.baseline.json', '{}');
  write(legacyFile, { entries: [] });
  write(structureFile, base);
  for (const domain of ['preload', 'renderer', 'shared']) write(`src/${domain}/example.ts`, 'export {};\n');
  for (let i = 0; i < 150; i++) write(`src/shared/filler-${i}.ts`, 'export {};\n');
  write(small, '// one\r\nexport {};\r\n');
  write(large, '// row\n'.repeat(8) + 'export {};');
  write(strict, 'export {};\n');
  write(artifact, '// generated\n'.repeat(50));

  assert.deepEqual(compare(0), { ref: 'main', status: 'unavailable', reason: 'no-git-worktree' });
  assert.equal(json(1, ['--base', 'HEAD']).violations[0].spec, 'base');
  write('.git', 'gitdir: fixture\n');
  assert.deepEqual(compare(0, { main: false }), { ref: 'main', status: 'unavailable', reason: 'missing-local-main' });
  assert.deepEqual(compare(0), { ref: 'main', status: 'compared' });
  assert.equal(json(0, ['--base', 'release'], { main: false, ref: 'release' }).fileGrowthBaseline.comparison.ref, 'release');
  assert.match(json(1, ['--base', 'invalid']).violations[0].note, /unknown fixture ref/);
  assert.match(json(1, ['--base', 'release'], { ref: 'release', contents: null }).violations[0].note, /fixture baseline absent/);
  assert.equal(json(1, ['--baseline', '--base', 'invalid']).violations[0].spec, 'base');
  assert.equal(json(1, ['--check-baseline', '--base', 'invalid']).newViolations[0].spec, 'base');
  for (const contents of ['broken JSON', '{"defaultMaxLines":6,"maxLines":[]}']) {
    assert.equal(json(1, ['--base', 'release'], { ref: 'release', contents }).violations[0].spec, 'base');
    assert.equal(compare(1, { contents }).status, 'error');
  }
  run(2, ['--base', '--json']);

  const { violations, fileGrowthBaseline } = json(0);
  assert.deepEqual(violations, []);
  assert.deepEqual(fileGrowthBaseline.suggestions, [
    { file: deleted, action: 'remove', reason: 'file-deleted', currentLines: null, currentLimit: 12, suggestedLimit: null },
    { file: large, action: 'lower', reason: 'below-limit', currentLines: 9, currentLimit: 15, suggestedLimit: 9 },
    { file: small, action: 'remove', reason: 'within-default', currentLines: 2, currentLimit: 10, suggestedLimit: null },
    { file: strict, action: 'lower', reason: 'below-limit', currentLines: 1, currentLimit: 4, suggestedLimit: 1 },
  ]);
  assert.match(run(0, []).stdout, /fileGrowthBaseline\.suggestions/);
  assert.equal(readFileSync(join(root, structureFile), 'utf8'), JSON.stringify(base));

  unlinkSync(join(root, strict));
  assert.deepEqual(json(0).fileGrowthBaseline.suggestions.at(-1), {
    file: strict, action: 'retain', reason: 'file-deleted', currentLines: null, currentLimit: 4, removeWhenDefaultAtMost: 4,
  });

  const lower = { ...base, defaultMaxLines: 4, maxLines: { [large]: 9 } };
  write(structureFile, lower);
  assert.deepEqual(json(0, ['--baseline']).fileGrowthBaseline.suggestions, []);
  assert.deepEqual(json(0, ['--check-baseline']).newViolations, []);
  assert.equal(readFileSync(join(root, structureFile), 'utf8'), JSON.stringify(lower));

  const enlarged = {
    ...base, note: 'Reasons for the increases do not override the policy.', defaultMaxLines: 7,
    maxLines: { [small]: 10, [large]: 16, 'src/main/new.ts': 2 },
  };
  write(structureFile, enlarged);
  const policy = json(1).violations;
  assert(policy.every(({ rule }) => rule === 'file-growth'));
  assert.deepEqual(policy.map(({ spec }) => spec).sort(), ['defaultMaxLines', large, 'src/main/new.ts', strict]);
  write(legacyFile, { entries: policy });
  assert.deepEqual(json(1, ['--check-baseline']).newViolations, policy);
  assert.deepEqual(json(1, ['--baseline']).violations, policy);
  assert.match(run(1, ['--baseline']).stderr, /\[file-growth\]/);
  assert.match(run(1, ['--check-baseline']).stdout, /\[file-growth\]/);
  assert.equal(readFileSync(join(root, legacyFile), 'utf8'), JSON.stringify({ entries: policy }));
  assert.equal(readFileSync(join(root, structureFile), 'utf8'), JSON.stringify(enlarged));

  for (const value of [0, -1, 5.5, '9', null, Number.MAX_SAFE_INTEGER + 1]) {
    write(structureFile, { ...base, defaultMaxLines: value });
    assert.equal(json(1, ['--baseline']).violations[0].spec, 'structure-baseline');
    write(structureFile, { ...base, maxLines: { [large]: value } });
    assert.equal(json(1, [], { main: false }).violations[0].spec, 'structure-baseline');
  }

  write(structureFile, { ...lower, maxLines: { [large]: 8 } });
  const over = json(1, [], { main: false }).violations;
  assert.deepEqual(over.map(({ file, line, rule, spec }) => [file, line, rule, spec]), [[large, 9, 'file-growth', 'lines']]);
  write(legacyFile, { entries: over });
  assert.deepEqual(json(1, ['--check-baseline']).newViolations, over);
  assert.deepEqual(json(1, ['--baseline']).violations, over);
  assert.equal(readFileSync(join(root, legacyFile), 'utf8'), JSON.stringify({ entries: over }));
  unlinkSync(join(root, legacyFile));
  assert.deepEqual(json(1, ['--check-baseline']).newViolations, over);
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('file-growth smoke passed');
