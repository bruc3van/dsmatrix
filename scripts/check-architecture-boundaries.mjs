import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const ROOT_DIR = resolve(import.meta.dirname, '..')
const SOURCE_EXT = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/u

function collectSourceFiles(dir) {
  if (!existsSync(dir)) return []
  const out = []
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.build' || entry.name === 'dist') continue
        stack.push(fullPath)
      } else if (SOURCE_EXT.test(entry.name)) {
        out.push(fullPath)
      }
    }
  }
  return out
}

function readNormalized(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n')
}

export function validatePatchManifest(patchesDir = join(ROOT_DIR, 'upstream-patches')) {
  const manifestPath = join(patchesDir, 'patch-manifest.json')
  assert.ok(existsSync(manifestPath), `missing patch manifest: ${manifestPath}`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  assert.equal(manifest.schemaVersion, 1, 'patch-manifest.json schemaVersion must be 1')
  assert.equal(manifest.policy, 'readonly-submodule-no-upstream-pr')
  assert.ok(Array.isArray(manifest.patches), 'patch-manifest.json patches must be an array')

  const diskPatches = readdirSync(patchesDir)
    .filter((file) => file.endsWith('.patch'))
    .sort((a, b) => a.localeCompare(b))
  const declaredFiles = manifest.patches.map((entry) => entry.file).sort((a, b) => a.localeCompare(b))
  assert.deepEqual(diskPatches, declaredFiles, 'upstream-patches/*.patch must match patch-manifest.json entries')

  for (const entry of manifest.patches) {
    assert.ok(Array.isArray(entry.allowedTargets) && entry.allowedTargets.length > 0, `missing allowedTargets for ${entry.file}`)
    assert.ok(typeof entry.maxAddedLines === 'number' && entry.maxAddedLines >= 0, `invalid maxAddedLines for ${entry.file}`)
    const patchText = readNormalized(join(patchesDir, entry.file))
    const headers = [...patchText.matchAll(/^diff --git a\/(.+?) b\/(.+?)$/gm)]
    assert.ok(headers.length > 0, `${entry.file} contains no diff headers`)
    const targets = []
    for (const match of headers) {
      if (match[1] !== '/dev/null') targets.push(match[1])
      if (match[2] !== '/dev/null') targets.push(match[2])
    }
    const allowed = new Set(entry.allowedTargets)
    const unexpected = [...new Set(targets)].filter((target) => !allowed.has(target))
    assert.deepEqual(unexpected, [], `${entry.file} modifies undeclared target(s): ${unexpected.join(', ')}`)
    const addedLines = patchText
      .split('\n')
      .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
      .length
    assert.ok(
      addedLines <= entry.maxAddedLines,
      `${entry.file} exceeded added-line budget: ${addedLines} > ${entry.maxAddedLines}`,
    )
  }
  return manifest.patches.length
}

const UNBOUND_METHOD_TSCONFIGS = [
  'tsconfig.json',
  'tsconfig.workbench-plugin.json',
  'tsconfig.knowledge-plugin.json',
  'tsconfig.console.json',
]

// Standard static methods that never read `this` and are commonly passed as callbacks.
const ALLOWED_STATIC_DETACHED_METHODS = new Set(['Date.now'])

// Oxlint's `typescript/unbound-method` requires `oxlint-tsgolint`, which is not bundled;
// enforce the same invariant directly via the workspace TypeScript compiler.
export async function checkUnboundMethods(rootDir = ROOT_DIR, { tsconfigs = UNBOUND_METHOD_TSCONFIGS, withTypecheck = false } = {}) {
  const { default: ts } = await import('typescript')
  const violations = []
  const seen = new Set()
  const formatHost = {
    getCurrentDirectory: () => rootDir,
    getCanonicalFileName: (fileName) => fileName,
    getNewLine: () => '\n',
  }

  const hasMethodDecl = (sym) => {
    const decls = sym?.getDeclarations() ?? []
    return decls.some((d) => ts.isMethodDeclaration(d) || ts.isMethodSignature(d))
  }

  const isBooleanOnlyContext = (expr) => {
    let cur = expr
    while (cur.parent) {
      const parent = cur.parent
      if (ts.isParenthesizedExpression(parent)) {
        cur = parent
        continue
      }
      if (
        ts.isBinaryExpression(parent)
        && (parent.operatorToken.kind === ts.SyntaxKind.BarBarToken
          || parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
      ) {
        cur = parent
        continue
      }
      if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) return true
      if (ts.isIfStatement(parent) && parent.expression === cur) return true
      if (ts.isWhileStatement(parent) && parent.expression === cur) return true
      if (ts.isDoStatement(parent) && parent.expression === cur) return true
      if (ts.isForStatement(parent) && parent.condition === cur) return true
      if (ts.isConditionalExpression(parent) && parent.condition === cur) return true
      return false
    }
    return false
  }

  const getBindingPropertyName = (bindingElement) => {
    const nameNode = bindingElement.propertyName ?? bindingElement.name
    if (
      ts.isIdentifier(nameNode)
      || ts.isStringLiteral(nameNode)
      || ts.isNumericLiteral(nameNode)
      || ts.isNoSubstitutionTemplateLiteral(nameNode)
    ) {
      return nameNode.text
    }
    return undefined
  }

  const typeHasMethodProperty = (checker, type, propName, visited = new Set()) => {
    if (!type || visited.has(type)) return false
    visited.add(type)
    const nonNull = checker.getNonNullableType(type)
    if (nonNull !== type) return typeHasMethodProperty(checker, nonNull, propName, visited)
    if (type.isUnionOrIntersection()) {
      return type.types.some((part) => typeHasMethodProperty(checker, part, propName, visited))
    }
    return hasMethodDecl(type.getProperty(propName))
  }

  for (const cfgName of tsconfigs) {
    const cfgPath = join(rootDir, cfgName)
    assert.ok(existsSync(cfgPath), `missing tsconfig for unbound-method check: ${cfgPath}`)
    const parsed = ts.readConfigFile(cfgPath, ts.sys.readFile)
    assert.equal(
      parsed.error,
      undefined,
      `failed to read ${cfgName}: ${parsed.error ? ts.flattenDiagnosticMessageText(parsed.error.messageText, '\n') : ''}`,
    )
    const cmd = ts.parseJsonConfigFileContent(parsed.config, ts.sys, rootDir)
    assert.deepEqual(
      cmd.errors.map((err) => ts.flattenDiagnosticMessageText(err.messageText, '\n')),
      [],
      `failed to parse ${cfgName}`,
    )
    const program = ts.createProgram(cmd.fileNames, { ...cmd.options, noEmit: true })
    if (withTypecheck) {
      const diagnostics = ts.getPreEmitDiagnostics(program)
      if (diagnostics.length > 0) {
        throw new Error(`TypeScript diagnostics failed for ${cfgName}:\n${ts.formatDiagnosticsWithColorAndContext(diagnostics, formatHost)}`)
      }
    }
    const checker = program.getTypeChecker()

    for (const sf of program.getSourceFiles()) {
      if (sf.isDeclarationFile) continue
      const rel = relative(rootDir, sf.fileName).replace(/\\/g, '/')
      if (rel.startsWith('..') || rel.startsWith('upstream/') || rel.startsWith('node_modules/')) continue

      const record = (node, exprText) => {
        const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
        const key = `${rel}:${line + 1}:${character + 1}:${exprText}`
        if (seen.has(key)) return
        seen.add(key)
        violations.push(`${rel}:${line + 1}:${character + 1} detached method reference "${exprText}"`)
      }

      const visit = (node) => {
        if (ts.isPropertyAccessExpression(node)) {
          const parent = node.parent
          const safeContext = (ts.isCallExpression(parent) && parent.expression === node)
            || (ts.isTaggedTemplateExpression(parent) && parent.tag === node)
            || (ts.isNewExpression(parent) && parent.expression === node)
            || (ts.isPropertyAccessExpression(parent) && parent.expression === node)
            || ts.isTypeOfExpression(parent)
            || ts.isDeleteExpression(parent)
            || isBooleanOnlyContext(node)
            || (ts.isBinaryExpression(parent) && (
              parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.left === node
              || parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken
              || parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
              || parent.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken
              || parent.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken
              || (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && parent.left === node)
            ))

          if (!safeContext) {
            const exprText = node.getText(sf)
            if (!ALLOWED_STATIC_DETACHED_METHODS.has(exprText)) {
              const sym = checker.getSymbolAtLocation(node.name)
              if (hasMethodDecl(sym)) {
                const objSym = checker.getSymbolAtLocation(node.expression)
                const isNamespaceImport = ((objSym?.flags ?? 0) & ts.SymbolFlags.Alias) !== 0
                  && (objSym?.getDeclarations()?.some((d) => ts.isNamespaceImport(d)) ?? false)
                if (!isNamespaceImport) {
                  record(node, exprText)
                }
              }
            }
          }
        } else if (ts.isBindingElement(node) && !node.dotDotDotToken && ts.isObjectBindingPattern(node.parent)) {
          const propName = getBindingPropertyName(node)
          if (propName !== undefined) {
            const patternType = checker.getTypeAtLocation(node.parent)
            if (typeHasMethodProperty(checker, patternType, propName)) {
              record(node, node.getText(sf))
            }
          }
        }
        ts.forEachChild(node, visit)
      }

      visit(sf)
    }
  }

  assert.deepEqual(
    violations,
    [],
    `unbound method reference(s) detected (preserve receiver or wrap in arrow / .bind):\n  ${violations.join('\n  ')}`,
  )
  return tsconfigs.length
}

export function parseArchitectureCliArgs(argv = process.argv.slice(2)) {
  let skipUnboundMethods = false
  let unboundMethodsOnly = null
  let withTypecheck = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--skip-unbound-methods') {
      skipUnboundMethods = true
    } else if (arg === '--with-typecheck') {
      withTypecheck = true
    } else if (arg === '--unbound-methods-only') {
      const next = argv[++i]
      if (!next) throw new Error('check-architecture-boundaries: --unbound-methods-only requires a tsconfig filename')
      unboundMethodsOnly = next
    } else if (arg.startsWith('--unbound-methods-only=')) {
      const val = arg.slice('--unbound-methods-only='.length)
      if (!val) throw new Error('check-architecture-boundaries: --unbound-methods-only requires a tsconfig filename')
      unboundMethodsOnly = val
    } else {
      throw new Error(`check-architecture-boundaries: unsupported flag ${JSON.stringify(arg)}`)
    }
  }
  return { skipUnboundMethods, unboundMethodsOnly, withTypecheck }
}

function stripYamlComment(line) {
  let quote = ''
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote !== '') {
      if (ch === '\\' && quote === '"') {
        i += 1
      } else if (ch === quote) {
        quote = ''
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#' && (i === 0 || /\s/u.test(line[i - 1]))) {
      return line.slice(0, i)
    }
  }
  return line
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && ((trimmed[0] === '"' && trimmed.at(-1) === '"') || (trimmed[0] === "'" && trimmed.at(-1) === "'"))) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function parseFlowCollection(raw) {
  const trimmed = raw.trim()
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim()
    if (inner === '') return []
    return inner.split(',').map((item) => unquoteYamlScalar(item)).filter((item) => item !== '')
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1).trim()
    if (inner === '') return []
    const keys = []
    let depth = 0
    let start = 0
    for (let i = 0; i <= inner.length; i += 1) {
      const ch = i === inner.length ? ',' : inner[i]
      if (ch === '{' || ch === '[') depth += 1
      else if (ch === '}' || ch === ']') depth -= 1
      else if (ch === ',' && depth === 0) {
        const entry = inner.slice(start, i)
        const colon = entry.indexOf(':')
        if (colon > 0) keys.push(unquoteYamlScalar(entry.slice(0, colon)))
        start = i + 1
      }
    }
    return keys.filter((key) => key !== '')
  }
  return null
}

const COMPOSE_FIELDS = new Set(['volumes', 'networks', 'ports'])

export function parseComposeServices(yamlText) {
  const services = {}
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n')
  let inServices = false
  let serviceIndent = -1
  let currentService = null
  let fieldIndent = -1
  let currentField = null
  let itemIndent = -1

  for (const rawLine of lines) {
    const cleaned = stripYamlComment(rawLine).trimEnd()
    if (cleaned.trim() === '') continue
    const indent = cleaned.length - cleaned.trimStart().length
    const text = cleaned.trimStart()

    if (indent === 0) {
      inServices = /^services\s*:\s*$/u.test(text)
      serviceIndent = -1
      currentService = null
      fieldIndent = -1
      currentField = null
      itemIndent = -1
      continue
    }
    if (!inServices) continue

    if (serviceIndent === -1) serviceIndent = indent
    if (indent === serviceIndent) {
      const svcMatch = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:\s*$/u.exec(text)
      currentService = svcMatch ? unquoteYamlScalar(svcMatch[1]) : null
      if (currentService !== null) {
        services[currentService] = { volumes: [], networks: [], ports: [] }
      }
      fieldIndent = -1
      currentField = null
      itemIndent = -1
      continue
    }
    if (currentService === null) continue

    if (fieldIndent === -1) fieldIndent = indent
    if (indent === fieldIndent) {
      const fieldMatch = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/u.exec(text)
      currentField = null
      itemIndent = -1
      if (!fieldMatch || !COMPOSE_FIELDS.has(fieldMatch[1])) continue
      const fieldName = fieldMatch[1]
      const inlineValue = fieldMatch[2].trim()
      if (inlineValue === '') {
        currentField = fieldName
        continue
      }
      const flowItems = parseFlowCollection(inlineValue)
      if (flowItems !== null) {
        services[currentService][fieldName].push(...flowItems)
      }
      continue
    }
    if (currentField === null || indent < fieldIndent) continue

    if (itemIndent === -1) itemIndent = indent
    if (indent !== itemIndent) continue

    if (text.startsWith('- ')) {
      const value = unquoteYamlScalar(text.slice(2))
      if (value !== '') services[currentService][currentField].push(value)
      continue
    }
    const keyMatch = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:/u.exec(text)
    if (keyMatch) {
      services[currentService][currentField].push(unquoteYamlScalar(keyMatch[1]))
    }
  }
  return services
}

function checkComposeIsolation() {
  for (const composeRel of ['deploy/docker-compose.yml', 'deploy/offline/compose.yaml']) {
    const composePath = join(ROOT_DIR, composeRel)
    const services = parseComposeServices(readNormalized(composePath))
    const serverVolumes = services.server?.volumes ?? []
    assert.equal(
      serverVolumes.some((v) => v.includes('/var/run/docker.sock')),
      false,
      `${composeRel} services.server must never mount /var/run/docker.sock`,
    )
    const browserNetServices = Object.entries(services)
      .filter(([, svc]) => svc.networks.includes('dsmatrix-browser-net'))
      .map(([name]) => name)
      .sort()
    assert.deepEqual(
      browserNetServices,
      ['browser-pool', 'server'],
      `${composeRel} dsmatrix-browser-net must connect strictly ['browser-pool', 'server'] (found ${JSON.stringify(browserNetServices)})`,
    )
    const imNetServices = Object.entries(services)
      .filter(([, svc]) => svc.networks.includes('dsmatrix-im-net'))
      .map(([name]) => name)
      .sort()
    assert.deepEqual(
      imNetServices,
      ['im-gateway', 'server'],
      `${composeRel} dsmatrix-im-net must connect strictly ['im-gateway', 'server'] (found ${JSON.stringify(imNetServices)})`,
    )
    const imGwSvc = services['im-gateway']
    if (imGwSvc !== undefined) {
      const gwNets = [...imGwSvc.networks].sort()
      assert.deepEqual(
        gwNets,
        ['dsmatrix-im-net'],
        `${composeRel} services.im-gateway must connect strictly to ['dsmatrix-im-net'] (found ${JSON.stringify(gwNets)})`,
      )
      assert.equal(
        imGwSvc.ports.length > 0,
        false,
        `${composeRel} services.im-gateway must not expose host ports`,
      )
      assert.equal(
        imGwSvc.volumes.some((v) => v.includes('/var/run/docker.sock')),
        false,
        `${composeRel} services.im-gateway must never mount /var/run/docker.sock`,
      )
    }
  }
}

export async function checkArchitectureBoundaries({ skipUnboundMethods = false } = {}) {
  // 1. Pure-Node enterprise core and protocol packages must have zero Electron dependencies.
  const pureNodeFiles = [
    ...collectSourceFiles(join(ROOT_DIR, 'src', 'pro', 'enterprise')),
    ...collectSourceFiles(join(ROOT_DIR, 'src', 'pro', 'diagnostics')),
    ...collectSourceFiles(join(ROOT_DIR, 'packages')),
    join(ROOT_DIR, 'src', 'pro', 'host-overlays.ts'),
    join(ROOT_DIR, 'src', 'pro', 'host-output-redactor.ts'),
    join(ROOT_DIR, 'src', 'pro', 'fatal-error.ts'),
    join(ROOT_DIR, 'src', 'pro', 'ipc-validation.ts'),
    join(ROOT_DIR, 'src', 'pro', 'atomic-file.ts'),
  ]
  for (const file of pureNodeFiles) {
    const content = readNormalized(file)
    assert.equal(
      /(?:from\s+['"]electron['"]|require\s*\(\s*['"]electron['"]\s*\)|import\s*\(\s*['"]electron['"]\s*\))/u.test(content),
      false,
      `pure-Node boundary violation in ${file}: must not reference electron`,
    )
  }

  // 2. Client plugin bundles and browser-safe sub-entries must stay strictly browser-only with no node:* / electron / Node-side src/pro imports.
  const clientFiles = [
    ...collectSourceFiles(join(ROOT_DIR, 'src', 'workbench-plugin', 'client')),
    ...collectSourceFiles(join(ROOT_DIR, 'packages', 'knowledge-plugin', 'src', 'client')),
    ...collectSourceFiles(join(ROOT_DIR, 'packages', 'knowledge-plugin', 'src', 'shared')),
    ...collectSourceFiles(join(ROOT_DIR, 'apps', 'console', 'src')),
    join(ROOT_DIR, 'packages', 'security-policy', 'src', 'catalog.ts'),
    join(ROOT_DIR, 'packages', 'protocol', 'src', 'automation.ts'),
    join(ROOT_DIR, 'packages', 'protocol', 'src', 'brand-title.ts'),
    join(ROOT_DIR, 'packages', 'protocol', 'src', 'desired-state.ts'),
    join(ROOT_DIR, 'packages', 'protocol', 'src', 'profile.ts'),
    join(ROOT_DIR, 'packages', 'protocol', 'src', 'qr-matrix.ts'),
    join(ROOT_DIR, 'packages', 'protocol', 'src', 'svg-sanitize.ts'),
    join(ROOT_DIR, 'packages', 'protocol', 'src', 'skill-package.ts'),
    join(ROOT_DIR, 'packages', 'protocol', 'src', 'user-questions.ts'),
    join(ROOT_DIR, 'packages', 'protocol', 'src', 'validation.ts'),
  ]
  const nodeBuiltinRe = /(?:from|import|require)\s*(?:\(\s*|\s+)['"](?:node:|electron['"]|(?:fs|path|child_process|crypto|http|https|os|net|tls|worker_threads)['"]|[^'"\n]*\/pro\/(?!brand-mark\.ts['"]))/u
  for (const file of clientFiles) {
    const content = readNormalized(file)
    assert.equal(
      nodeBuiltinRe.test(content),
      false,
      `client plugin boundary violation in ${file}`,
    )
  }

  // 2b. Sandboxed Electron preload scripts must not import Node built-ins or emit non-electron require()/import() calls.
  const preloadNodeRe = /(?:from|import|require)\s*(?:\(\s*|\s+)['"](?:node:|(?:fs|path|child_process|crypto|http|https|os|net|tls|module|worker_threads|stream|util|url|events|timers|zlib|dns|buffer|assert|vm|perf_hooks|readline|tty|querystring|string_decoder|dgram|http2|inspector|async_hooks|diagnostics_channel|v8)(?:\/[^'"]+)?['"])/u
  const preloadSources = [
    join(ROOT_DIR, 'src', 'pro', 'preload-addon.ts'),
    join(ROOT_DIR, 'src', 'pro', 'shell-preload.ts'),
  ]
  for (const preloadFile of preloadSources) {
    const content = readNormalized(preloadFile)
    assert.equal(
      preloadNodeRe.test(content),
      false,
      `sandboxed preload source boundary violation in ${preloadFile}: must not import Node built-ins`,
    )
  }
  const preloadBundles = [
    join(ROOT_DIR, '.build', 'pro-preload.cjs'),
    join(ROOT_DIR, '.build', 'pro-shell-preload.cjs'),
  ]
  for (const bundlePath of preloadBundles) {
    if (!existsSync(bundlePath)) continue
    const code = readNormalized(bundlePath)
    const disallowed = []
    for (const match of code.matchAll(/\b(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/gu)) {
      if (match[1] !== 'electron') disallowed.push(match[1])
    }
    assert.deepEqual(
      [...new Set(disallowed)],
      [],
      `sandboxed preload bundle violation in ${bundlePath}: non-electron require()/import()`,
    )
  }

  // 3. Host plugin entry must stay self-contained without Electron main or shell UI dependencies.
  const workbenchClientDir = join(ROOT_DIR, 'src', 'workbench-plugin', 'client')
  const hostPluginFiles = [
    ...collectSourceFiles(join(ROOT_DIR, 'src', 'workbench-plugin'))
      .filter((file) => !file.startsWith(workbenchClientDir)),
    ...collectSourceFiles(join(ROOT_DIR, 'packages', 'knowledge-plugin', 'src', 'host')),
    ...collectSourceFiles(join(ROOT_DIR, 'packages', 'enterprise-host-plugin', 'src')),
    join(ROOT_DIR, 'src', 'pro', 'enterprise', 'policy-plugin.ts'),
  ]
  const proElectronMainFiles = readdirSync(join(ROOT_DIR, 'src', 'pro'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => entry.name)
    .filter((name) => name === 'extension.ts' || readNormalized(join(ROOT_DIR, 'src', 'pro', name))
      .split('\n')
      .some((line) => !/^\s*import\s+type\b/u.test(line) && /(?:from|import|require)\s*(?:\(\s*|\s+)['"]electron['"]/u.test(line)))
  assert.ok(proElectronMainFiles.length >= 8, `expected >= 8 Electron main modules under src/pro/, found ${proElectronMainFiles.length}`)
  const proMainPattern = proElectronMainFiles
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
    .join('|')
  const hostForbiddenRe = new RegExp(
    `(?:(?:from|import|require)\\s*(?:\\(\\s*|\\s+)['"]electron['"]|(?:from|import|require)\\s*(?:\\(\\s*|\\s+)['"][^'"]*(?:(?:^|\\/)(?:${proMainPattern})|shell-pages))`,
    'u',
  )
  const knowledgeHostFiles = collectSourceFiles(join(ROOT_DIR, 'packages', 'knowledge-plugin', 'src', 'host'))
  const enterpriseHostFiles = collectSourceFiles(join(ROOT_DIR, 'packages', 'enterprise-host-plugin', 'src'))
  const securityPolicyFiles = collectSourceFiles(join(ROOT_DIR, 'packages', 'security-policy', 'src'))
  const runtimeReconcilerFiles = collectSourceFiles(join(ROOT_DIR, 'packages', 'runtime-reconciler', 'src'))
  const runnerFiles = collectSourceFiles(join(ROOT_DIR, 'packages', 'runner', 'src'))
  const orchestratorFiles = collectSourceFiles(join(ROOT_DIR, 'packages', 'orchestrator', 'src'))
  const browserPoolFiles = collectSourceFiles(join(ROOT_DIR, 'packages', 'browser-pool', 'src'))
  const imAdaptersFiles = collectSourceFiles(join(ROOT_DIR, 'packages', 'im-adapters', 'src'))
  const imGatewayFiles = collectSourceFiles(join(ROOT_DIR, 'packages', 'im-gateway', 'src'))
  const knowledgeHostForbiddenRe = /(?:from|import|require)\s*(?:\(\s*|\s+)['"](?:@deepseek-ai\/|zod['"/])/u
  for (const file of [...knowledgeHostFiles, ...enterpriseHostFiles, ...securityPolicyFiles, ...runtimeReconcilerFiles, ...runnerFiles, ...orchestratorFiles, ...browserPoolFiles, ...imAdaptersFiles, ...imGatewayFiles]) {
    const content = readNormalized(file)
    if (knowledgeHostForbiddenRe.test(content)) {
      throw new Error(`Shared package / host / runner / orchestrator / browser-pool / im must not statically import @deepseek-ai/* or zod: ${file}`)
    }
  }
  const srcProImportRe = /(?:from|import|require)\s*(?:\(\s*|\s+)['"][^'"]*(?:\/src\/pro\/|\/pro\/)/u
  for (const file of [...runtimeReconcilerFiles, ...runnerFiles, ...orchestratorFiles, ...browserPoolFiles, ...imAdaptersFiles, ...imGatewayFiles]) {
    const content = readNormalized(file)
    assert.equal(
      srcProImportRe.test(content),
      false,
      `packages/runtime-reconciler, packages/runner, packages/orchestrator, packages/browser-pool, and packages/im-* must not back-import src/pro/: ${file}`,
    )
  }
  const imForbiddenServerOrDbRe = /(?:from|import|require)\s*(?:\(\s*|\s+)['"](?:[^'"]*apps\/server\/|pg['"/]|better-sqlite3['"/]|node:sqlite['"])/u
  for (const file of [...imAdaptersFiles, ...imGatewayFiles]) {
    const content = readNormalized(file)
    assert.equal(
      imForbiddenServerOrDbRe.test(content),
      false,
      `packages/im-* must remain strictly decoupled from apps/server and database drivers: ${file}`,
    )
  }
  // Management server must never directly reference or mount Docker's daemon socket
  // or import container orchestrator / browser-pool driver or server internals.
  const serverSourceFiles = collectSourceFiles(join(ROOT_DIR, 'apps', 'server', 'src'))
  const serverOrchestratorImportRe = /(?:createDockerDriver|createKubernetesDriver|createOrchestratorServer|docker-driver|kubernetes-driver|createBrowserPoolManager|createBrowserPoolServer|startEgressProxy|AccountReconciler|createImGatewayServer|createWeixinIlinkDriver|createWecomAibotDriver)/u
  for (const serverFile of serverSourceFiles) {
    const content = readNormalized(serverFile)
    assert.equal(
      content.includes('/var/run/docker.sock'),
      false,
      `apps/server/src must never touch /var/run/docker.sock directly (${serverFile}); delegate to packages/orchestrator`,
    )
    assert.equal(
      serverOrchestratorImportRe.test(content),
      false,
      `apps/server/src must not import orchestrator or browser-pool server/driver internals (${serverFile}); use @dsmatrix/orchestrator/client or @dsmatrix/browser-pool/client`,
    )
  }
  checkComposeIsolation()
  for (const hostFile of hostPluginFiles) {
    const content = readNormalized(hostFile)
    assert.equal(
      hostForbiddenRe.test(content),
      false,
      `host plugin boundary violation in ${hostFile}`,
    )
  }

  // 3b. Plugins must obtain services and listeners from their own Context rather than Cordis root.
  const cordisRootRe = /(?:\b(?:Context|symbols)\.root\b|Symbol\.for\(\s*['"]cordis\.root['"]\s*\))/u
  for (const file of [...hostPluginFiles, ...clientFiles]) {
    const content = readNormalized(file)
    assert.equal(
      cordisRootRe.test(content),
      false,
      `Cordis root context access is forbidden in ${file}; declare inject or use ctx.get(name) / { global: true }`,
    )
  }

  // 4. Unified plugin check: no standalone policy-plugin.mjs build, packaging, or lookup regressions.
  const buildProLines = readNormalized(join(ROOT_DIR, 'scripts', 'build-pro.mjs'))
    .split('\n')
    .filter((line) => !line.includes('rmSync'))
    .join('\n')
  assert.equal(buildProLines.includes('policy-plugin.mjs'), false, 'build-pro.mjs must not build standalone policy-plugin.mjs')
  assert.equal(readNormalized(join(ROOT_DIR, 'scripts', 'pro-builder-overlay.mjs')).includes('policy-plugin.mjs'), false)
  assert.equal(readNormalized(join(ROOT_DIR, 'src', 'pro', 'resources.ts')).includes('policy-plugin.mjs'), false)

  // 5. In-app confirmation convergence: dialog.showMessageBox stays confined to OS permission prompts,
  // and two-phase join preview + confirmed sign-out + in-page runtime confirm hooks exist.
  const proRootFiles = readdirSync(join(ROOT_DIR, 'src', 'pro'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => readNormalized(join(ROOT_DIR, 'src', 'pro', entry.name)))
  const extensionSource = [
    ...proRootFiles,
    readNormalized(join(ROOT_DIR, 'src', 'pro', 'shell-pages', 'modal-controller.ts')),
  ].join('\n')
  const msgBoxMatches = extensionSource.match(/\bdialog\.showMessageBox\b/g) ?? []
  assert.ok(
    msgBoxMatches.length <= 4,
    `expected <= 4 dialog.showMessageBox calls (confirmAuthorization & macFolderAccess.ask), got ${msgBoxMatches.length}`,
  )
  assert.ok(extensionSource.includes('PRO_IPC.enterpriseJoinPreview'), 'main process IPC must handle enterpriseJoinPreview')
  assert.ok(extensionSource.includes('pendingJoinConfirmations') && extensionSource.includes('confirmationToken'), 'main process IPC must bind join preview confirmation tokens')
  assert.ok(extensionSource.includes("'sign-out-confirmed'"), 'main process IPC must handle sign-out-confirmed')
  assert.ok(extensionSource.includes('confirmInPage'), 'main process IPC must handle agentRuntimeSetSource confirmInPage')

  // 6. Upstream patch manifest targets and added-line budgets.
  const patchCount = validatePatchManifest(join(ROOT_DIR, 'upstream-patches'))

  // 7. Type-checked unbound method guard across all workspace tsconfigs.
  const checkedTsconfigs = skipUnboundMethods ? 0 : await checkUnboundMethods(ROOT_DIR)
  return { pureNodeFiles: pureNodeFiles.length, clientFiles: clientFiles.length, patchCount, checkedTsconfigs }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const { skipUnboundMethods, unboundMethodsOnly, withTypecheck } = parseArchitectureCliArgs()
  if (unboundMethodsOnly !== null) {
    const count = await checkUnboundMethods(ROOT_DIR, { tsconfigs: [unboundMethodsOnly], withTypecheck })
    console.log(
      `✓ ${withTypecheck ? 'typecheck + ' : ''}unbound methods verified (${unboundMethodsOnly}, count=${count})`,
    )
  } else {
    const summary = await checkArchitectureBoundaries({ skipUnboundMethods })
    console.log(
      `✓ architecture boundaries verified (pureNodeFiles=${summary.pureNodeFiles}, clientFiles=${summary.clientFiles}, patches=${summary.patchCount}, unboundMethodTsconfigs=${summary.checkedTsconfigs})`,
    )
  }
}
