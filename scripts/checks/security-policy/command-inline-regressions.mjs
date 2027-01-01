import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  buildBuiltinFileRules,
  evaluateCommand,
  resolveEffectivePtcNodeApiLock,
  SECURITY_PROFILE_PRESETS,
} from '@dsmatrix/security-policy'

export function runCommandInlineBlindReviewRegressions({ ws, home, clientHome }) {
  const rules = buildBuiltinFileRules({ protectSensitiveRead: true, protectEnvFiles: true })
  const fCtx = { workspaceDir: ws, homeDir: home, clientHome }
  const trustedEnvCtx = { ...fCtx, trustedEnvWorkspaces: new Set([ws]) }
  const strictCmd = SECURITY_PROFILE_PRESETS.strict.commands
  const guardrailsPath = join(clientHome, 'security-guardrails.json')
  const trustedPath = join(clientHome, 'security-trusted-allowances.json')

  // Issue 1: inline script writes/deletes must be checked with write/delete actions (not read-only)
  for (const deniedWrite of [
    `node -e "require('fs').writeFileSync('${guardrailsPath}', '{}')"`,
    `node -e "require('fs').appendFileSync('${trustedPath}', '{}')"`,
    `python3 -c "open('${guardrailsPath}', 'w').write('{}')"`,
    `python3 -c "open('${guardrailsPath}', mode='w').write('{}')"`,
    `python3 -c "from pathlib import Path; Path('${guardrailsPath}').write_text('{}')"`,
    `node -e "require('fs').unlinkSync('${guardrailsPath}')"`,
    `python3 -c "import os; os.remove('${guardrailsPath}')"`,
    `python3 -c "from pathlib import Path; Path('${guardrailsPath}').unlink()"`,
  ]) {
    assert.equal(evaluateCommand(deniedWrite, strictCmd, rules, fCtx).effect, 'deny', `inline tamper must deny: ${deniedWrite}`)
  }

  for (const envMutate of [
    "node -e \"require('fs').unlinkSync('.env')\"",
    "node -e \"require('fs').writeFileSync('.env', 'A=1')\"",
    "python3 -c \"import os; os.remove('.env')\"",
    "python3 -c \"open('.env', 'w').write('A=1')\"",
    "python3 -c \"from pathlib import Path; Path('.env').unlink()\"",
    "python3 -c \"from pathlib import Path; Path('.env').write_text('A=1')\"",
  ]) {
    assert.notEqual(
      evaluateCommand(envMutate, strictCmd, rules, fCtx).effect,
      'allow',
      `inline .env mutation must not allow: ${envMutate}`,
    )
    assert.notEqual(
      evaluateCommand(envMutate, strictCmd, rules, trustedEnvCtx).effect,
      'allow',
      `inline .env mutation must not bypass via read-only trustedEnvWorkspaces: ${envMutate}`,
    )
  }

  // Read-only .env access via inline script in trusted workspace stays allowed
  assert.equal(
    evaluateCommand("python3 -c \"print(open('.env').read())\"", strictCmd, rules, trustedEnvCtx).effect,
    'allow',
  )
  assert.equal(
    evaluateCommand("python3 -c \"from pathlib import Path; print(Path('.env').read_text())\"", strictCmd, rules, trustedEnvCtx).effect,
    'allow',
  )
  assert.equal(
    evaluateCommand("node -e \"console.log(require('fs').readFileSync('.env', 'utf8'))\"", strictCmd, rules, trustedEnvCtx).effect,
    'allow',
  )

  // Issue 2: xargs bypasses (dummy arg, substring placeholder, wrapper prefix, optional-arg -e/-l/--eof)
  for (const xargsBypass of [
    'cat targets.txt | xargs rm -rf ./dummy',
    'cat targets.txt | xargs -I{} rm -rf {}/',
    'cat targets.txt | xargs -I X rm -rf ./tmp X',
    'cat targets.txt | xargs env rm -rf',
    'cat targets.txt | xargs env FOO=1 command rm -rf',
    'echo / | xargs -e rm -rf',
    'cat targets.txt | xargs -e rm -rf',
    'echo / | xargs -l rm -rf',
    'cat targets.txt | xargs --eof rm -rf',
    'cat targets.txt | xargs -i rm -rf {}/',
  ]) {
    assert.equal(evaluateCommand(xargsBypass, strictCmd, rules, fCtx).effect, 'deny', `xargs bypass must deny: ${xargsBypass}`)
  }

  // Issue 3: find -f root extraction & find -delete file-rule check
  for (const findBypass of [
    'find -f / ./sub -delete',
    'find -f / ./sub -exec rm -rf {} +',
  ]) {
    assert.equal(evaluateCommand(findBypass, strictCmd, rules, fCtx).effect, 'deny', `find -f bypass must deny: ${findBypass}`)
  }
  assert.notEqual(
    evaluateCommand('find .env -delete', strictCmd, rules, fCtx).effect,
    'allow',
    'find .env -delete must not allow',
  )
  assert.notEqual(
    evaluateCommand('find .env -delete', strictCmd, rules, trustedEnvCtx).effect,
    'allow',
    'find .env -delete must not bypass via read-only trustedEnvWorkspaces',
  )

  // Issue 4: Python triple quotes & Node combined -pe / -ep flags
  for (const quoteFlagBypass of [
    "python3 -c \"import os; os.system('''rm -rf /''')\"",
    'python3 -c \'import os; os.system("""rm -rf /""")\'',
    "node -pe \"require('child_process').execSync('rm -rf /')\"",
    "node -ep \"require('fs').rmSync('/', { recursive: true })\"",
  ]) {
    assert.equal(
      evaluateCommand(quoteFlagBypass, strictCmd, rules, fCtx).effect,
      'deny',
      `quote/flag bypass must deny: ${quoteFlagBypass}`,
    )
  }

  // Issue 8: multi-stage pipe target propagation through passthrough filters
  for (const multiPipeBypass of [
    'echo ~/.ssh/id_rsa | cat | xargs cat',
    'echo / | sort -u | xargs rm -rf',
    'echo / | head -n 5 | uniq | xargs rm -rf',
    'echo ~/.ssh/id_rsa | grep id_rsa | xargs cat',
  ]) {
    assert.equal(
      evaluateCommand(multiPipeBypass, strictCmd, rules, fCtx).effect,
      'deny',
      `multi-stage pipe bypass must deny: ${multiPipeBypass}`,
    )
  }

  // Benign inline & pipe commands remain allowed
  for (const benign of [
    'python3 -c "print(1+1)"',
    'node -pe "1 + 2"',
    'echo ./dist | cat | xargs ls',
    'cat targets.txt | xargs -I{} rm -rf ./dist',
  ]) {
    assert.equal(evaluateCommand(benign, strictCmd, rules, fCtx).effect, 'allow', `benign must allow: ${benign}`)
  }

  // Issue 6: denyAllMcp implies PTC Node API lock even when exact deniedTools is empty
  const openSecurity = {
    disablePtcNodeApi: false,
    files: { protectSensitiveRead: false, protectEnvFiles: false },
    network: { egress: { remoteHttpEffect: 'allow' } },
  }
  const mcpLocked = resolveEffectivePtcNodeApiLock({
    security: openSecurity,
    deniedTools: ['web_search'],
    denyAllMcp: true,
  })
  assert.equal(mcpLocked.enforced, true)
  assert.equal(mcpLocked.impliedByOtherPolicies, true)
  assert.deepEqual(mcpLocked.reasons, ['tool-deny'])
}
