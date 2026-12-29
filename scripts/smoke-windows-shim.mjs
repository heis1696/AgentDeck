import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-shim-'))
const bin = path.join(temp, '中文 路径 (测试)')
const write = (name, body = '') => {
  const file = path.join(bin, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
  return file
}

try {
  const bundle = path.join(temp, 'locator.cjs')
  await build({
    entryPoints: ['src/main/backends/cli-locator.ts'],
    outfile: bundle, bundle: true, platform: 'node', format: 'cjs'
  })
  const { inspectCli, inspectCliPath, findOnPath, findSystemNode, resolveCli, probeCli } = createRequire(import.meta.url)(bundle)
  const originalPlatform = process.platform
  Object.defineProperty(process, 'platform', { value: 'win32' })
  Object.assign(process.env, {
    PATH: bin, APPDATA: temp, LOCALAPPDATA: temp, USERPROFILE: temp, HOME: temp,
    ProgramFiles: temp, 'ProgramFiles(x86)': temp
  })
  delete process.env.ELECTRON_RUN_AS_NODE
  Object.defineProperty(process.versions, 'electron', { value: 'fixture' })
  const script = write('node_modules/工具 (demo)/cli.cjs',
    'require("fs").writeFileSync(__filename + ".args", JSON.stringify([process.env.ELECTRON_RUN_AS_NODE, ...process.argv.slice(2)])); console.log("fixture")')
  const expectNode = (origin, entry = script, command = process.execPath) => {
    assert.deepEqual(inspectCliPath(origin), { kind: 'node', origin, command, prefixArgs: [entry] })
  }
  const expectBlocked = (name, kind, args = []) => {
    const result = inspectCli(name, args)
    assert.equal(result?.kind, kind, name)
    assert.equal(result.origin, findOnPath(name))
    assert.ok(result.reason)
    assert.equal(resolveCli(name), null)
  }

  assert.equal(inspectCli('missing'), null)
  assert.equal(findSystemNode(), null)
  const native = write('native.exe')
  assert.deepEqual(inspectCli('native'), { kind: 'native', origin: native, command: native, prefixArgs: [] })
  fs.mkdirSync(path.join(bin, 'fake.exe'))
  assert.equal(findOnPath('fake'), null)
  assert.equal(inspectCliPath(path.join(bin, 'fake.exe')).kind, 'rejected')
  write('fake.cmd', 'echo nothing')
  expectBlocked('fake', 'discovered')
  for (const host of ['node', 'nodejs', 'cmd', 'powershell', 'pwsh', 'wsl', 'bash', 'sh', 'cscript',
    'wscript', 'mshta', 'rundll32', 'python3.11', 'py', 'perl', 'ruby', 'java', 'dotnet', 'bun', 'deno']) {
    assert.equal(inspectCliPath(write(host + '.EXE')).kind, 'rejected', host)
  }
  const node = path.join(bin, 'node.EXE')
  fs.unlinkSync(node)
  const alias = write('alias.exe')
  const realpath = fs.realpathSync.native
  fs.realpathSync.native = file => file === alias ? path.join(bin, 'pwsh.exe') : realpath(file)
  try {
    expectBlocked('alias', 'rejected')
    assert.equal(inspectCliPath(write('launcher.cmd', '"%~dp0\\alias.exe" %*')).kind, 'rejected')
  } finally {
    fs.realpathSync.native = realpath
  }

  const target = '"%dp0%\\node_modules\\工具 (demo)\\cli.cjs"'
  const cmd = write('demo.cmd', '@echo off\r\n' + target + ' %*\r\n')
  expectNode(cmd)
  assert.deepEqual(resolveCli('demo'), { origin: cmd, command: process.execPath, prefixArgs: [script] })
  expectNode(write('pnpm.bat', 'node "%~dp0\\node_modules\\工具 (demo)\\cli.cjs" %*'))
  const pnpm = [
    '@SETLOCAL', '@IF EXIST "%~dp0\\node.exe" (', '@"%~dp0\\node.exe" ' + target + ' %*',
    ') ELSE (', '@node ' + target + ' %*', ')'
  ].join('\r\n')
  expectNode(write('pnpm.cmd', pnpm))
  write('pnpm.cmd', pnpm.replace('%*', '%1'))
  assert.equal(inspectCliPath(path.join(bin, 'pnpm.cmd')).kind, 'discovered')
  expectNode(write('fixture.cmd', '"' + process.execPath + '" ' + target + ' %*'))
  expectNode(write('npm-package.cmd', [
    '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL',
    'CALL :find_dp0', 'IF EXIST "%dp0%\\node.exe" (', 'SET "_prog=%dp0%\\node.exe"', ') ELSE (',
    'SET "_prog=node"', 'SET PATHEXT=%PATHEXT:;.JS;=;%', ')',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  ' + target + ' %*'
  ].join('\r\n')))
  const npm = write('node_modules/npm/bin/npm-cli.js')
  const npmTemplate = [
    '@ECHO OFF', 'SETLOCAL', 'SET "NODE_EXE=%~dp0\\node.exe"', 'IF NOT EXIST "%NODE_EXE%" (',
    'SET "NODE_EXE=node"', ')', 'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
    'SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"',
    'FOR /F "delims=" %%F IN (\'CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"\') DO (',
    'SET "NPM_PREFIX_NPM_CLI_JS=%%F\\node_modules\\npm\\bin\\npm-cli.js"', ')',
    'IF EXIST "%NPM_PREFIX_NPM_CLI_JS%" (', 'SET "NPM_CLI_JS=%NPM_PREFIX_NPM_CLI_JS%"', ')',
    '"%NODE_EXE%" "%NPM_CLI_JS%" %*'
  ].join('\r\n')
  expectNode(write('npm.cmd', npmTemplate), npm)
  write('npm.cmd', npmTemplate.replace('npm-cli.js', 'fake.js'))
  expectBlocked('npm', 'discovered')
  write('npm.cmd', npmTemplate.replace('SETLOCAL', 'SETLOCAL\r\nset "NODE_EXE=cmd.exe"'))
  expectBlocked('npm', 'discovered')
  const bare = write('bare', '#!/usr/bin/env node\n')
  expectNode(bare, bare)
  expectNode(write('bare.cmd', 'node "%~dp0\\bare" %*'), bare)
  for (const head of ['#!/bin/sh', '#!/usr/bin/env node-fake', '#!/usr/bin/env python', '#!/usr/bin/node --eval']) {
    write('bare', head + '\n')
    expectBlocked('bare', 'discovered')
  }
  write('only.ps1')
  expectBlocked('only', 'discovered')
  write('wrapper.cmd', '"%~dp0\\only.ps1" %*')
  expectBlocked('wrapper', 'discovered')
  expectBlocked('wrapper', 'rejected', ['\r\n'])
  const line = 'node ' + target + ' %*'
  for (const invalid of [
    'rem ' + line, ':: ' + line, 'echo ' + line, 'prefix ' + line, line + ' suffix',
    line + '& other', line.replace('%*', '%1'), line.replace('node ', 'cmd '),
    line.replace('%dp0%', '%UNKNOWN%'), line.replace('node ', '"%_prog%" '),
    'node "%~dp0\\native.exe" %*', 'node "%~dp0\\native.exe" %* & echo',
    'set "_prog=powershell.exe"\r\n"%_prog%" ' + target + ' %*',
    'set dp0=elsewhere\r\n' + line, 'exit /b\r\n' + line, 'echo ^\r\n' + line
  ]) {
    write('bad.cmd', invalid)
    expectBlocked('bad', 'discovered')
    expectBlocked('bad', 'rejected', ['\r'])
    expectBlocked('bad', 'rejected', ['\n'])
  }
  assert.match((await probeCli('bad', ['x\ny'])).error, /CR\/LF/)
  assert.match((await probeCli('only')).error, /PowerShell/)
  const launcher = write('launcher.cmd', '"%~dp0\\native.exe" %*')
  assert.deepEqual(inspectCli('launcher'), { kind: 'native', origin: launcher, command: native, prefixArgs: [] })
  const scoop = write('scoop.exe')
  const shim = body => write('scoop.shim', body)
  const targetLine = 'path = "' + script + '"'
  if (originalPlatform === 'win32') {
    shim(targetLine + '\r\nargs = ""')
    expectNode(scoop)
    shim('path = ' + native)
    assert.deepEqual(inspectCli('scoop'), { kind: 'native', origin: scoop, command: native, prefixArgs: [] })
    shim('path = "' + path.join(bin, 'powershell.exe') + '"')
    expectBlocked('scoop', 'rejected')
  }
  for (const body of [targetLine + '\nargs = --other', 'path = relative.js', 'path = %APPDATA%\\cli.js', 'unknown = x']) {
    shim(body)
    expectBlocked('scoop', 'discovered')
  }
  const args = ['中文', 'a b', '(括号)', '"引号"', 'a&b|c', '%PATH%', '^!', 'a\\', '']
  const probe = await probeCli('demo', args)
  assert.equal(probe.ok, true, probe.error)
  assert.deepEqual(JSON.parse(fs.readFileSync(script + '.args', 'utf8')), ['1', ...args])
  const host = write('node.exe')
  assert.equal(findSystemNode(), host)
  expectNode(cmd, script, host)
  write('node.shim', targetLine)
  assert.equal(findSystemNode(), null)
  expectBlocked('node', 'rejected')
  Object.defineProperty(process, 'platform', { value: 'linux' })
  const cwd = process.cwd()
  process.chdir(bin)
  try {
    process.env.PATH = '.'
    assert.deepEqual(resolveCli('bare'), { origin: 'bare', command: 'bare', prefixArgs: [] })
  } finally {
    process.chdir(cwd)
  }
  console.log('Windows shim 四态、参数转发、Electron 回退及 POSIX 查找通过')
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
