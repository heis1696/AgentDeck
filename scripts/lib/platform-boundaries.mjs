import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';
import ts from 'typescript';

export const PLATFORM_BASELINE = 'scripts/baselines/platform-boundaries.baseline.json';

const WINDOWS_COMMAND = 'platform-windows-command';
const WINDOWS_PATH = 'platform-windows-path';
const PROTOCOL_OS = 'protocol-direct-os';
const UNIX_PATH = 'test-unix-absolute-path';
const HOME_WRITE = 'test-home-write';

const notes = {
  [WINDOWS_COMMAND]: '将 Windows 命令执行移入 src/main/platform/',
  [WINDOWS_PATH]: '将 Windows 固定路径移入平台层或由调用方注入',
  [PROTOCOL_OS]: '由调用方完成 OS 操作并向协议解析层注入数据',
  [UNIX_PATH]: '使用临时目录或在该处标注需要 Unix 绝对路径的理由',
  [HOME_WRITE]: '写入隔离的临时目录或在该处标注写入理由',
};

const MODULE = /\.[cm]?[jt]sx?$/;
const TEST = /(?:^|\/)(?:__tests__|tests?|fixtures)\/|^(?:scripts\/)?(?:smoke-|test-)[^/]+$|\.(?:test|spec)\.[^.]+$/;
const PROTOCOL = /(?:^|\/|-|\.)(?:protocols?|parsers?|parse|parsing|wire|jsonl|ndjson)(?=$|\/|-|\.|[A-Z])|(?:Protocol|Parsers?)(?=\.)/;
const PROTOCOL_MODULES = new Set([
  'src/main/backends/agy-transcript.ts',
  'src/main/backends/agy/transcript.ts',
  'src/main/backends/edit-meta.ts',
  'src/main/git-ui/patch.ts',
  'src/main/ipc-validation.ts',
  'src/main/permission-validation.ts',
  'src/main/relay-conclusion.ts',
  'src/main/relay-plan.ts',
]);
const PLATFORM = /^src\/main\/platform\//;
const WINDOWS_ROOT = /^(?:[a-z]:[\\/]|\\\\[^\\/\s]+[\\/]|\/\/[^/\s]+\/[^/\s]+)/i;
const UNIX_ROOT = /^\/(?!\/)[\w. \u0080-\uffff/-]*$/;
const UNIX_FIXTURE_ROOT = /^\/(?:home|Users|root|var|tmp|private|etc|usr|bin|sbin|opt|dev|proc|sys|mnt|Volumes|workspace|workspaces|work|ws|repo|repos|project|projects|fixture|fixtures|fake|sandbox|test|tests)(?:\/|$)/;
const COMMAND = /^(?:cmd|powershell(?:_ise)?|pwsh|taskkill)(?:\.exe)?$/i;
const FS = /^fs(?:\.promises)?\.(.+)$/;
const CHILD_PROCESS = /^(?:child_process\.(?:exec|execFile|fork|spawn)(?:Sync)?|execa(?:\.(?:execa|execaCommand|execaSync|execaCommandSync))?)$/;
const OS_MODULE = /^(?:fs|os|child_process|net|tls|dgram|http|https|http2|worker_threads)(?:\/promises)?$/;
const PATH_PROPERTY = /^(?:cwd|workdir|workDir|root|rootDir|repoRoot|repoDir|workspaceRoot|workspacePath|filePath|dirPath|homeDir|settingsPath|outputPath|copyAbsPath)$/;
const WEB_PROPERTY = /^(?:url|uri|pathname|route|href|src|endpoint|baseUrl)$/i;
const HOME = '/\0home';
const TEMP = '/\0temp';
const UNKNOWN = '\uFFFC';
const LIMIT = 16;

export function isPlatformTest(file) {
  return MODULE.test(file) && TEST.test(file);
}

function moduleSource(file, raw) {
  const source = ts.createSourceFile(file, raw, ts.ScriptTarget.Latest, true);
  // Bind just this file to resolve lexical aliases and shadowing. No lib, package, or project I/O.
  const program = ts.createProgram([file], {
    allowJs: true, noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.Latest,
  }, { ...ts.createCompilerHost({}), getSourceFile: (name) => name === file ? source : undefined });
  return { source, checker: program.getTypeChecker() };
}

function traverse(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => traverse(child, visit));
}

function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node) || ts.isAwaitExpression(node))) node = node.expression;
  return node;
}

const literal = (node) => ts.isStringLiteralLike(node) || ts.isJsxText(node);
const keyName = (node) => node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node) ? node.text : undefined);
const unique = (values) => [...new Set(values)].slice(0, LIMIT);
const combine = (left, right, operation) => unique(left.flatMap((a) => right.map((b) => operation(a, b))));
const builtin = (name) => name.replace(/^node:/, '').replace(/\/promises$/, '.promises');

function importReference(node) {
  if (ts.isImportSpecifier(node) && !node.isTypeOnly && !node.parent.parent.isTypeOnly) {
    return [node.parent.parent.parent.moduleSpecifier.text, (node.propertyName ?? node.name).text];
  }
  if (ts.isNamespaceImport(node) && !node.parent.isTypeOnly) return [node.parent.parent.moduleSpecifier.text];
  if (ts.isImportClause(node) && !node.isTypeOnly) return [node.parent.moduleSpecifier.text];
  if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
    return [node.moduleReference.expression?.text];
  }
  return [];
}

function makeResolver(source, checker) {
  const declarations = (node) => checker.getSymbolAtLocation(node)?.declarations ?? [];
  const assignments = new Map();
  traverse(source, (node) => {
    if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
      !ts.isIdentifier(node.left)) return;
    for (const declaration of declarations(node.left)) {
      if (!assignments.has(declaration)) assignments.set(declaration, []);
      assignments.get(declaration).push(node.right);
    }
  });

  function property(value, name, active) {
    if (typeof value === 'string') return value.startsWith('@') ? [`${value}.${name}`] : [];
    if (!ts.isObjectLiteralExpression(value) || active.has(value) || active.size >= LIMIT) return [];
    active.add(value);
    // A later property wins. Handle ordinary object aliases and explicit shell/cwd options.
    let result = [];
    for (const prop of [...value.properties].reverse()) {
      if (ts.isSpreadAssignment(prop)) {
        result = evaluate(prop.expression, active).flatMap((item) => property(item, name, active));
        if (result.length) break;
      } else if (keyName(prop.name) === name) {
        if (ts.isPropertyAssignment(prop)) result = evaluate(prop.initializer, active);
        if (ts.isShorthandPropertyAssignment(prop)) {
          result = evaluate(checker.getShorthandAssignmentValueSymbol(prop)?.valueDeclaration?.initializer, active);
        }
        break;
      }
    }
    active.delete(value);
    return result;
  }

  function fromDeclaration(node, use, active) {
    const [mod, member] = importReference(node);
    if (mod) return [`@${builtin(mod)}${member ? `.${member}` : ''}`];
    if (ts.isVariableDeclaration(node)) {
      const previous = (assignments.get(node) ?? []).filter((value) => value.pos < use.pos);
      return [node.initializer, ...previous].flatMap((value) => evaluate(value, active));
    }
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const name = keyName(node.propertyName ?? node.name);
      const owner = node.parent.parent;
      const container = ts.isBindingElement(owner)
        ? fromDeclaration(owner, use, active)
        : evaluate(owner.initializer, active);
      return [...container.flatMap((value) => property(value, name, active)), ...evaluate(node.initializer, active)];
    }
    return [];
  }

  function strings(values) {
    return values.filter((value) => typeof value === 'string').map((value) => {
      if (/^@(?:process\.env\.(?:HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|XDG_(?:CACHE|CONFIG|DATA|STATE)_HOME)|os\.userInfoResult\.homedir)$/i.test(value)) return HOME;
      if (/^@process\.env\.(?:TMPDIR|TEMP|TMP)$/i.test(value)) return TEMP;
      if (/^@process\.env\.COMSPEC$/i.test(value)) return 'cmd.exe';
      return value.startsWith('@') ? UNKNOWN : value;
    });
  }

  function template(node, active, raw = false) {
    const text = (part) => raw ? part.rawText ?? part.text : part.text;
    if (ts.isNoSubstitutionTemplateLiteral(node)) return [text(node)];
    let values = [text(node.head)];
    for (const { expression, literal: part } of node.templateSpans) {
      const inserted = strings(evaluate(expression, active));
      values = combine(values, inserted.length ? inserted : [UNKNOWN], (a, b) => a + b + text(part));
    }
    return values;
  }

  function pathResult(method, args, active) {
    let values = [''];
    for (const arg of args) {
      const parts = strings(evaluate(arg, active));
      values = combine(values, parts.length ? parts : [UNKNOWN], (base, part) => {
        if (!base || (method === 'resolve' && (part.startsWith('/') || WINDOWS_ROOT.test(part)))) return part;
        return part ? `${base.replace(/[\\/]$/, '')}/${part.replace(/^[\\/]/, '')}` : base;
      });
    }
    if (method === 'dirname') return values.map((value) => WINDOWS_ROOT.test(value) ? win32.dirname(value) : posix.dirname(value));
    return values;
  }

  function fromCall(node, active) {
    const callees = evaluate(node.expression, active);
    if ((node.expression.kind === ts.SyntaxKind.ImportKeyword || callees.includes('@require')) && node.arguments[0]) {
      return strings(evaluate(node.arguments[0], active)).map((name) => `@${builtin(name)}`);
    }
    return callees.flatMap((ref) => {
      if (typeof ref !== 'string') return [];
      if (ref === '@util.promisify') return evaluate(node.arguments[0], active);
      if (ref.endsWith('.bind')) return [ref.slice(0, -5)];
      if (ref === '@os.homedir') return [HOME];
      if (ref === '@os.userInfo') return ['@os.userInfoResult'];
      if (ref === '@os.tmpdir' || /^@fs(?:\.promises)?\.mkdtemp(?:Sync)?$/.test(ref)) return [TEMP];
      if (/^@path(?:\.(?:posix|win32))?\.(?:join|resolve|normalize|dirname)$/.test(ref)) {
        return pathResult(ref.split('.').at(-1), node.arguments, active);
      }
      if (ref === '@URL' || ref === '@url.URL' || ref === '@url.fileURLToPath') {
        return strings(evaluate(node.arguments[0], active)).filter((value) => /^file:\/\//i.test(value))
          .map((value) => value.replace(/^file:\/\/(?:localhost(?=\/))?/i, '').replace(/^\/(?=[a-z]:\/)/i, ''));
      }
      return [];
    });
  }

  function evaluate(node, active = new Set()) {
    node = unwrap(node);
    if (!node || active.has(node) || active.size >= LIMIT) return [];
    active.add(node);
    const result = read(node, active);
    active.delete(node);
    return unique(result);
  }

  function read(node, active) {
    if (literal(node) || ts.isNumericLiteral(node)) return [node.text];
    if (ts.isIdentifier(node)) {
      const known = declarations(node);
      return known.length ? known.flatMap((decl) => fromDeclaration(decl, node, active))
        : ['process', 'require', 'String', 'URL', 'fetch', 'WebSocket', 'globalThis'].includes(node.text) ? [`@${node.text}`] : [];
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const names = ts.isPropertyAccessExpression(node) ? [node.name.text] : strings(evaluate(node.argumentExpression, active));
      return evaluate(node.expression, active).flatMap((value) => names.flatMap((name) => property(value, name, active)))
        .map((value) => typeof value === 'string' ? value.replace(/^@globalThis\./, '@') : value);
    }
    if (ts.isObjectLiteralExpression(node)) return [node];
    if (ts.isConditionalExpression(node)) return [...evaluate(node.whenTrue, active), ...evaluate(node.whenFalse, active)];
    if (ts.isBinaryExpression(node)) {
      const left = evaluate(node.left, active);
      const right = evaluate(node.right, active);
      if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        return combine(left.length ? strings(left) : [UNKNOWN], right.length ? strings(right) : [UNKNOWN], (a, b) => a + b);
      }
      if ([ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.AmpersandAmpersandToken,
        ts.SyntaxKind.EqualsToken, ts.SyntaxKind.BarToken].includes(node.operatorToken.kind)) return [...left, ...right];
    }
    if (ts.isTemplateExpression(node)) return template(node, active);
    if (ts.isTaggedTemplateExpression(node) && evaluate(node.tag, active).includes('@String.raw')) {
      return template(node.template, active, true);
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node) && node.arguments) return fromCall(node, active);
    return [];
  }

  return {
    texts: (node) => strings(evaluate(node)),
    refs: (node) => evaluate(node).filter((value) => typeof value === 'string' && value.startsWith('@'))
      .map((value) => value.slice(1)),
    options: (node, name) => strings(evaluate(node).flatMap((value) => property(value, name, new Set()))),
  };
}

function isWindowsCommand(value, shell = false) {
  if (/^[\w+.-]+:\/\//.test(value)) return false;
  if (!shell && COMMAND.test(win32.basename(value.replace(/^["']|["']$/g, '')))) return true;
  // Shell operators only split unquoted command segments.
  const tokens = value.match(/"[^"]*"|'[^']*'|&&|\|\||[&|;\n]|[^\s"'&|;]+/g) ?? [];
  const first = tokens[0]?.replace(/^["']|["']$/g, '') ?? '';
  if (COMMAND.test(win32.basename(first))) return true;
  return shell && tokens.some((token, index) => /^(?:&&|\|\||[&|;\n])$/.test(tokens[index - 1] ?? '') &&
    COMMAND.test(win32.basename(token.replace(/^["']|["']$/g, ''))));
}

function isWindowsPath(value, explicitPath = false) {
  return WINDOWS_ROOT.test(value) && (explicitPath || !value.startsWith('//')) && !/[\r\n<>|"']/.test(value);
}

function isUnixPath(value) {
  return UNIX_ROOT.test(value) && !/^\/(?:\/|\*)/.test(value);
}

function isRealHome(value) {
  const normalized = posix.normalize(value.replace(/\\/g, '/'));
  return normalized === HOME || normalized.startsWith(`${HOME}/`) ||
    /^(?:\/(?:home|Users)\/[^/]+(?:\/|$)|\/root(?:\/|$)|[a-z]:\/Users\/[^/]+(?:\/|$)|~(?:\/|$))/i.test(normalized);
}

function writeTargets(method, args, texts, refs) {
  method = method.replace(/Sync$/, '');
  if (/^(?:copyFile|cp|link|symlink)$/.test(method)) return [args[1]];
  if (method === 'rename') return [args[0], args[1]];
  if (method === 'open') {
    const flags = texts(args[1]);
    const writable = flags.some((flag) => /^(?:[wax]|r[as]?\+)/.test(flag) || (Number(flag) & 3) !== 0) ||
      refs(args[1]).some((flag) => /^(?:fs\.constants|constants)\.O_(?:WRONLY|RDWR|APPEND|CREAT|TRUNC)$/.test(flag));
    return writable ? [args[0]] : [];
  }
  return /^(?:appendFile|writeFile|createWriteStream|mkdir|mkdtemp|rm|rmdir|unlink|truncate|chmod|chown|lchmod|lchown|lutimes|utimes)$/.test(method)
    ? [args[0]] : [];
}

function directOs(ref) {
  const [mod, ...members] = ref.split('.');
  if (OS_MODULE.test(mod)) return true;
  if (mod === 'process') return /^(?:env|platform|arch|cwd|chdir|kill|exit|abort|uid|gid|getuid|getgid|setuid|setgid|umask|pid|ppid|stdin|stdout|stderr)(?:\.|$)/.test(members.join('.'));
  return /^(?:fetch|WebSocket)$/.test(ref);
}

function syntaxTokens(source, node) {
  const children = node.getChildren(source);
  return children.length ? children.flatMap((child) => syntaxTokens(source, child)) : [node.kind, node.getText(source)];
}

function markFor(source, node, rule, used) {
  // A standalone marker belongs to the next physical line. A block marker can also
  // immediately precede an expression. Each marker can suppress one matching site.
  const text = source.text;
  const start = node.getStart(source);
  const line = source.getLineAndCharacterOfPosition(start).line;
  const starts = source.getLineStarts();
  const before = text.slice(starts[line], start);
  const previous = line ? text.slice(starts[line - 1], starts[line]) : '';
  const candidates = [
    [starts[line], /\/\*([^\r\n]*?)\*\/[^\S\r\n]*$/u.exec(before)],
    [starts[line - 1], /\/\/([^\r\n]+)\r?\n$/u.exec(previous.trimStart())],
  ];
  for (const [base, marker] of candidates) {
    if (!marker) continue;
    const match = /^\s*platform-boundary-allow\s+(\S+)\s+--\s+(\S.*?)\s*$/u.exec(marker[1]);
    if (match?.[1] !== rule) continue;
    const offset = base + marker.index + (base === starts[line - 1] ? previous.length - previous.trimStart().length : 0);
    if (used.has(offset)) continue;
    // Reject comment-looking text inside strings, interpolated templates, or trailing other code.
    if (base === starts[line - 1] && marker.index !== 0) continue;
    const token = ts.getTokenAtPosition(source, offset);
    if (token.getStart(source) < offset && offset < token.end) continue;
    used.add(offset);
    return true;
  }
  return false;
}

export function scanPlatformBoundaries(file, raw) {
  file = file.replace(/\\/g, '/');
  const test = isPlatformTest(file);
  const outsidePlatform = file.startsWith('src/') && !PLATFORM.test(file) && !test;
  const protocol = outsidePlatform && (PROTOCOL.test(file) || PROTOCOL_MODULES.has(file));
  if (!test && !outsidePlatform || file.endsWith('.d.ts')) return [];

  const { source, checker } = moduleSource(file, raw);
  const { texts, refs, options } = makeResolver(source, checker);
  const marks = new Set();
  const hits = [];
  const found = new Set();
  function emit(rule, node, evidence = []) {
    const site = `${rule}:${node.pos}:${node.end}`;
    if (found.has(site)) return;
    found.add(site);
    if ((rule === UNIX_PATH || rule === HOME_WRITE) && markFor(source, node, rule, marks)) return;
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([syntaxTokens(source, node), unique(evidence).sort()])).digest('hex').slice(0, 32);
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    hits.push({ rule, file, line, fingerprint, spec: fingerprint, note: notes[rule], text: '' });
  }

  function checkPath(node, explicitPath = false, values = texts(node)) {
    if (!node) return;
    const windowsPaths = values.filter((value) => isWindowsPath(value, explicitPath));
    if (outsidePlatform && windowsPaths.length) emit(WINDOWS_PATH, node, windowsPaths);
    const unixPaths = values.filter((value) => isUnixPath(value) &&
      (explicitPath || UNIX_FIXTURE_ROOT.test(value)));
    if (test && unixPaths.length) emit(UNIX_PATH, node, unixPaths);
  }

  function checkLiteralPath(node) {
    const parent = node.parent;
    const name = ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent) ? keyName(parent.name) ?? '' : '';
    if (ts.isJsxAttribute(parent)) return;
    const webCall = (ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.arguments?.[0] === node &&
      refs(parent.expression).some((ref) => /^(?:URL|url\.URL|fetch|WebSocket|(?:http|https)\.(?:get|request))$/.test(ref));
    if (test && (WEB_PROPERTY.test(name) || webCall)) return;
    checkPath(node, PATH_PROPERTY.test(name));
  }

  function checkCall(node) {
    const args = node.arguments ?? [];
    const targets = refs(node.expression);
    if (protocol && targets.some(directOs)) emit(PROTOCOL_OS, node, targets.filter(directOs));

    const processCall = targets.some((ref) => CHILD_PROCESS.test(ref)) ||
      /^(?:execProbe|runInstaller|runCommand)$/.test(keyName(node.expression) ?? '');
    if (outsidePlatform && processCall) {
      const shell = targets.some((ref) => /(?:\.exec(?:Sync)?|execaCommand(?:Sync)?)$/.test(ref));
      const commands = [...texts(args[0]), ...args.slice(1).flatMap((arg) => options(arg, 'shell'))];
      const windows = commands.filter((value) => isWindowsCommand(value, shell));
      if (windows.length) emit(WINDOWS_COMMAND, node, windows);
    }

    for (const ref of targets) {
      const fsMethod = FS.exec(ref)?.[1];
      if (fsMethod && test) {
        const destinations = writeTargets(fsMethod, args, texts, refs).flatMap(texts).filter(isRealHome);
        if (destinations.length) emit(HOME_WRITE, node, destinations);
        for (const arg of args.slice(0, /^(?:copyFile|cp|rename|link|symlink)/.test(fsMethod) ? 2 : 1)) {
          checkPath(arg, true, texts(arg).filter((value) => !UNIX_FIXTURE_ROOT.test(value)));
        }
      }
    }
    if (targets.some((ref) => /^path(?:\.(?:posix|win32))?\.(?:join|resolve|normalize|dirname)$/.test(ref))) {
      const [base] = args;
      if (base) {
        checkPath(base, true, texts(base).filter((value) => !isWindowsPath(value) && !UNIX_FIXTURE_ROOT.test(value)));
        if (!texts(base).some((value) => isWindowsPath(value, true))) {
          checkPath(node, false, texts(node).filter((value) => isWindowsPath(value, true)));
        }
      }
    }
  }

  traverse(source, (node) => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) checkCall(node);
    if (outsidePlatform && ts.isPropertyAssignment(node) && keyName(node.name) === 'command') {
      const commands = texts(node.initializer).filter((value) => isWindowsCommand(value, true));
      if (commands.length) emit(WINDOWS_COMMAND, node, commands);
    }
    if (protocol && (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))) {
      const parent = node.parent;
      const processRefs = refs(node).filter((ref) => ref.startsWith('process.') && directOs(ref));
      const nested = (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node;
      const called = ts.isCallExpression(parent) && parent.expression === node;
      if (processRefs.length && !nested && !called) emit(PROTOCOL_OS, node, processRefs);
    }
    if (protocol && ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) &&
      node.initializer && ts.isIdentifier(node.initializer) && refs(node.initializer).includes('process.env')) {
      emit(PROTOCOL_OS, node, ['process.env']);
    }
    if (ts.isStringLiteralLike(node)) {
      if (ts.isTaggedTemplateExpression(node.parent)) return;
      checkLiteralPath(node);
    } else if (ts.isTemplateExpression(node) && !ts.isTaggedTemplateExpression(node.parent) ||
      ts.isTaggedTemplateExpression(node) || ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      checkLiteralPath(node);
    }
  });
  return hits;
}

const identity = ({ rule, file, fingerprint }) => `${rule}\0${file}\0${fingerprint}`;

export function platformBaselineEntries(hits) {
  const entries = new Map();
  for (const hit of hits) {
    const key = identity(hit);
    if (!entries.has(key)) {
      const { rule, file, fingerprint } = hit;
      entries.set(key, { rule, file, fingerprint, count: 0 });
    }
    entries.get(key).count++;
  }
  return [...entries.values()].sort((a, b) => identity(a).localeCompare(identity(b), 'en'));
}

export function comparePlatformBaseline(hits, baseline) {
  if (baseline.version !== 1 || !Array.isArray(baseline.entries)) throw new Error('Invalid platform boundary baseline format');
  const remaining = new Map();
  for (const entry of baseline.entries) {
    const key = identity(entry);
    if (!Object.hasOwn(notes, entry.rule) || typeof entry.file !== 'string' || !MODULE.test(entry.file) ||
      !/^[a-f0-9]{32}$/.test(entry.fingerprint) || !Number.isSafeInteger(entry.count) ||
      entry.count < 1 || remaining.has(key)) throw new Error('Invalid platform boundary baseline entry');
    remaining.set(key, entry.count);
  }
  const fresh = hits.filter((hit) => {
    const key = identity(hit);
    const count = remaining.get(key) ?? 0;
    if (count) remaining.set(key, count - 1);
    return !count;
  });
  const repaid = baseline.entries.flatMap((entry) => {
    const count = remaining.get(identity(entry));
    return count ? [{ ...entry, count }] : [];
  });
  return { fresh, repaid };
}
