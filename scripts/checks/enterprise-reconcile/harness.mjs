import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export let work = ''
export function initHarness() {
  if (work === '') {
    work = mkdtempSync(join(tmpdir(), 'dsh-enterprise-reconcile-'))
  }
}
export const TEMPLATE = '# Your patch layer\n[]\n'
export let homes = 0
export function home({ patch = TEMPLATE, credentials, bundles = ['@deepseek-ai/dsh-base'], dependencies = {} } = {}) {
  const dir = join(work, 'h' + String(++homes))
  mkdirSync(join(dir, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(join(dir, 'profiles', 'desktop', 'cordis.patch.yml'), patch)
  writeFileSync(join(dir, 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'dsh-profile-web', dependencies, dsh: { profile: { bundles } } }, null, 2))
  if (credentials !== undefined) writeFileSync(join(dir, '.credentials.yaml'), credentials, { mode: 0o600 })
  return dir
}
export const read = (dir, ...path) => readFileSync(join(dir, ...path), 'utf8')
export const base = { schema: 'dsmatrix/desired-state', version: 1, revision: 1, issuedAt: new Date().toISOString(), organization: { id: 'acme', name: 'Acme' } }
export const state = {
  ...base,
  models: { providers: { gw: { api: 'openai-completions', baseURL: 'https://gw.acme.example/v1', credential: 'DSMATRIX_ORG_KEY', models: [{ id: 'm' }] } } },
  credentials: { DSMATRIX_ORG_KEY: 'sk-1' },
  plugins: { indexes: ['https://idx.acme.example/index.json'] },
  skills: [{ name: 'acme', files: { 'SKILL.md': 'v1', 'ref/notes.md': 'notes' } }],
  tools: { deny: ['bash'] },
}

