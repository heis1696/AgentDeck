import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  comparePlatformBaseline, PLATFORM_BASELINE, platformBaselineEntries, scanPlatformBoundaries,
} from './lib/platform-boundaries.mjs';

const fixtures = (name) => readFileSync(new URL(`./fixtures/platform-boundaries/${name}.txt`, import.meta.url), 'utf8');
const commandRule = 'platform-windows-command';
const windowsRule = 'platform-windows-path';
const protocolRule = 'protocol-direct-os';
const unixRule = 'test-unix-absolute-path';
const homeRule = 'test-home-write';
const sites = (file, text) => scanPlatformBoundaries(file, text).map(({ line, rule }) => [line, rule]);

assert.deepEqual(sites('src\\main\\consumer.ts', fixtures('windows')), [
  [6, commandRule], [7, commandRule], [8, commandRule], [10, commandRule],
  [11, windowsRule], [12, windowsRule], [13, windowsRule], [14, commandRule], [27, commandRule],
]);
assert.deepEqual(sites('src/main/platform/windows.ts', fixtures('windows')), []);
for (const file of ['src/main/backends/zcode-protocol.ts', 'src/main/sidecar/protocol.ts',
  'src/main/backends/another/parsers/status.ts', 'src/main/backends/agy-transcript.ts',
  'src/shared/permission-protocol.ts', 'src/main/sidecar/statusParser.ts', 'src/main/ipc-validation.ts']) {
  assert.deepEqual(sites(file, fixtures('protocol')), [7, 7, 8, 11, 13, 14].map((line) => [line, protocolRule]), file);
}
assert.deepEqual(sites('src/main/platform/parser.ts', fixtures('protocol')), []);
assert.deepEqual(sites('src/main/backends/transport.ts', fixtures('protocol')), []);
for (const file of ['scripts/smoke-fake.mjs', 'scripts/fixtures/fake.cjs', 'src/main/runner.spec.ts', 'tests/fake.ts']) {
  assert.deepEqual(sites(file, fixtures('test-paths')), [
    ...[8, 9, 10, 11, 12, 13, 14].map((line) => [line, homeRule]),
    ...[15, 16, 17, 18].map((line) => [line, unixRule]),
    [33, homeRule],
  ], file);
}
assert.deepEqual(sites('scripts/smoke-annotations.mjs', fixtures('annotations').replace(/\r?\n/g, '\r\n')), [
  ...[5, 6, 8, 11, 13].map((line) => [line, unixRule]), [16, homeRule],
]);

// Change only the Git file listing. Exercise the actual selection and suite registry without
// changing the working tree or requiring a commit in a synthetic repository.
const selection = spawnSync(process.execPath, ['--input-type=module', '--eval', `
  import childProcess from 'node:child_process'
  import { syncBuiltinESMExports } from 'node:module'
  const original = childProcess.execFileSync
  childProcess.execFileSync = (file, args, ...rest) => {
    if (file === 'git' && args.includes('diff')) return ''
    if (file === 'git' && args.includes('ls-files')) return 'scripts/smoke-platform-boundaries.mjs'
    return original(file, args, ...rest)
  }
  syncBuiltinESMExports()
  process.argv = [process.execPath, 'scripts/run-smokes.mjs', '--changed', '--list']
  await import('./scripts/run-smokes.mjs')
`], { cwd: fileURLToPath(new URL('..', import.meta.url)), windowsHide: true, encoding: 'utf8', timeout: 45_000 });
assert.ifError(selection.error);
assert.equal(selection.status, 0, selection.stderr);
assert.match(selection.stdout, /^  architecture-check\r?$/m);
assert.match(selection.stdout, /^  smoke-platform-boundaries\r?$/m);
assert.doesNotMatch(selection.stdout, /^  typecheck\r?$/m);

const root = mkdtempSync(join(tmpdir(), 'agentdeck-platform-boundaries-'));
const dependencies = join(root, 'node_modules');
const architecture = 'scripts/architecture-check.mjs';
const legacyBaseline = 'scripts/baselines/architecture.baseline.json';
const sourceFile = 'src/main/example.ts';
const original = "import { spawn } from 'node:child_process';\nspawn('pwsh', ['first']);\n";
const baseline = { version: 1, entries: platformBaselineEntries(scanPlatformBoundaries(sourceFile, original)) };

function write(file, value) {
  const destination = join(root, file);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, value);
}

function run(expected, ...args) {
  const child = spawnSync(process.execPath, [architecture, ...args], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 20_000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, expected, child.stderr + child.stdout);
  return child;
}

try {
  // Execute the actual CLI against synthetic files. The fixture source is only parsed.
  symlinkSync(dirname(dirname(fileURLToPath(import.meta.resolve('typescript/package.json')))), dependencies, 'junction');
  for (const file of [architecture, 'scripts/lib/platform-boundaries.mjs', 'scripts/lib/source-mask.mjs']) {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(new URL(`../${file}`, import.meta.url), target);
  }
  write('package.json', '{}');
  write('scripts/baselines/architecture-structure.baseline.json', JSON.stringify({
    defaultMaxLines: 1000, maxLines: {}, runtimeCycleFiles: [],
  }));
  write(legacyBaseline, '{"entries":[]}');
  write(PLATFORM_BASELINE, JSON.stringify(baseline));
  for (const domain of ['preload', 'renderer', 'shared']) write(`src/${domain}/example.ts`, 'export {};\n');
  for (let i = 0; i < 150; i++) write(`src/shared/filler-${i}.ts`, 'export {};\n');

  write(sourceFile, `// moved and reformatted\n\n${original.replace("spawn('pwsh',", "spawn( 'pwsh' ,")}`);
  assert.deepEqual(JSON.parse(run(0, '--json').stdout).violations, []);
  assert.deepEqual(JSON.parse(run(0, '--check-baseline', '--json').stdout).newViolations, []);
  write(sourceFile, `${original}spawn('pwsh', ['first']);\n`);
  const copied = JSON.parse(run(1, '--check-baseline', '--json').stdout);
  assert.equal(copied.newViolations.length, 1);
  assert.equal(copied.newViolations[0].fingerprint, baseline.entries[0].fingerprint);
  assert.equal(copied.newViolations[0].line, 3);

  write(sourceFile, original.replace('first', 'second'));
  const replaced = JSON.parse(run(1, '--json').stdout);
  assert.deepEqual(replaced.violations.map(({ rule }) => rule), [commandRule]);
  assert.notEqual(replaced.violations[0].fingerprint, baseline.entries[0].fingerprint);
  assert.deepEqual(replaced.platformBaselineRepaid, baseline.entries);
  assert.match(run(1, '--baseline').stderr, new RegExp(commandRule));
  assert.equal(readFileSync(join(root, legacyBaseline), 'utf8'), '{"entries":[]}');
  assert.equal(readFileSync(join(root, PLATFORM_BASELINE), 'utf8'), JSON.stringify(baseline));

  write(sourceFile, 'export {};\n');
  write('src/main/copied.ts', original);
  assert.deepEqual(JSON.parse(run(1, '--json').stdout).violations.map(({ file }) => file), ['src/main/copied.ts']);
  write('src/main/copied.ts', 'export {};\n');
  assert.deepEqual(JSON.parse(run(0, '--json').stdout).platformBaselineRepaid, baseline.entries);

  write('src/renderer/out/renderer/assets/compiled.js', original);
  assert.deepEqual(JSON.parse(run(0, '--json').stdout).violations, []);
  write('src/renderer/src/assets/owned.js', original);
  assert.deepEqual(JSON.parse(run(1, '--json').stdout).violations.map(({ rule }) => rule), [commandRule]);
  write('src/renderer/src/assets/owned.js', 'export {};\n');
  write('src/renderer/example.ts', "import '../main/example';\n");
  write('scripts/smoke-test-paths.mjs', fixtures('test-paths'));
  const combined = JSON.parse(run(1, '--json').stdout).violations.map(({ rule }) => rule);
  assert(combined.includes('renderer-imports-main'));
  assert(combined.includes(homeRule));
  assert(combined.includes(unixRule));
  assert.throws(() => comparePlatformBaseline([], { ...baseline, entries: [...baseline.entries, ...baseline.entries] }));
} finally {
  try {
    unlinkSync(dependencies);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  rmSync(root, { recursive: true, force: true });
}

console.log('platform boundaries smoke passed');
