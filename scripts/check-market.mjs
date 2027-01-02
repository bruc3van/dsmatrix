/**
 * The organisation market, end to end: the real management server, a fake
 * public plugin index, and the desktop client's real ServerSession.
 *
 * Covers: reading a public index (malformed entries skipped), approving one
 * pinned version and entering an internal plugin by hand, the organisation
 * index served in format 1 (checked with the official validator) behind a
 * per-person address that stops working when the person is disabled, blocked
 * plugins reaching everyone's document, and the skill library: skills for
 * everyone, optional skills a person installs from the client, profile skills
 * of the same name winning, and every change audited.
 */
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build as esbuild } from 'esbuild'
import { validateEnrollment } from '@dsmatrix/protocol'
import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { createSealer } from '../apps/server/src/crypto.ts'
import { openDb } from '../apps/server/src/db.ts'
import { compareSemver, createMarket, readSourceDocument } from '../apps/server/src/market.ts'
import { PLAIN_CODEC, ServerSession } from '../src/pro/enterprise/server-session.ts'

// The official validator, from the upstream DSH workspace (preferring the built
// lib/ entry and falling back to bundling its TypeScript source or a root pnpm
// store copy when lib/ has not been compiled yet).
const repoRoot = join(import.meta.dirname, '..')
const upstreamRoot = join(repoRoot, 'upstream', 'deepseek-harness')
const upstreamBuilt = join(upstreamRoot, 'packages', 'util', 'plugin-market-index', 'lib', 'index.js')
const upstreamSrc = join(upstreamRoot, 'packages', 'util', 'plugin-market-index', 'src', 'index.ts')
let validatorEntry = existsSync(upstreamBuilt) ? upstreamBuilt : undefined
let validatorTempDir
if (validatorEntry === undefined && existsSync(upstreamSrc)) {
  validatorTempDir = mkdtempSync(join(tmpdir(), 'dsh-market-validator-'))
  validatorEntry = join(validatorTempDir, 'plugin-market-index.mjs')
  await esbuild({
    entryPoints: [upstreamSrc],
    bundle: true,
    platform: 'node',
    format: 'esm',
    tsconfig: join(upstreamRoot, 'tsconfig.base.json'),
    outfile: validatorEntry,
  })
}
if (validatorEntry === undefined) {
  const store = join(repoRoot, 'node_modules', '.pnpm')
  if (existsSync(store)) {
    validatorEntry = readdirSync(store)
      .map(name => join(store, name, 'node_modules', '@deepseek-ai', 'dsh-plugin-market-index', 'lib', 'index.js'))
      .find(entry => existsSync(entry))
  }
}
assert.ok(validatorEntry, 'the official plugin index validator is installed with the DSH runtime')
const { parseMarketIndex } = await import(pathToFileURL(validatorEntry).href)
if (validatorTempDir !== undefined) rmSync(validatorTempDir, { recursive: true, force: true })

const COMMIT = 'a'.repeat(40)
const PNG = 'data:image/png;base64,' + Buffer.from('not really a png').toString('base64')
const publicIndex = {
  format: 1,
  title: { en: 'Community picks', zh: '社区精选' },
  metadata: { categories: { tools: { title: { en: 'Tools', zh: '工具' } } }, labels: { hot: { title: 'Hot' } } },
  plugins: [
    {
      name: 'dsh-weekly', title: { en: 'Weekly report', zh: '周报助手' }, description: 'Drafts a weekly report from your commits.', author: 'Ann',
      icon: PNG, homepage: 'https://example.com/weekly', repository: { url: 'https://github.com/ann/dsh-weekly' },
      metadata: { category: 'tools', keywords: ['report', '周报'], labels: ['hot'], sortKeys: { stars: 9 } },
      versions: [
        { version: '1.2.0', publishTimestamp: 1_790_000_000, source: { type: 'npm' }, engines: { dsh: '>=0.2.0' } },
        { version: '1.10.0', publishTimestamp: 1_791_000_000, source: { type: 'npm' } },
        { version: '2.0.0-beta.1', publishTimestamp: 1_792_000_000, source: { type: 'npm' } },
      ],
    },
    {
      name: '@acme/git-tool', title: 'Git tool', icon: 'icons/git.svg',
      metadata: { category: 'undeclared' },
      versions: [{ version: '0.3.1', publishTimestamp: 1_790_500_000, source: { type: 'git', url: 'https://github.com/acme/git-tool', commit: COMMIT, path: 'packages/tool' } }],
    },
    { name: 'Bad Name', versions: [{ version: '1.0.0', publishTimestamp: 1, source: { type: 'npm' } }] },
    { name: 'no-versions', versions: [{ version: 'latest', publishTimestamp: 1, source: { type: 'npm' } }] },
  ],
}

assert.ok(compareSemver('1.10.0', '1.2.0') > 0 && compareSemver('2.0.0', '2.0.0-beta.1') > 0)
{
  const doc = readSourceDocument(publicIndex, 'https://index.example/plugins/index.json')
  assert.deepEqual([...doc.plugins.keys()], ['dsh-weekly', '@acme/git-tool'], 'entries without a valid name or exact version are skipped')
  assert.deepEqual(doc.plugins.get('dsh-weekly').versions.map(entry => entry.version), ['2.0.0-beta.1', '1.10.0', '1.2.0'], 'versions are in SemVer order')
  assert.equal(doc.plugins.get('@acme/git-tool').icon, 'https://index.example/plugins/icons/git.svg', 'a relative icon resolves against its index')
  assert.equal(doc.plugins.get('@acme/git-tool').category, undefined, 'an undeclared category is dropped')
  console.log('✓ a public index is read leniently: bad entries are skipped, icons resolved, versions ordered')
}

const work = mkdtempSync(join(tmpdir(), 'dsh-market-check-'))
let served = publicIndex
const indexServer = createServer((req, res) => {
  if (req.url === '/broken.json') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"format": 2}'); return }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(served))
})
await new Promise(resolve => indexServer.listen(0, '127.0.0.1', resolve))
const indexBase = 'http://127.0.0.1:' + String(indexServer.address().port)

const config = loadConfig({
  DSMATRIX_PUBLIC_URL: 'http://127.0.0.1', DSMATRIX_SERVER_SECRET: 'm'.repeat(40), PORT: '0', HOST: '127.0.0.1',
  DSMATRIX_TENANT_ID: 'acme', DSMATRIX_TENANT_NAME: 'Acme', DSMATRIX_DEV_LOGIN: '1', DSMATRIX_ALLOW_PRIVATE_ENDPOINTS: '1', DSMATRIX_BOOTSTRAP_TOKEN: 'bootstrap-secret',
})
const app = await createApp({ config, db: await openDb(process.env.DSMATRIX_CHECK_DATABASE_URL ?? 'sqlite:' + join(work, 'server.sqlite')) })
const base = await app.listen()
config.publicUrl = base

let cookie = ''
async function admin(method, path, body) {
  const response = await fetch(base + path, { method, headers: { cookie, ...body !== undefined && { 'content-type': 'application/json' } }, ...body !== undefined && { body: JSON.stringify(body) } })
  return { status: response.status, body: await response.json() }
}
function browserFor(email) {
  return async (url) => {
    const page = await fetch(url, { redirect: 'manual' })
    const flow = /name="flow" value="([^"]+)"/.exec(await page.text())?.[1]
    const submitted = await fetch(base + '/v1/auth/dev', { method: 'POST', redirect: 'manual', body: new URLSearchParams({ flow, email }) })
    await fetch(submitted.headers.get('location'))
  }
}

try {
  const login = await fetch(base + '/admin/api/session', { method: 'POST', body: JSON.stringify({ token: 'bootstrap-secret' }) })
  cookie = login.headers.get('set-cookie').split(';')[0]
  const alice = (await admin('POST', '/admin/api/users', { name: 'Alice', email: 'alice@acme.example' })).body
  await admin('POST', '/admin/api/users', { name: 'Bob', email: 'bob@acme.example' })
  const enrollment = validateEnrollment((await admin('GET', '/admin/api/enrollment')).body).value
  const sessionFor = (name) => new ServerSession({ enrollment, home: join(work, name), secrets: PLAIN_CODEC, openBrowser: browserFor(name + '@acme.example'), clientVersion: '1.0.0', signInTimeoutMs: 3000 })
  const session = sessionFor('alice')
  await session.signIn()
  const bob = sessionFor('bob')
  await bob.signIn()

  let state = await session.fetchDesiredState()
  assert.equal(state.plugins, undefined, 'an empty market adds nothing to the document')

  // ---- sources ----
  assert.equal((await admin('POST', '/admin/api/market/sources', { url: indexBase + '/broken.json' })).body.error, 'invalid_index')
  const source = (await admin('POST', '/admin/api/market/sources', { url: indexBase + '/index.json' })).body
  assert.equal(source.pluginCount, 2)
  assert.deepEqual(source.title, { en: 'Community picks', zh: '社区精选' })
  assert.equal((await admin('POST', '/admin/api/market/sources', { url: indexBase + '/index.json' })).status, 409, 'a source is added once')
  const page = (await admin('GET', '/admin/api/market/sources/' + source.id + '/plugins?q=周报')).body
  assert.deepEqual([page.total, page.entries[0].name, page.entries[0].company], [1, 'dsh-weekly', null], 'search covers translated titles and keywords')
  console.log('✓ a public index is added as a source and searched from the console')

  // ---- approving ----
  const approved = (await admin('POST', '/admin/api/market/plugins', { sourceId: source.id, name: 'dsh-weekly', version: '1.10.0', note: 'Reviewed by IT', featured: true })).body
  assert.equal(approved.version.version, '1.10.0')
  assert.equal((await admin('POST', '/admin/api/market/plugins', { sourceId: source.id, name: 'dsh-weekly', version: '9.9.9' })).body.error, 'version_not_in_source')
  const internal = (await admin('POST', '/admin/api/market/plugins', {
    name: '@acme/crm', version: '3.1.0', source: { type: 'npm', registry: 'https://npm.acme.example/' }, title: 'CRM lookup', description: 'Look up customers in the company CRM.',
  })).body
  assert.equal(internal.version.source.registry, 'https://npm.acme.example/')
  assert.equal((await admin('POST', '/admin/api/market/plugins', { name: 'x', version: '1.0', source: { type: 'npm' } })).body.error, 'invalid_plugin_version', 'only exact versions are approved')
  assert.equal((await admin('POST', '/admin/api/market/plugins', { name: 'x', version: '1.0.0', source: { type: 'git', url: 'https://github.com/a/b', commit: 'main' } })).body.error, 'invalid_plugin_version', 'Git sources pin a commit')
  // Refreshing the source keeps the approved copy as it was reviewed.
  served = { ...publicIndex, plugins: publicIndex.plugins.map(plugin => plugin.name === 'dsh-weekly' ? { ...plugin, description: 'Changed upstream.' } : plugin) }
  await admin('POST', '/admin/api/market/sources/' + source.id + '/refresh')
  assert.equal((await admin('GET', '/admin/api/market')).body.plugins.find(item => item.name === 'dsh-weekly').description, 'Drafts a weekly report from your commits.')
  console.log('✓ one pinned version is approved from a source; internal plugins are entered by hand')

  // ---- the organisation index ----
  state = await session.fetchDesiredState()
  const indexUrl = state.plugins.indexes[0]
  assert.match(indexUrl, new RegExp('^' + base.replace(/[.]/g, '\\.') + '/v1/market/[^/]+\\.[0-9a-z]+\\.[A-Za-z0-9_-]{32}/index\\.json$'), 'the organisation index comes first in the document behind a rotating bucket token')
  const legacySig = createHmac('sha256', config.secret).update('market-index\n' + app.store.tenantId + '\n' + alice.id).digest('base64url').slice(0, 32)
  assert.equal((await fetch(base + '/v1/market/' + alice.id + '.' + legacySig + '/index.json')).status, 404, 'FIX-023: legacy permanent two-part tokens are rejected')
  let fakeNow = 10_000
  const timedMarket = createMarket(app.store.db, app.store.tenantId, config, fetch, createSealer(config.secret), { now: () => fakeNow, tokenRotateMs: 1000, tokenGraceBuckets: 2 })
  const urlBucket10 = timedMarket.indexUrl(alice.id)
  fakeNow = 10_500
  assert.equal(timedMarket.indexUrl(alice.id), urlBucket10, 'token stays identical within one rotation bucket')
  fakeNow = 11_000
  const urlBucket11 = timedMarket.indexUrl(alice.id)
  assert.notEqual(urlBucket11, urlBucket10, 'token rotates when entering next bucket')
  const extractToken = (u) => new URL(u).pathname.split('/')[3]
  assert.equal(timedMarket.tokenUser(extractToken(urlBucket10)), alice.id, 'previous bucket stays valid during grace period')
  fakeNow = 13_000
  assert.equal(timedMarket.tokenUser(extractToken(urlBucket10)), undefined, 'FIX-023: expired bucket outside grace window is rejected')
  assert.equal(timedMarket.tokenUser(extractToken(urlBucket11)), alice.id, 'newer bucket within grace stays valid')
  const bobUrl = (await bob.fetchDesiredState()).plugins.indexes[0]
  assert.notEqual(bobUrl, indexUrl, 'every person has their own index address')
  const index = await (await fetch(indexUrl)).json()
  const parsed = parseMarketIndex(index, indexUrl)
  assert.deepEqual(parsed.plugins.map(plugin => plugin.name), ['dsh-weekly', '@acme/crm'], 'recommended plugins come first')
  assert.deepEqual(parsed.plugins[0].versions.map(entry => entry.version), ['1.10.0'], 'only the approved version is listed')
  assert.deepEqual(parsed.plugins[0].metadata.labels, ['recommended'])
  assert.equal(parsed.plugins[1].versions[0].source.registry, 'https://npm.acme.example/')
  assert.equal(parsed.title.zh, 'Acme 精选插件')
  assert.equal((await fetch(indexUrl.replace(/\.[^./]+\/index\.json$/, '.forged/index.json'))).status, 404, 'a forged address is refused')
  console.log('✓ the organisation index passes the official format 1 validator, behind a per-person address')

  // ---- blocking ----
  await admin('POST', '/admin/api/market/blocked', { name: 'evil-plugin', note: 'Uploads files' })
  state = await session.fetchDesiredState()
  assert.deepEqual(state.plugins.blocked, ['evil-plugin'], 'blocked plugins reach every document')
  const profile = (await admin('POST', '/admin/api/profiles', { name: 'Team', spec: { plugins: { required: [{ name: 'evil-plugin', spec: 'evil-plugin@1.0.0' }], blocked: ['other'] } } })).body
  const binding = (await admin('POST', '/admin/api/bindings', { profileId: profile.id, targetType: 'tenant' })).body
  state = await session.fetchDesiredState()
  assert.deepEqual(state.plugins.blocked, ['evil-plugin', 'other'], 'a profile adds to the blocked list')
  assert.deepEqual(state.plugins.required, [], 'a blocked plugin is never required')
  await admin('DELETE', '/admin/api/bindings/' + binding.id)
  await admin('DELETE', '/admin/api/market/plugins/evil-plugin')
  console.log('✓ blocked plugins are added to every person\'s document and win over required ones')

  // ---- skills ----
  const skillFiles = { 'SKILL.md': '---\nname: weekly\ndescription: Weekly report format\n---\n\nUse headings.\n' }
  assert.equal((await admin('PUT', '/admin/api/skills/Bad%20Id', { title: 'x', distribution: 'everyone', files: skillFiles })).body.error, 'invalid_skill')
  assert.equal((await admin('PUT', '/admin/api/skills/weekly', { title: 'x', distribution: 'everyone', files: { 'README.md': 'x' } })).body.error, 'invalid_skill', 'a skill needs SKILL.md')
  await admin('PUT', '/admin/api/skills/weekly', { title: 'Weekly report', distribution: 'everyone', files: skillFiles })
  await admin('PUT', '/admin/api/skills/contract-review', { title: 'Contract review', description: 'What legal checks first', distribution: 'optional', files: { 'SKILL.md': '# Contract review\n', 'checklist.md': '- parties\n' } })
  state = await session.fetchDesiredState()
  assert.deepEqual(state.skills.map(skill => skill.name), ['weekly'], 'skills for everyone are delivered; optional ones wait for the person')
  let listed = await session.listSkills()
  assert.deepEqual(listed.map(skill => [skill.id, skill.distribution, skill.installed]), [['contract-review', 'optional', false], ['weekly', 'everyone', true]])
  const before = state.revision
  listed = await session.setSkill('contract-review', true)
  assert.equal(listed.find(skill => skill.id === 'contract-review').installed, true)
  state = await session.fetchDesiredState()
  assert.ok(state.revision > before, 'installing a skill raises the revision, so the client fetches again')
  assert.deepEqual(state.skills.map(skill => skill.name).sort(), ['contract-review', 'weekly'])
  const contractSkill = state.skills.find(skill => skill.name === 'contract-review')
  assert.equal(contractSkill.files, undefined, 'protocol 10 desired state omits inline skill files')
  assert.ok(contractSkill.bundle?.sha256, 'protocol 10 desired state carries bundle metadata')
  const contractFiles = await session.fetchSkillBundle(contractSkill.bundle.sha256)
  assert.equal(contractFiles['checklist.md'], '- parties\n')
  await assert.rejects(bob.fetchSkillBundle(contractSkill.bundle.sha256), /HTTP 404/, 'another person cannot fetch an unassigned skill bundle')
  assert.deepEqual((await bob.fetchDesiredState()).skills.map(skill => skill.name), ['weekly'], 'one person\'s choice does not reach another')
  await assert.rejects(session.setSkill('weekly', false), /HTTP 409/, 'a skill for everyone cannot be removed by one person')
  const detail = (await admin('GET', '/admin/api/skills/contract-review')).body
  assert.deepEqual([detail.subscribers, detail.subscriberIds], [1, [alice.id]])
  // Editing the files raises the version; editing only the title does not.
  await admin('PUT', '/admin/api/skills/weekly', { title: 'Weekly report v2', distribution: 'everyone', files: skillFiles })
  assert.equal((await admin('GET', '/admin/api/skills/weekly')).body.version, 1)
  await admin('PUT', '/admin/api/skills/weekly', { title: 'Weekly report', distribution: 'everyone', files: { 'SKILL.md': skillFiles['SKILL.md'] + 'Keep it short.\n' } })
  assert.equal((await admin('GET', '/admin/api/skills/weekly')).body.version, 2)
  // A profile's skill of the same name wins over the library's.
  const own = (await admin('POST', '/admin/api/profiles', { name: 'Own', spec: { skills: [{ name: 'weekly', files: { 'SKILL.md': '# Team version\n' } }] } })).body
  const ownBinding = (await admin('POST', '/admin/api/bindings', { profileId: own.id, targetType: 'user', targetId: alice.id })).body
  state = await session.fetchDesiredState()
  const overriddenWeekly = state.skills.find(skill => skill.name === 'weekly')
  assert.equal((await session.fetchSkillBundle(overriddenWeekly.bundle.sha256))['SKILL.md'], '# Team version\n')
  await admin('DELETE', '/admin/api/bindings/' + ownBinding.id)
  await admin('DELETE', '/admin/api/skills/contract-review')
  assert.deepEqual((await session.listSkills()).map(skill => skill.id), ['weekly'])
  assert.deepEqual((await session.fetchDesiredState()).skills.map(skill => skill.name), ['weekly'], 'a deleted skill leaves every document')

  // ---- FIX-014: profile-scoped skills via skillLibrary reference (live updates & deletions) ----
  const profileSkillRes = await admin('PUT', '/admin/api/skills/team-guide', {
    title: 'Team guide', distribution: 'profile', files: { 'SKILL.md': '# Guide v1\n' },
  })
  assert.equal(profileSkillRes.status, 200, 'FIX-014: skill library accepts distribution=profile')
  assert.equal((await session.listSkills()).some(s => s.id === 'team-guide'), false, 'profile-scoped skill is hidden from employee self-service list')
  await assert.rejects(session.setSkill('team-guide', true), /HTTP 409/, 'profile-scoped skill cannot be self-subscribed')
  assert.equal((await bob.fetchDesiredState()).skills.some(s => s.name === 'team-guide'), false, 'unbound employee does not receive profile skill')
  const libProfile = (await admin('POST', '/admin/api/profiles', { name: 'SkillLib', spec: { skillLibrary: ['team-guide'] } })).body
  const libBinding = (await admin('POST', '/admin/api/bindings', { profileId: libProfile.id, targetType: 'user', targetId: alice.id })).body
  state = await session.fetchDesiredState()
  assert.equal((await session.fetchSkillBundle(state.skills.find(s => s.name === 'team-guide').bundle.sha256))['SKILL.md'], '# Guide v1\n', 'FIX-014: bound user gets live skillLibrary content')
  await admin('PUT', '/admin/api/skills/team-guide', { title: 'Team guide', distribution: 'profile', files: { 'SKILL.md': '# Guide v2\n' } })
  state = await session.fetchDesiredState()
  assert.equal((await session.fetchSkillBundle(state.skills.find(s => s.name === 'team-guide').bundle.sha256))['SKILL.md'], '# Guide v2\n', 'FIX-014: updating library skill propagates without re-saving profile')
  await admin('DELETE', '/admin/api/skills/team-guide')
  state = await session.fetchDesiredState()
  assert.equal(state.skills.some(s => s.name === 'team-guide'), false, 'FIX-014: deleting library skill removes it from profile-bound devices')
  await admin('DELETE', '/admin/api/bindings/' + libBinding.id)

  // ---- batch skill folder upload API ----
  const revBeforeBatch = (await session.fetchDesiredState()).revision
  const batchCreated = await admin('POST', '/admin/api/skills/batch', {
    distribution: 'everyone',
    onConflict: 'skip',
    skills: [
      {
        id: 'batch-alpha',
        title: 'Batch Alpha',
        description: 'First batch skill',
        files: {
          'SKILL.md': '---\nname: batch-alpha\ndescription: First batch skill\n---\n\n# Alpha\n',
          'scripts/run.py': 'print("hello alpha")\n',
          'references/guide.md': '# Guide\n',
        },
      },
      {
        id: 'batch-beta',
        title: 'Batch Beta',
        distribution: 'optional',
        files: {
          'SKILL.md': '# Beta\n',
          'scripts/deploy.sh': 'echo beta\n',
        },
      },
    ],
  })
  assert.equal(batchCreated.status, 200)
  assert.deepEqual(batchCreated.body, { created: ['batch-alpha', 'batch-beta'], updated: [], skipped: [] })
  state = await session.fetchDesiredState()
  assert.equal(state.revision, revBeforeBatch + 1, 'batch import bumps revision once for the whole batch')
  const batchAlphaFiles = await session.fetchSkillBundle(state.skills.find(s => s.name === 'batch-alpha').bundle.sha256)
  assert.equal(batchAlphaFiles['scripts/run.py'], 'print("hello alpha")\n')
  assert.equal(batchAlphaFiles['references/guide.md'], '# Guide\n')

  // Subscribe alice to optional batch-beta, then test skip vs overwrite + subscription clearing
  await session.setSkill('batch-beta', true)
  assert.equal((await admin('GET', '/admin/api/skills/batch-beta')).body.subscribers, 1)

  const batchMixed = await admin('POST', '/admin/api/skills/batch', {
    distribution: 'everyone',
    onConflict: 'skip',
    skills: [
      {
        id: 'batch-alpha',
        title: 'Batch Alpha Unchanged Skip',
        files: { 'SKILL.md': '# Should be skipped\n' },
      },
      {
        id: 'batch-beta',
        title: 'Batch Beta Overwritten',
        overwrite: true,
        files: {
          'SKILL.md': '# Beta v2\n',
          'scripts/deploy.sh': 'echo beta-v2\n',
        },
      },
    ],
  })
  assert.equal(batchMixed.status, 200)
  assert.deepEqual(batchMixed.body, { created: [], updated: ['batch-beta'], skipped: ['batch-alpha'] })
  assert.equal((await admin('GET', '/admin/api/skills/batch-alpha')).body.title, 'Batch Alpha', 'skipped conflict keeps existing content')
  const updatedBeta = (await admin('GET', '/admin/api/skills/batch-beta')).body
  assert.equal(updatedBeta.version, 2)
  assert.equal(updatedBeta.distribution, 'everyone')
  assert.equal(updatedBeta.subscribers, 0, 'leaving optional via batch overwrite clears stale subscriptions')

  // Validation errors abort the entire batch atomically without partial writes
  assert.equal((await admin('POST', '/admin/api/skills/batch', { skills: [] })).body.error, 'invalid_skill_batch')
  assert.equal((await admin('POST', '/admin/api/skills/batch', {
    distribution: 'everyone',
    onConflict: 'bogus',
    skills: [{ id: 'batch-gamma', title: 'Gamma', files: { 'SKILL.md': '# Gamma\n' } }],
  })).body.error, 'invalid_conflict_policy')
  assert.equal((await admin('POST', '/admin/api/skills/batch', {
    distribution: 'everyone',
    skills: [
      { id: 'batch-gamma', title: 'Gamma 1', files: { 'SKILL.md': '# G1\n' } },
      { id: 'batch-gamma', title: 'Gamma 2', files: { 'SKILL.md': '# G2\n' } },
    ],
  })).body.error, 'duplicate_skill_id')
  assert.equal((await admin('POST', '/admin/api/skills/batch', {
    distribution: 'everyone',
    skills: [
      { id: 'batch-gamma', title: 'Gamma', files: { 'SKILL.md': '# Gamma\n' } },
      { id: 'batch-delta', title: 'Delta Missing SKILL', files: { 'README.md': 'no skill.md' } },
    ],
  })).body.error, 'invalid_skill')
  assert.equal((await admin('GET', '/admin/api/skills/batch-gamma')).status, 404, 'failed batch validation must not write earlier items')

  // Audit log records batch import
  const auditRes = await admin('GET', '/admin/api/audit?action=skill.batch_imported')
  assert.equal(auditRes.status, 200)
  assert.ok(auditRes.body.some(e => e.action === 'skill.batch_imported' && Array.isArray(e.detail?.created) && e.detail.created.includes('batch-alpha')))

  await admin('DELETE', '/admin/api/skills/batch-alpha')
  await admin('DELETE', '/admin/api/skills/batch-beta')

  console.log('✓ the skill library delivers skills for everyone, and optional ones each person installs')

  // ---- hosted .tgz package uploads, built-in read-only npm registry & org mirror settings ----
  function makeTgz(entries) {
    const blocks = []
    for (const [name, data, typeFlag = '0'] of entries) {
      const content = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')
      const header = Buffer.alloc(512, 0)
      header.write(name, 0, 100, 'utf8')
      header.write('0000644\0', 100, 8, 'ascii')
      header.write('0000000\0', 108, 8, 'ascii')
      header.write('0000000\0', 116, 8, 'ascii')
      header.write(content.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
      header.write('00000000000\0', 136, 12, 'ascii')
      header.fill(32, 148, 156)
      header.write(typeFlag, 156, 1, 'ascii')
      header.write('ustar\0', 257, 6, 'ascii')
      header.write('00', 263, 2, 'ascii')
      let sum = 0
      for (let i = 0; i < 512; i += 1) sum += header[i]
      header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
      blocks.push(header)
      if (content.length > 0) {
        blocks.push(content)
        const rem = content.length % 512
        if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0))
      }
    }
    blocks.push(Buffer.alloc(1024, 0))
    return gzipSync(Buffer.concat(blocks))
  }
  function paxRecord(key, value) {
    const body = `${key}=${value}\n`
    let len = Buffer.byteLength(body) + 2
    while (true) {
      const line = `${len} ${body}`
      const actual = Buffer.byteLength(line)
      if (actual === len) return Buffer.from(line, 'utf8')
      len = actual
    }
  }
  async function uploadTgz(buf, query = '') {
    const response = await fetch(base + '/admin/api/market/packages' + (query ? '?' + query : ''), {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/gzip' },
      body: buf,
    })
    return { status: response.status, body: await response.json() }
  }
  async function uploadMultipart(buf, metadata) {
    const form = new FormData()
    form.set('metadata', JSON.stringify(metadata))
    form.set('file', new Blob([buf], { type: 'application/gzip' }), 'plugin.tgz')
    const response = await fetch(base + '/admin/api/market/packages', {
      method: 'POST',
      headers: { cookie },
      body: form,
    })
    return { status: response.status, body: await response.json() }
  }

  // Invalid tarballs (bad gzip, missing dsh.bundle, path traversal, symlinks, non-strict semver, workspace engines, PAX traversal after non-ASCII) are rejected cleanly.
  assert.equal((await uploadTgz(Buffer.from('not-gzip'))).body.error, 'invalid_package')
  assert.equal((await uploadTgz(makeTgz([['package/package.json', JSON.stringify({ name: 'plain-lib', version: '1.0.0' })]]))).body.error, 'not_dsh_plugin')
  assert.equal((await uploadTgz(makeTgz([['../evil/package.json', '{}']]))).body.error, 'invalid_package')
  assert.equal((await uploadTgz(makeTgz([
    ['package/package.json', JSON.stringify({ name: 'sym-plugin', version: '1.0.0', dsh: { bundle: {} } })],
    ['package/link', '', '2'],
  ]))).body.error, 'invalid_package', 'symlinks are refused')
  assert.equal((await uploadTgz(makeTgz([
    ['package/package.json', JSON.stringify({ name: 'bad-ver', version: '1.0.0-01', dsh: { bundle: {} } })],
  ]))).body.error, 'invalid_package', 'non-strict semver 2.0.0 is refused')
  assert.equal((await uploadTgz(makeTgz([
    ['package/package.json', JSON.stringify({ name: 'bad-eng', version: '1.0.0', engines: { dsh: 'workspace:*' }, dsh: { bundle: {} } })],
  ]))).body.error, 'invalid_package', 'workspace: engines.dsh is refused')
  const paxEvilData = Buffer.concat([paxRecord('comment', '中文注释说明'), paxRecord('path', '../../evil/package.json')])
  assert.equal((await uploadTgz(makeTgz([
    ['PaxHeader/item', paxEvilData, 'x'],
    ['package/harmless.txt', 'ok'],
  ]))).body.error, 'invalid_package', 'byte-accurate PAX catches traversal after multibyte UTF-8 record')

  // Upload a scoped DSH plugin with non-ASCII PAX file, SVG icon missing xmlns, locale, and an external dependency.
  const paxZhData = paxRecord('path', 'package/docs/中文说明.md')
  const scopedTgz = makeTgz([
    ['package/package.json', JSON.stringify({
      name: '@acme/helper',
      version: '1.4.2',
      description: 'Internal helper',
      author: { name: 'Acme Dev' },
      icon: './assets/logo.svg',
      engines: { dsh: '>=0.2.0' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      dependencies: { '@deepseek-ai/cordis': '^1.0.0', lodash: '^4.17.21' },
    })],
    ['package/locale/zh.json', JSON.stringify({ meta: { title: '内部助手', description: '用于测试托管源' } })],
    ['package/locale/en.json', JSON.stringify({ meta: { title: 'Acme Helper', description: 'Hosted test helper' } })],
    ['package/assets/logo.svg', '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>'],
    ['PaxHeader/zh', paxZhData, 'x'],
    ['package/docs/zh.md', '# 中文文档\n'],
  ])
  const longNote = '审核备注：' + '安全审查通过。'.repeat(80)
  const uploaded = await uploadMultipart(scopedTgz, { featured: true, note: longNote })
  assert.equal(uploaded.status, 200)
  assert.equal(uploaded.body.package.name, '@acme/helper')
  assert.deepEqual(uploaded.body.package.externalDependencies, ['lodash'])
  assert.equal(uploaded.body.plugin.featured, true)
  assert.equal(uploaded.body.plugin.note, longNote)
  assert.deepEqual(uploaded.body.plugin.title, { en: 'Acme Helper', zh: '内部助手' })
  assert.ok(uploaded.body.plugin.icon.startsWith('data:image/svg+xml;base64,'))
  const decodedIconSvg = Buffer.from(uploaded.body.plugin.icon.slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8')
  assert.match(decodedIconSvg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, 'SVG icon gets xmlns injected')

  // Updating version without overriding title/description preserves multilingual metadata, and note="" clears the note.
  const scopedTgzV2 = makeTgz([
    ['package/package.json', JSON.stringify({
      name: '@acme/helper',
      version: '1.4.3',
      description: 'Internal helper v2',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    })],
    ['package/locale/zh.json', JSON.stringify({ meta: { title: '内部助手 v2', description: '第二版' } })],
    ['package/locale/en.json', JSON.stringify({ meta: { title: 'Acme Helper v2', description: 'Second release' } })],
  ])
  const updatedPkg = await uploadMultipart(scopedTgzV2, { expectedName: '@acme/helper', note: '', featured: true })
  assert.equal(updatedPkg.status, 200)
  assert.deepEqual(updatedPkg.body.plugin.title, { en: 'Acme Helper v2', zh: '内部助手 v2' }, 'multilingual title updated from package instead of overwritten')
  assert.equal(updatedPkg.body.plugin.note, null, 'explicit empty note clears previous note')

  // Without org mirror and without required hosted plugin, desired state leaves registry & fallbackRegistries unset (does not break public plugins).
  state = await session.fetchDesiredState()
  assert.equal(state.plugins.registry, undefined, 'no org mirror + optional hosted package does not hijack global registry')
  assert.equal(state.plugins.fallbackRegistries, undefined)

  const hostedIndexUrl = state.plugins.indexes[0]
  const hostedIndex = await (await fetch(hostedIndexUrl)).json()
  const parsedHosted = parseMarketIndex(hostedIndex, hostedIndexUrl)
  const hostedEntry = parsedHosted.plugins.find(p => p.name === '@acme/helper')
  assert.ok(hostedEntry, 'uploaded package appears in format-1 index')
  assert.equal(hostedEntry.versions[0].source.type, 'npm')
  assert.match(hostedEntry.versions[0].source.registry, new RegExp('^' + base.replace(/[.]/g, '\\.') + '/v1/market/[^/]+/registry/$'))

  // Updating plugin featured/note invalidates /v1/plugins cache immediately without requiring a desired-state bump,
  // and GET /admin/api/market exposes all uploaded hostedVersions.
  const patchFeatured = await admin('PATCH', '/admin/api/market/plugins/@acme%2Fhelper', { featured: false, note: 'Unfeatured' })
  assert.equal(patchFeatured.status, 200)
  assert.equal(patchFeatured.body.featured, false)
  const marketPayload = (await admin('GET', '/admin/api/market')).body
  assert.deepEqual(marketPayload.hostedVersions?.['@acme/helper'], ['1.4.3', '1.4.2'], 'GET /admin/api/market lists all uploaded hosted versions')

  // Built-in npm registry serves packuments (both %2F and unencoded @scope/name) and tarballs with ETag/304/HEAD.
  const regBase = hostedEntry.versions[0].source.registry
  for (const pkgPath of ['@acme%2Fhelper', '@acme/helper']) {
    const packRes = await fetch(regBase + pkgPath)
    assert.equal(packRes.status, 200, 'packument served for ' + pkgPath)
    const packument = await packRes.json()
    assert.equal(packument['dist-tags'].latest, '1.4.3')
    assert.equal(packument.versions['1.4.3'].dist.integrity, updatedPkg.body.package.integrity)
    assert.ok(packument.versions['1.4.3'].dsh?.bundle, 'packument preserves dsh.bundle')
    const tarballUrl = packument.versions['1.4.3'].dist.tarball
    const dl = await fetch(tarballUrl)
    assert.equal(dl.status, 200)
    assert.doesNotMatch(dl.headers.get('cache-control') ?? '', /\bimmutable\b/)
    const downloaded = Buffer.from(await dl.arrayBuffer())
    assert.equal(downloaded.equals(scopedTgzV2), true, 'downloaded tarball matches uploaded bytes')
    const etag = dl.headers.get('etag')
    assert.ok(etag)
    assert.equal((await fetch(tarballUrl, { headers: { 'if-none-match': etag } })).status, 304)
    assert.equal((await fetch(tarballUrl, { method: 'HEAD' })).status, 200)
  }

  // Requiring a hosted plugin without org mirror appends it to fallbackRegistries (preserving public fallbacks) without overwriting global registry.
  const reqProfile = (await admin('POST', '/admin/api/profiles', {
    name: 'HostedRequired',
    spec: { plugins: { required: [{ name: '@acme/helper', spec: '@acme/helper@1.4.3' }] } },
  })).body
  const reqBinding = (await admin('POST', '/admin/api/bindings', { profileId: reqProfile.id, targetType: 'tenant' })).body
  state = await session.fetchDesiredState()
  assert.equal(state.plugins.registry, regBase)
  assert.ok(state.plugins.fallbackRegistries.includes('https://registry.npmjs.org/'))
  assert.ok(state.plugins.fallbackRegistries.includes('https://registry.npmmirror.com/'))
  assert.equal(state.plugins.fallbackRegistries.includes(regBase), false)

  // Unknown package returns 404 before org mirror is set, then 302 redirect once org mirror is configured (never for invalid names like ..).
  assert.equal((await fetch(regBase + 'lodash', { redirect: 'manual' })).status, 404)
  const settingsRes = await admin('PATCH', '/admin/api/market/settings', {
    registry: 'https://npm.internal.example',
    fallbackRegistries: [],
  })
  assert.equal(settingsRes.status, 200)
  assert.equal(settingsRes.body.registry, 'https://npm.internal.example/')
  assert.deepEqual(settingsRes.body.fallbackRegistries, [])
  const redirectRes = await fetch(regBase + 'lodash', { redirect: 'manual' })
  assert.equal(redirectRes.status, 302)
  assert.equal(redirectRes.headers.get('location'), 'https://npm.internal.example/lodash')
  assert.equal((await fetch(regBase + '%2e%2e', { redirect: 'manual' })).status, 404, 'path traversal package name is rejected before redirect')

  // With org mirror + required hosted plugin, hosted registry takes primary so uploaded package wins over mirror, with org mirror as fallback.
  state = await session.fetchDesiredState()
  assert.equal(state.plugins.registry, regBase)
  assert.deepEqual(state.plugins.fallbackRegistries, ['https://npm.internal.example/'])

  // Blocking a hosted plugin immediately denies packument & tarball downloads with 403 (never 302 to upstream mirror).
  await admin('POST', '/admin/api/market/blocked', { name: '@acme/helper', note: 'Deprecated' })
  assert.equal((await fetch(regBase + '@acme/helper', { redirect: 'manual' })).status, 403)
  assert.equal((await fetch(regBase + '@acme/helper/-/helper-1.4.3.tgz')).status, 403)

  // Switching a previously hosted plugin to an external npm source via approve() purges stale hosted blobs.
  await admin('POST', '/admin/api/market/plugins', { name: '@acme/helper', version: '2.0.0', source: { type: 'npm' } })
  const switchedRes = await fetch(regBase + '@acme/helper', { redirect: 'manual' })
  assert.equal(switchedRes.status, 302, 'switched plugin redirects upstream instead of serving stale hosted packument')
  // Withdrawing an approved plugin still required by a profile returns 409 plugin_in_use until ?cascade=1 is passed.
  const inUseRes = await admin('DELETE', '/admin/api/market/plugins/@acme%2Fhelper')
  assert.equal(inUseRes.status, 409, 'withdrawing a required plugin without cascade is refused')
  assert.equal(inUseRes.body.error, 'plugin_in_use')
  assert.deepEqual(inUseRes.body.profiles.map(p => p.id), [reqProfile.id])
  const cascadeRes = await admin('DELETE', '/admin/api/market/plugins/@acme%2Fhelper?cascade=1')
  assert.equal(cascadeRes.status, 200, 'withdrawing with cascade=1 succeeds')
  assert.equal(cascadeRes.body.removedFromProfiles.length, 1)
  assert.equal(cascadeRes.body.removedFromProfiles[0].id, reqProfile.id)
  state = await session.fetchDesiredState()
  assert.equal((state.plugins?.required ?? []).some(p => p.name === '@acme/helper'), false, 'cascaded withdrawal removes plugin from desired state')
  await admin('DELETE', '/admin/api/bindings/' + reqBinding.id)
  // Cascade withdrawal when no profile references the plugin still returns removedFromProfiles: [].
  await admin('POST', '/admin/api/market/plugins', { name: '@acme/unreferenced', version: '1.0.0', source: { type: 'npm' } })
  const emptyCascade = await admin('DELETE', '/admin/api/market/plugins/@acme%2Funreferenced?cascade=1')
  assert.equal(emptyCascade.status, 200)
  assert.deepEqual(emptyCascade.body.removedFromProfiles, [])
  console.log('✓ uploaded .tgz packages serve via built-in read-only npm registry, respect org mirrors, blocks, and cascade withdrawal')

  // Switching optional skill/MCP to everyone and back clears stale subscriptions (including pre-upgrade legacy rows).
  await admin('PUT', '/admin/api/skills/toggle-skill', { title: 'Toggle skill', distribution: 'optional', files: { 'SKILL.md': '# Toggle\n' } })
  await session.setSkill('toggle-skill', true)
  assert.equal((await admin('GET', '/admin/api/skills/toggle-skill')).body.subscribers, 1)
  await admin('PUT', '/admin/api/skills/toggle-skill', { title: 'Toggle skill', distribution: 'everyone', files: { 'SKILL.md': '# Toggle\n' } })
  assert.equal((await admin('GET', '/admin/api/skills/toggle-skill')).body.subscribers, 0, 'leaving optional clears stale skill subscriptions')
  // Simulate pre-upgrade stale subscription left under non-optional distribution.
  await app.store.db.run('INSERT INTO skill_subscriptions (tenant_id, user_id, skill_id, created_at) VALUES ($1, $2, $3, $4)', [app.store.tenantId, alice.id, 'toggle-skill', Date.now()])
  await admin('PUT', '/admin/api/skills/toggle-skill', { title: 'Toggle skill', distribution: 'optional', files: { 'SKILL.md': '# Toggle\n' } })
  assert.equal((await session.listSkills()).find(s => s.id === 'toggle-skill').installed, false, 'returning to optional clears legacy dirty skill subscriptions')
  await admin('DELETE', '/admin/api/skills/toggle-skill')

  await admin('PUT', '/admin/api/mcps/toggle-mcp', { title: 'Toggle MCP', distribution: 'optional', config: { transport: 'streamable-http', url: 'https://mcp.acme.example/toggle' } })
  await session.setMcp('toggle-mcp', true)
  assert.equal((await admin('GET', '/admin/api/mcps/toggle-mcp')).body.subscribers, 1)
  await admin('PUT', '/admin/api/mcps/toggle-mcp', { title: 'Toggle MCP', distribution: 'everyone', config: { transport: 'streamable-http', url: 'https://mcp.acme.example/toggle' } })
  assert.equal((await admin('GET', '/admin/api/mcps/toggle-mcp')).body.subscribers, 0, 'leaving optional clears stale MCP subscriptions')
  await app.store.db.run('INSERT INTO mcp_subscriptions (tenant_id, user_id, mcp_id, created_at) VALUES ($1, $2, $3, $4)', [app.store.tenantId, alice.id, 'toggle-mcp', Date.now()])
  await admin('PUT', '/admin/api/mcps/toggle-mcp', { title: 'Toggle MCP', distribution: 'optional', config: { transport: 'streamable-http', url: 'https://mcp.acme.example/toggle' } })
  assert.equal((await session.listMcps()).find(m => m.id === 'toggle-mcp').installed, false, 'returning to optional clears legacy dirty MCP subscriptions')
  await admin('DELETE', '/admin/api/mcps/toggle-mcp')
  console.log('✓ switching skill/MCP distribution clears both live and legacy stale subscriptions')

  // ---- people leaving, and the audit trail ----
  await admin('PATCH', '/admin/api/users/' + alice.id, { status: 'disabled' })
  assert.equal((await fetch(indexUrl)).status, 404, 'a disabled person\'s index address stops working')
  assert.equal((await fetch(regBase + '@acme/helper')).status, 404, 'a disabled person\'s registry address stops working')
  const actions = new Set((await admin('GET', '/admin/api/audit?limit=200')).body.map(event => event.action))
  for (const action of ['market.source.added', 'market.plugin.approved', 'market.plugin.blocked', 'market.plugin.unblocked', 'market.package.uploaded', 'market.settings.updated', 'skill.created', 'skill.updated', 'skill.installed', 'skill.deleted']) {
    assert.ok(actions.has(action), action + ' is audited')
  }
  assert.equal((await admin('GET', '/admin/api/audit/verify')).body.ok, true)
  console.log('✓ a disabled person\'s index stops working; market and skill changes are audited')

  // M11-2: External index SVG data URL icons are sanitized fail-closed via validateSafeLogoSvg.
  const evilSvgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script><circle cx="12" cy="12" r="8"/></svg>', 'utf8').toString('base64')
  const foreignObjSvgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><foreignObject width="10" height="10"><div>x</div></foreignObject></svg>', 'utf8').toString('base64')
  const safeSvgB64 = Buffer.from('<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>', 'utf8').toString('base64')
  const svgDoc = readSourceDocument({
    format: 1,
    plugins: [
      {
        name: 'evil-svg-plugin',
        title: 'Evil SVG',
        description: 'Has script',
        icon: `data:image/svg+xml;base64,${evilSvgB64}`,
        versions: [{ version: '1.0.0', publishTimestamp: 1700000000, source: { type: 'npm' } }],
      },
      {
        name: 'foreign-svg-plugin',
        title: 'Foreign SVG',
        description: 'Has foreignObject',
        icon: `data:image/svg+xml;base64,${foreignObjSvgB64}`,
        versions: [{ version: '1.0.0', publishTimestamp: 1700000000, source: { type: 'npm' } }],
      },
      {
        name: 'safe-svg-plugin',
        title: 'Safe SVG',
        description: 'Clean icon',
        icon: `data:image/svg+xml;base64,${safeSvgB64}`,
        versions: [{ version: '1.0.0', publishTimestamp: 1700000000, source: { type: 'npm' } }],
      },
    ],
  }, 'https://index.example/index.json')
  assert.equal(svgDoc.plugins.get('evil-svg-plugin')?.icon, undefined, 'SVG data URL with <script>/onload must be stripped fail-closed')
  assert.equal(svgDoc.plugins.get('foreign-svg-plugin')?.icon, undefined, 'SVG data URL with <foreignObject> must be stripped fail-closed')
  const keptIcon = svgDoc.plugins.get('safe-svg-plugin')?.icon
  assert.ok(keptIcon?.startsWith('data:image/svg+xml;base64,'), 'clean SVG data URL must be preserved')
  const keptDecoded = Buffer.from(keptIcon.slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8')
  assert.match(keptDecoded, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)

  // M11-9: mcpForProxy suppresses stale writeback when storeCacheVersion advances mid-query, and write methods invalidate catalog caches.
  let tickVersion = 1
  const racedMarket = createMarket(app.store.db, app.store.tenantId, config, fetch, createSealer('m'.repeat(40)), {
    storeCacheVersion: () => {
      const v = tickVersion
      tickVersion += 1
      return v
    },
  })
  await racedMarket.saveMcp('race-mcp', {
    title: 'Race MCP',
    distribution: 'everyone',
    config: { transport: 'streamable-http', url: 'https://mcp.race.example/v1' },
  }, 'admin')
  const firstRead = await racedMarket.mcpForProxy('race-mcp')
  assert.equal(firstRead?.title, 'Race MCP')
  await app.store.db.run("UPDATE market_mcps SET title = 'Race MCP Updated' WHERE tenant_id = $1 AND id = $2", [app.store.tenantId, 'race-mcp'])
  const secondRead = await racedMarket.mcpForProxy('race-mcp')
  assert.equal(secondRead?.title, 'Race MCP Updated', 'stale mcpForProxy read must not be cached when storeCacheVersion advances')
  await racedMarket.deleteMcp('race-mcp')

  // M11-1: RuntimePackStore per-sha256 lock serializes concurrent upload & remove without dropping a live .zip file.
  const { Readable } = await import('node:stream')
  const { createRuntimePackStore } = await import('../apps/server/src/runtime-packs.ts')
  const { deflateRawSync } = await import('node:zlib')
  const buildMiniRuntimeZip = (manifestObj) => {
    const nameBuf = Buffer.from('runtime.json', 'utf8')
    const dataBuf = Buffer.from(JSON.stringify(manifestObj), 'utf8')
    const compBuf = deflateRawSync(dataBuf)
    let crc = 0xffffffff
    for (const byte of dataBuf) {
      crc ^= byte
      for (let b = 0; b < 8; b += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
    }
    crc = (crc ^ 0xffffffff) >>> 0
    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(8, 8)
    lfh.writeUInt32LE(crc, 14)
    lfh.writeUInt32LE(compBuf.length, 18)
    lfh.writeUInt32LE(dataBuf.length, 22)
    lfh.writeUInt16LE(nameBuf.length, 26)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(8, 10)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(compBuf.length, 20)
    cd.writeUInt32LE(dataBuf.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt32LE(0, 42)
    const cdOff = lfh.length + nameBuf.length + compBuf.length
    const cdSize = cd.length + nameBuf.length
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(1, 8)
    eocd.writeUInt16LE(1, 10)
    eocd.writeUInt32LE(cdSize, 12)
    eocd.writeUInt32LE(cdOff, 16)
    return Buffer.concat([lfh, nameBuf, compBuf, cd, nameBuf, eocd])
  }
  const rtDir = join(work, 'runtime-packs-m11')
  const rtStore = createRuntimePackStore(app.store.db, app.store.tenantId, { ...config, runtimePacksDir: rtDir })
  const zipPayload = buildMiniRuntimeZip({
    schema: 'dsmatrix/agent-runtime-manifest',
    version: 1,
    platform: 'mac-arm64',
    runtimeVersion: '2026.12.27-r1',
    pythonVersion: '3.12.8',
    entries: [{ path: 'python/bin/python3', sha256: 'a'.repeat(64), size: 12 }],
  })
  const makeReq = (buf) => {
    const r = Readable.from([buf])
    r.headers = { 'content-length': String(buf.length) }
    return r
  }
  const [up1, up2] = await Promise.all([
    rtStore.uploadFromStream(makeReq(zipPayload), 'rt.zip', 'admin'),
    rtStore.uploadFromStream(makeReq(zipPayload), 'rt.zip', 'admin'),
  ])
  assert.equal(up1.sha256, up2.sha256)
  const listedRt = await rtStore.list()
  assert.equal(listedRt.find(p => p.sha256 === up1.sha256)?.filePresent, true, 'concurrent identical uploads must keep .zip on disk')
  await Promise.allSettled([
    rtStore.remove(up1.sha256, true),
    rtStore.uploadFromStream(makeReq(zipPayload), 'rt.zip', 'admin'),
  ])
  const afterInterleave = await rtStore.list()
  const finalEntry = afterInterleave.find(p => p.sha256 === up1.sha256)
  if (finalEntry !== undefined) {
    assert.equal(finalEntry.filePresent, true, 'if DB row survived remove+upload race, disk .zip file must remain present')
    await rtStore.remove(up1.sha256, true)
  }

  // P0-4: Official runtime packager (unsigned + Ed25519 signed + in-root dir symlink),
  // runtime pack HTTP Range/304/416/HEAD/concurrency throttling, and readPrimaryRuntimeInfo compatibility.
  const { generateKeyPairSync, randomBytes } = await import('node:crypto')
  const { mkdirSync, readFileSync, symlinkSync, writeFileSync } = await import('node:fs')
  const { packageAgentRuntime } = await import('./package-agent-runtime.mjs')
  const { readPrimaryRuntimeInfo } = await import('../src/pro/agent-runtime/index.ts')

  const rtInputDir = join(work, 'primary-runtime-src')
  mkdirSync(join(rtInputDir, 'dependencies', 'python', 'bin'), { recursive: true })
  // Write 2 MiB of incompressible random bytes so throttled download stays active long enough to deterministically trigger 503.
  writeFileSync(join(rtInputDir, 'dependencies', 'python', 'bin', 'python3'), randomBytes(2 * 1024 * 1024))
  writeFileSync(join(rtInputDir, 'dependencies', 'python', 'marker.txt'), 'dsmatrix-runtime-fixture\n')
  writeFileSync(join(rtInputDir, 'runtime.json'), JSON.stringify({ version: 'legacy-ignored', pythonVersion: '3.12.14' }))
  try {
    symlinkSync('python', join(rtInputDir, 'dependencies', 'py-alias'), 'dir')
  } catch (err) {
    if (process.platform !== 'win32' || err?.code !== 'EPERM') throw err
  }

  const unsignedZipPath = join(work, 'agent-runtime-linux-x64.zip')
  const unsignedPack = await packageAgentRuntime({
    runtimeDir: rtInputDir,
    platform: 'linux-x64',
    runtimeVersion: '2.3.0-r1',
    pythonVersion: '3.12.14',
    out: unsignedZipPath,
  })
  assert.equal(unsignedPack.signed, false)
  assert.equal(unsignedPack.platform, 'linux-x64')
  assert.match(unsignedPack.sha256, /^[0-9a-f]{64}$/)
  assert.ok(unsignedPack.sizeBytes > 2 * 1024 * 1024, 'packaged zip includes incompressible 2 MiB python binary')

  // Verify signed packaging + self-verification with an ephemeral Ed25519 key pair.
  const { createPublicKey } = await import('node:crypto')
  const { publicKeyRecord, signDocument } = await import('@dsmatrix/protocol')
  const { privateKey } = generateKeyPairSync('ed25519')
  const derivedRecord = publicKeyRecord(createPublicKey(privateKey))
  const keyFile = join(work, 'runtime-signing.pem')
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  writeFileSync(keyFile, privateKeyPem)
  const signedZipPath = join(work, 'agent-runtime-mac-arm64-signed.zip')
  await assert.rejects(
    () => packageAgentRuntime({
      runtimeDir: rtInputDir,
      platform: 'mac-arm64',
      runtimeVersion: '2.3.0-r2',
      pythonVersion: '3.12.14',
      out: signedZipPath,
      signingKeyFile: keyFile,
      keyId: 'corp-2027-01',
    }),
    /Invalid --key-id/,
    'mismatched --key-id must be rejected before generating an unverifiable signed runtime pack',
  )
  const signedPack = await packageAgentRuntime({
    runtimeDir: rtInputDir,
    platform: 'mac-arm64',
    runtimeVersion: '2.3.0-r2',
    pythonVersion: '3.12.14',
    out: signedZipPath,
    signingKeyFile: keyFile,
    keyId: derivedRecord.keyId,
  })
  assert.equal(signedPack.signed, true)
  assert.equal(signedPack.platform, 'mac-arm64')

  // Verify readRuntimeManifestFromZip and readPrimaryRuntimeInfo on both unsigned and signed manifests.
  const { readRuntimeManifestFromZip } = await import('../apps/server/src/runtime-packs.ts')
  const unsignedChecked = await readRuntimeManifestFromZip(unsignedZipPath)
  assert.equal(unsignedChecked.signed, false)
  assert.equal(unsignedChecked.runtimeVersion, '2.3.0-r1')
  const signedChecked = await readRuntimeManifestFromZip(signedZipPath, [derivedRecord])
  assert.equal(signedChecked.signed, true)
  assert.equal(signedChecked.runtimeVersion, '2.3.0-r2')

  const unsignedManifestDir = join(work, 'extracted-unsigned')
  mkdirSync(unsignedManifestDir, { recursive: true })
  writeFileSync(join(unsignedManifestDir, 'runtime.json'), JSON.stringify({
    schema: 'dsmatrix/agent-runtime-manifest',
    version: 1,
    platform: 'linux-x64',
    runtimeVersion: '2.3.0-r1',
    pythonVersion: '3.12.14',
    entries: [],
  }))
  const unsignedInfo = readPrimaryRuntimeInfo(unsignedManifestDir)
  assert.equal(unsignedInfo?.desktopVersion, '2.3.0-r1')
  assert.equal(unsignedInfo?.python, '3.12.14')
  assert.equal(unsignedInfo?.platform, 'linux')
  assert.equal(unsignedInfo?.arch, 'x64')

  const signedManifestDir = join(work, 'extracted-signed')
  mkdirSync(signedManifestDir, { recursive: true })
  const signedDocOnDisk = signDocument({
    schema: 'dsmatrix/agent-runtime-manifest',
    version: 1,
    platform: 'mac-arm64',
    runtimeVersion: '2.3.0-r2',
    pythonVersion: '3.12.14',
    entries: [],
  }, privateKeyPem)
  writeFileSync(join(signedManifestDir, 'runtime.json'), JSON.stringify(signedDocOnDisk))
  const signedInfo = readPrimaryRuntimeInfo(signedManifestDir)
  assert.equal(signedInfo?.desktopVersion, '2.3.0-r2')
  assert.equal(signedInfo?.python, '3.12.14')
  assert.equal(signedInfo?.platform, 'darwin')
  assert.equal(signedInfo?.arch, 'arm64')

  // Verify unregistered self-signed runtime pack is rejected (400), while org-signed runtime pack is accepted (signed=true).
  const unregisteredSignedRes = await fetch(base + '/admin/api/runtime-packs?filename=agent-runtime-mac-arm64-untrusted.zip', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/octet-stream' },
    body: readFileSync(signedZipPath),
  })
  assert.equal(unregisteredSignedRes.status, 400, 'runtime pack signed by unregistered key must be rejected')
  assert.equal((await unregisteredSignedRes.json()).error, 'invalid_runtime_pack_signature')

  const orgSigning = await app.store.signingKey()
  const orgKeyFile = join(work, 'org-runtime-signing.pem')
  writeFileSync(orgKeyFile, orgSigning.privateKey.export({ type: 'pkcs8', format: 'pem' }))
  const orgSignedZipPath = join(work, 'agent-runtime-mac-arm64-org-signed.zip')
  const orgSignedPack = await packageAgentRuntime({
    runtimeDir: rtInputDir,
    platform: 'mac-arm64',
    runtimeVersion: '2.3.0-r3',
    pythonVersion: '3.12.14',
    out: orgSignedZipPath,
    signingKeyFile: orgKeyFile,
    keyId: orgSigning.record.keyId,
  })
  const orgSignedUploadRes = await fetch(base + '/admin/api/runtime-packs?filename=agent-runtime-mac-arm64-org-signed.zip', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/octet-stream' },
    body: readFileSync(orgSignedZipPath),
  })
  assert.equal(orgSignedUploadRes.status, 200, 'runtime pack signed by tenant signing key must be accepted')
  const orgSignedUploaded = await orgSignedUploadRes.json()
  assert.equal(orgSignedUploaded.sha256, orgSignedPack.sha256)
  assert.equal(orgSignedUploaded.signed, true)

  // Upload unsignedPack to live server and verify Range / 304 / 416 / HEAD / concurrency throttling.
  const zipBuf = readFileSync(unsignedZipPath)
  const uploadRtRes = await fetch(base + '/admin/api/runtime-packs?filename=agent-runtime-linux-x64.zip', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/octet-stream' },
    body: zipBuf,
  })
  assert.equal(uploadRtRes.status, 200, 'uploading packaged runtime zip succeeds')
  const uploadedRt = await uploadRtRes.json()
  assert.equal(uploadedRt.sha256, unsignedPack.sha256)
  const rtDownloadUrl = base + '/v1/runtime-packs/' + uploadedRt.sha256 + '/agent-runtime-linux-x64.zip'

  const rtHead = await fetch(rtDownloadUrl, { method: 'HEAD' })
  assert.equal(rtHead.status, 200)
  assert.equal(rtHead.headers.get('accept-ranges'), 'bytes')
  assert.equal(rtHead.headers.get('content-length'), String(zipBuf.length))
  const rtEtag = rtHead.headers.get('etag')
  assert.ok(rtEtag)
  assert.equal((await fetch(rtDownloadUrl, { headers: { 'if-none-match': rtEtag } })).status, 304)

  const rtRange = await fetch(rtDownloadUrl, { headers: { range: 'bytes=0-1023' } })
  assert.equal(rtRange.status, 206)
  assert.equal(rtRange.headers.get('content-range'), `bytes 0-1023/${zipBuf.length}`)
  assert.equal(Buffer.from(await rtRange.arrayBuffer()).equals(zipBuf.subarray(0, 1024)), true)

  const rtBadRange = await fetch(rtDownloadUrl, { headers: { range: `bytes=${zipBuf.length + 10}-${zipBuf.length + 20}` } })
  assert.equal(rtBadRange.status, 416)
  assert.equal(rtBadRange.headers.get('cache-control'), 'no-store')

  // Deterministic concurrency limit test: hold 1st throttled stream open without draining, assert 2nd immediately gets 503.
  assert.equal((await admin('PATCH', '/admin/api/client-updates/portal', {
    maxConcurrent: 1, rateLimitMbPerSec: 1, totalRateLimitMbPerSec: 0,
  })).status, 200)
  const rtAbort = new AbortController()
  const firstDl = await fetch(rtDownloadUrl, { signal: rtAbort.signal })
  assert.equal(firstDl.status, 200)
  const firstReader = firstDl.body.getReader()
  await firstReader.read()
  const secondDl = await fetch(rtDownloadUrl)
  assert.equal(secondDl.status, 503, 'concurrent runtime pack download exceeding maxConcurrent must deterministically return 503')
  assert.equal(secondDl.headers.get('retry-after'), '15')
  assert.equal((await secondDl.json()).error, 'download_concurrency_limit')
  rtAbort.abort()
  await firstReader.cancel().catch(() => {})
  let thirdStatus = 503
  for (let i = 0; i < 20; i += 1) {
    const probe = await fetch(rtDownloadUrl, { headers: { range: 'bytes=0-15' } })
    thirdStatus = probe.status
    await probe.arrayBuffer()
    if (thirdStatus === 206) break
    await new Promise(r => setTimeout(r, 50))
  }
  assert.equal(thirdStatus, 206, 'slot releases promptly after first runtime download aborts')
  assert.equal((await admin('PATCH', '/admin/api/client-updates/portal', {
    maxConcurrent: 32, rateLimitMbPerSec: 0, totalRateLimitMbPerSec: 0,
  })).status, 200)

  console.log('✓ M11-1, M11-2, M11-9 & P0-4: runtime packager (unsigned/signed), Range/304/416/503 streaming, and readPrimaryRuntimeInfo verified')
} finally {
  await app.close()
  indexServer.close()
  rmSync(work, { recursive: true, force: true })
}
