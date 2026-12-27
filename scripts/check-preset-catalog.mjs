/**
 * The vendored preset skill catalog, end to end: the checked-in snapshot is
 * hash-verified and license-verified against its manifest, every scene-pack
 * template links valid preset skill IDs, seeding is atomic and never overwrites
 * customisations, and updating a Skill Library entry propagates to bound profiles.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateProfileSpec } from '@dsmatrix/protocol'
import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'
import {
  PRESET_SKILLS, PRESET_SKILLS_BY_ID, PRESET_SKILLS_CATALOG_VERSION,
} from '../apps/server/src/preset-skills-catalog.ts'
import { SCENE_CATEGORIES, SCENE_PACKS, buildPackSpec } from '../apps/console/src/scene-packs.ts'

const ALLOWED_LICENSES = new Set(['MIT', 'Apache-2.0'])
const ALLOWED_SOURCES = new Set(['lark-official', 'dingtalk-official', 'wecom-official', 'skills-sh'])
const VALID_CATEGORIES = new Set(SCENE_CATEGORIES.map(c => c.id))
const FORBIDDEN_LICENSE_RE = /\b(proprietary|all rights reserved|agpl|gpl-?v?[23])\b|"license"\s*:\s*"commercial"/i
const ASCII_PATH_RE = /^[\w./ -]{1,200}$/
const BANNED_ARTIFACTS = new Set(['openclaw.plugin.json', 'package-lock.json', '_meta.json'])

function resolvePythonBin() {
  for (const [bin, prefixArgs] of [['python', []], ['py', ['-3']], ['python3', []]]) {
    try {
      const ver = execFileSync(bin, [...prefixArgs, '--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
      if (ver.startsWith('Python 3')) return { bin, prefixArgs }
    } catch { /* try next */ }
  }
  return null
}

const PYTHON = resolvePythonBin()

const root = fileURLToPath(new URL('../apps/server/preset-skills/', import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'))
assert.equal(manifest.schema, 'dsmatrix/preset-skill-snapshot')
assert.equal(manifest.version, 1)
assert.equal(manifest.catalogVersion, PRESET_SKILLS_CATALOG_VERSION)
assert.equal(PRESET_SKILLS.length, 70, 'expected 70 curated open-source preset skills')

const utf8 = new TextDecoder('utf-8', { fatal: true })
function walk(dir, base = dir, out = {}) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = join(dir, entry.name)
    assert.equal(entry.isSymbolicLink(), false, 'preset skill snapshots must not contain links: ' + file)
    if (entry.isDirectory()) {
      walk(file, base, out)
      continue
    }
    assert.ok(entry.isFile(), 'preset skill snapshots contain regular files only: ' + file)
    const name = relative(base, file).split(sep).join('/')
    assert.ok(ASCII_PATH_RE.test(name), 'preset skill path must be ASCII: ' + name)
    assert.notEqual(name, '.dsh-market-pro.json')
    const body = readFileSync(file)
    const text = utf8.decode(body)
    assert.equal(text.includes('\0'), false, 'preset skill file must not contain null bytes: ' + file)
    out[name] = { hash: createHash('sha256').update(body).digest('hex'), text }
  }
  return out
}

const diskDirs = readdirSync(root, { withFileTypes: true })
  .filter(entry => entry.isDirectory())
  .map(entry => entry.name)
  .sort()
assert.deepEqual(diskDirs, Object.keys(manifest.skills).sort(), 'disk directories match manifest keys')

for (const item of PRESET_SKILLS) {
  const entry = manifest.skills[item.id]
  assert.ok(entry, 'manifest lists ' + item.id)
  assert.ok(item.titleEn.trim().length > 0, item.id + ' has non-empty titleEn')
  assert.ok(item.descriptionEn.trim().length > 0, item.id + ' has non-empty descriptionEn')
  assert.ok(VALID_CATEGORIES.has(item.category), item.id + ' uses a valid SCENE_CATEGORIES id: ' + item.category)
  assert.ok(ALLOWED_SOURCES.has(item.source), item.id + ' uses an open-source upstream source: ' + item.source)
  assert.ok(ALLOWED_LICENSES.has(item.license), item.id + ' uses an allowed open-source license: ' + item.license)
  const skillDir = join(root, item.id)
  const actual = walk(skillDir)
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(entry.files).sort(), item.id + ' file set matches the manifest')
  for (const [path, fileEntry] of Object.entries(actual)) {
    const segs = path.split('/')
    const baseName = segs[segs.length - 1]
    assert.equal(segs.includes('.clawhub'), false, item.id + ' must not contain .clawhub/: ' + path)
    assert.equal(segs.includes('evals'), false, item.id + ' must not contain evals/: ' + path)
    assert.equal(path.startsWith('agents/'), false, item.id + ' must not contain agents/: ' + path)
    assert.equal(BANNED_ARTIFACTS.has(baseName), false, item.id + ' must not contain banned file: ' + path)
    assert.equal(/^test_.*\.py$/i.test(baseName), false, item.id + ' must not contain test_*.py: ' + path)
    assert.equal(fileEntry.hash, entry.files[path], item.id + '/' + path + ' hash matches the manifest')
    if (/^license(\.(txt|md))?$/i.test(path)) {
      assert.equal(FORBIDDEN_LICENSE_RE.test(fileEntry.text), false, item.id + ' license must not contain forbidden clauses')
      assert.equal(/recorded-cams|cams-data/i.test(fileEntry.text), false, item.id + ' license must not contain anomalous tail text')
      if (item.license === 'MIT') assert.match(fileEntry.text, /MIT License|Permission is hereby granted/i, item.id + ' license text matches MIT')
      if (item.license === 'Apache-2.0') assert.match(fileEntry.text, /Apache License/i, item.id + ' license text matches Apache-2.0')
    }
    if (/\.(js|mjs|cjs)$/i.test(path)) {
      execFileSync(process.execPath, ['--check', join(skillDir, path)], { stdio: 'pipe' })
    } else if (/\.py$/i.test(path) && PYTHON !== null) {
      execFileSync(PYTHON.bin, [...PYTHON.prefixArgs, '-c', 'import ast, sys; ast.parse(open(sys.argv[1], encoding="utf-8").read())', join(skillDir, path)], { stdio: 'pipe' })
    }
  }
  assert.ok(Object.hasOwn(actual, 'SKILL.md'), item.id + ' has SKILL.md')
  assert.ok(Object.keys(actual).some(p => /^LICENSE(\.(txt|md))?$/i.test(p)), item.id + ' carries a license file')
  if (item.source === 'dingtalk-official') {
    assert.ok(Object.hasOwn(actual, 'NOTICE.txt'), item.id + ' preserves DingTalk upstream NOTICE.txt')
  }
  const checked = validateProfileSpec({
    skills: [{ name: item.id, files: Object.fromEntries(Object.entries(actual).map(([path, fileEntry]) => [path, fileEntry.text])) }],
  })
  assert.ok(checked.ok, item.id + ' satisfies desired-state skill rules: ' + (checked.ok ? '' : checked.path + ' ' + checked.reason))
}
if (PYTHON !== null) {
  const fontSearchOut = execFileSync(
    PYTHON.bin,
    [...PYTHON.prefixArgs, '-B', join(root, 'ui-ux-pro-max', 'scripts', 'search.py'), 'serif font for editorial dashboard'],
    { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  assert.equal(fontSearchOut.includes('File not found'), false, 'ui-ux-pro-max auto-routed font search must not fail on missing google-fonts.csv')
}
console.log('✓ vendored preset skills match manifest SHA-256 hashes, carry MIT/Apache-2.0 licenses, pass syntax checks, and satisfy protocol limits')

const referencedSkillIds = new Set()
for (const pack of SCENE_PACKS) {
  assert.ok(pack.skillIds.length > 0, pack.id + ' references at least one skill')
  for (const id of pack.skillIds) {
    assert.ok(PRESET_SKILLS_BY_ID.has(id), `scene pack ${pack.id} references unknown preset skill ${id}`)
    referencedSkillIds.add(id)
  }
}
for (const item of PRESET_SKILLS) {
  assert.ok(referencedSkillIds.has(item.id), `preset skill ${item.id} is referenced by at least one scene-pack template`)
}
console.log('✓ scene-pack templates and preset catalog cross-check completely (zero dangling or orphan skills)')

const work = mkdtempSync(join(tmpdir(), 'dsh-preset-catalog-'))
const config = loadConfig({
  DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
  DSMATRIX_SERVER_SECRET: 'p'.repeat(40),
  PORT: '0',
  HOST: '127.0.0.1',
  DSMATRIX_TENANT_ID: 'acme',
  DSMATRIX_TENANT_NAME: 'Acme',
  DSMATRIX_DEV_LOGIN: '1',
  DSMATRIX_BOOTSTRAP_TOKEN: 'bootstrap-secret',
})
const app = await createApp({ config, db: await openDb(process.env.DSMATRIX_CHECK_DATABASE_URL ?? 'sqlite:' + join(work, 'server.sqlite')) })
const base = await app.listen()
config.publicUrl = base
let cookie = ''
async function admin(method, path, body, authCookie = cookie) {
  const response = await fetch(base + path, {
    method,
    headers: { cookie: authCookie, ...body !== undefined && { 'content-type': 'application/json' } },
    ...body !== undefined && { body: JSON.stringify(body) },
  })
  const text = await response.text()
  let data = null
  try { data = text === '' ? null : JSON.parse(text) } catch { data = null }
  return { status: response.status, body: data }
}

try {
  assert.equal((await admin('GET', '/admin/api/preset-skills', undefined, '')).status, 401)
  assert.equal((await admin('GET', '/admin/api/preset-skills/lark-im?preview=1', undefined, '')).status, 401)
  assert.equal((await admin('POST', '/admin/api/preset-skills/seed', { ids: ['lark-im'] }, '')).status, 401)

  const login = await fetch(base + '/admin/api/session', { method: 'POST', body: JSON.stringify({ token: 'bootstrap-secret' }) })
  cookie = login.headers.get('set-cookie').split(';')[0]

  const gzipCatalogRes = await fetch(base + '/admin/api/preset-skills', { headers: { cookie, 'accept-encoding': 'gzip' } })
  assert.equal(gzipCatalogRes.status, 200)
  assert.equal(gzipCatalogRes.headers.get('content-encoding'), 'gzip', 'preset catalog endpoint compresses large responses when accepted')
  const catalog = await gzipCatalogRes.json()
  assert.equal(catalog.catalogVersion, PRESET_SKILLS_CATALOG_VERSION)
  assert.equal(catalog.skills.length, PRESET_SKILLS.length)
  assert.ok(catalog.skills.every(item => item.status === 'missing'))
  assert.equal(Object.hasOwn(catalog.skills[0], 'files'), false, 'preset catalog listing never exposes file contents')

  const previewFull = await admin('GET', '/admin/api/preset-skills/lark-im')
  assert.equal(previewFull.status, 200)
  assert.ok(typeof previewFull.body.files['SKILL.md'] === 'string')
  assert.ok(Object.keys(previewFull.body.files).some(p => /^LICENSE(\.(txt|md))?$/i.test(p)))

  const slimRes = await fetch(base + '/admin/api/preset-skills/lark-im?preview=1', {
    headers: { cookie, 'accept-encoding': 'gzip' },
  })
  assert.equal(slimRes.status, 200)
  const previewSlim = await slimRes.json()
  assert.deepEqual(previewSlim.fileNames, Object.keys(PRESET_SKILLS_BY_ID.get('lark-im').files).sort())
  assert.deepEqual(Object.keys(previewSlim.files), ['SKILL.md'])
  assert.ok(typeof previewSlim.files['SKILL.md'] === 'string' && previewSlim.files['SKILL.md'].length > 0)
  assert.equal((await admin('GET', '/admin/api/preset-skills/does-not-exist')).status, 404)
  console.log('✓ preset skill listing hides file bodies and preview endpoint returns slim & full views')

  const nullBodyRes = await fetch(base + '/admin/api/preset-skills/seed', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: 'null',
  })
  assert.equal(nullBodyRes.status, 400)
  assert.equal((await admin('POST', '/admin/api/preset-skills/seed', [])).status, 400)
  assert.equal((await admin('POST', '/admin/api/preset-skills/seed', { ids: [] })).status, 400)
  assert.equal((await admin('POST', '/admin/api/preset-skills/seed', { ids: Array.from({ length: 101 }, () => 'lark-im') })).status, 400)
  assert.equal((await admin('POST', '/admin/api/preset-skills/seed', { ids: ['unknown-skill'] })).status, 400)
  assert.equal((await admin('POST', '/admin/api/preset-skills/seed', { ids: ['lark-im'], distribution: 'bad' })).status, 400)

  const allStaffPack = SCENE_PACKS.find(p => p.id === 'all-staff')
  const feishuPack = SCENE_PACKS.find(p => p.id === 'im-feishu')
  const seedIds = [...new Set([...allStaffPack.skillIds, ...feishuPack.skillIds])]

  const race = await Promise.all([
    admin('POST', '/admin/api/preset-skills/seed', { ids: seedIds }),
    admin('POST', '/admin/api/preset-skills/seed', { ids: seedIds }),
  ])
  assert.deepEqual(race.map(r => r.status), [200, 200])
  assert.deepEqual(race.flatMap(r => r.body.created).sort(), [...seedIds].sort(), 'concurrent preset seeds create each skill once')

  const again = (await admin('POST', '/admin/api/preset-skills/seed', { ids: seedIds })).body
  assert.deepEqual(again.created, [])
  assert.deepEqual(again.skipped.sort(), [...seedIds].sort())
  const seededSkill = (await admin('GET', '/admin/api/skills/lark-im')).body
  assert.equal(seededSkill.distribution, 'profile')
  assert.equal(seededSkill.version, 1)
  console.log('✓ preset skill seeding is atomic, idempotent, and defaults to per-profile distribution')

  // Customizing a skill in Skill Library preserves it against re-seeding and propagates to profiles referencing it.
  const alice = (await admin('POST', '/admin/api/users', { name: 'Alice', email: 'alice@acme.example' })).body
  const person = (await app.store.users()).find(u => u.id === alice.id)

  const profileSpec = buildPackSpec(allStaffPack)
  const createdProfile = (await admin('POST', '/admin/api/profiles', {
    name: allStaffPack.name,
    description: allStaffPack.description,
    spec: profileSpec,
  })).body
  assert.equal((await admin('PUT', '/admin/api/bindings', {
    profileId: createdProfile.id,
    targets: [{ type: 'tenant', id: '' }],
    baseIds: [],
  })).status, 200)

  const initialState = await app.composer.compose(person)
  assert.deepEqual(
    initialState.skills.map(s => s.name).sort(),
    [...allStaffPack.skillIds].sort(),
    'bound scene-pack delivers all linked Skill Library skills',
  )

  const customMd = '---\nname: humanizer-zh\ndescription: 公司定制去AI味规范\n---\n\n# 公司定制润色规则\n'
  assert.equal((await admin('PUT', '/admin/api/skills/humanizer-zh', {
    title: '中文文本去 AI 味润色（定制版）',
    description: '公司定制去AI味规范',
    distribution: 'profile',
    files: { 'SKILL.md': customMd },
  })).status, 200)

  const updatedState = await app.composer.compose(person)
  assert.equal(
    updatedState.skills.find(s => s.name === 'humanizer-zh')?.files['SKILL.md'],
    customMd,
    'updating a skill in Skill Library immediately updates the scene pack desired state',
  )

  const reseed = (await admin('POST', '/admin/api/preset-skills/seed', { ids: ['humanizer-zh'] })).body
  assert.deepEqual(reseed.created, [])
  assert.deepEqual(reseed.skipped, ['humanizer-zh'])
  assert.equal(reseed.skills.find(s => s.id === 'humanizer-zh').status, 'customized')
  assert.equal((await admin('GET', '/admin/api/skills/humanizer-zh')).body.files['SKILL.md'], customMd)

  // Duplicate IDs deduplicate, explicit distribution overrides apply, and title-only edits mark status customized.
  const everyoneSeed = await admin('POST', '/admin/api/preset-skills/seed', {
    ids: ['dingtalk-shared', 'dingtalk-shared'],
    distribution: 'everyone',
  })
  assert.equal(everyoneSeed.status, 200)
  assert.deepEqual(everyoneSeed.body.created, ['dingtalk-shared'])
  assert.equal((await admin('GET', '/admin/api/skills/dingtalk-shared')).body.distribution, 'everyone')

  const optionalSeed = await admin('POST', '/admin/api/preset-skills/seed', {
    ids: ['wecomcli-shared'],
    distribution: 'optional',
  })
  assert.equal(optionalSeed.status, 200)
  assert.deepEqual(optionalSeed.body.created, ['wecomcli-shared'])
  assert.equal((await admin('GET', '/admin/api/skills/wecomcli-shared')).body.distribution, 'optional')

  const larkShared = PRESET_SKILLS_BY_ID.get('lark-shared')
  assert.equal((await admin('PUT', '/admin/api/skills/lark-shared', {
    title: larkShared.title + '（团队修订）',
    description: larkShared.description,
    distribution: larkShared.defaultDistribution,
    files: larkShared.files,
  })).status, 200)
  const afterTitleEdit = (await admin('GET', '/admin/api/preset-skills')).body
  assert.equal(afterTitleEdit.skills.find(s => s.id === 'lark-shared').status, 'customized')

  // Auditors may browse preset skills and slim previews, but cannot seed skills.
  const audrey = (await admin('POST', '/admin/api/users', { name: 'Audrey', email: 'audrey@acme.example', role: 'auditor' })).body
  const auditorCookie = 'dsmatrix_console=' + await app.auth.consoleSession(await app.store.user(audrey.id))
  assert.equal((await admin('GET', '/admin/api/preset-skills', undefined, auditorCookie)).status, 200)
  assert.equal((await admin('GET', '/admin/api/preset-skills/lark-im?preview=1', undefined, auditorCookie)).status, 200)
  assert.equal((await admin('POST', '/admin/api/preset-skills/seed', { ids: ['ops-process-doc'] }, auditorCookie)).status, 403)
  console.log('✓ Skill Library updates propagate, customisations & distributions work, and auditor RBAC is enforced')

  const events = (await admin('GET', '/admin/api/audit?limit=200')).body.filter(e => e.action === 'preset-skills.seeded')
  assert.equal(events.length, 3)
  assert.deepEqual(events[2].detail.created.sort(), [...seedIds].sort())
  assert.equal((await admin('GET', '/admin/api/audit/verify')).body.ok, true)
  console.log('✓ preset skill seeding is audited with the tenant hash chain intact')
} finally {
  await app.close()
  rmSync(work, { recursive: true, force: true })
}
