import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

export function registerFlockLibcSeamTest(upstreamDir) {
  test('native/system flock entry uses /proc/self/maps fast path on Linux and locks real descriptors', async () => {
    const flockJsPath = join(upstreamDir, 'native/system/packages/entry/lib/flock.js')
    assert.equal(existsSync(flockJsPath), true, `missing compiled flock entry: ${flockJsPath}`)
    const flockJs = readFileSync(flockJsPath, 'utf8')
    assert.ok(flockJs.includes('/proc/self/maps'), 'compiled flock.js must check /proc/self/maps before getReport()')
    assert.ok(flockJs.includes('detectLinuxLibc'), 'compiled flock.js must include detectLinuxLibc helper')

    const flockCode = flockJs.replace(/^\s*\/\/.*$/gmu, '')
    const muslCallIdx = flockCode.indexOf('MUSL_MAP_RE.test(')
    const glibcCallIdx = flockCode.indexOf('GLIBC_MAP_RE.test(')
    const reportCallIdx = flockCode.indexOf('process.report.getReport(')
    assert.ok(
      muslCallIdx >= 0 && glibcCallIdx > muslCallIdx && reportCallIdx > glibcCallIdx,
      'compiled flock.js must check MUSL_MAP_RE before GLIBC_MAP_RE and fall back to process.report.getReport() last',
    )

    const muslMatch = /^const MUSL_MAP_RE = (\/[^\r\n]+\/[a-z]*);?$/mu.exec(flockJs)
    const glibcMatch = /^const GLIBC_MAP_RE = (\/[^\r\n]+\/[a-z]*);?$/mu.exec(flockJs)
    assert.ok(muslMatch && glibcMatch, 'compiled flock.js must retain MUSL_MAP_RE and GLIBC_MAP_RE')
    const compileRegexLiteral = (literal) => {
      const lastSlash = literal.lastIndexOf('/')
      return new RegExp(literal.slice(1, lastSlash), literal.slice(lastSlash + 1))
    }
    const muslRe = compileRegexLiteral(muslMatch[1])
    const glibcRe = compileRegexLiteral(glibcMatch[1])
    const classifyMaps = (maps) => {
      if (muslRe.test(maps)) return 'musl'
      if (glibcRe.test(maps)) return 'glibc'
      return undefined
    }

    assert.equal(classifyMaps('7f00-7f01 r-xp 00000000 00:01 1 /usr/lib/x86_64-linux-gnu/libc.so.6\n'), 'glibc')
    assert.equal(classifyMaps('7f00-7f01 r-xp 00000000 00:01 1 /lib/x86_64-linux-gnu/libc-2.31.so\n'), 'glibc')
    assert.equal(classifyMaps('7f00-7f01 r-xp 00000000 00:01 1 /lib/x86_64-linux-gnu/libc-2.33.9000.so\n'), 'glibc')
    assert.equal(classifyMaps('7f00-7f01 r-xp 00000000 00:01 1 /usr/lib/aarch64-linux-gnu/libc.so.6 (deleted)\n'), 'glibc')
    assert.equal(classifyMaps('7f00-7f01 --xp 00000000 00:01 1 /lib/ld-linux-aarch64.so.1\n'), 'glibc')
    assert.equal(classifyMaps('7f00-7f01 r-xp 00000000 00:01 1 /lib/ld-musl-x86_64.so.1\n'), 'musl')
    assert.equal(classifyMaps('7f00-7f01 r-xp 00000000 00:01 1 /lib/ld-musl-aarch64.so.1 (deleted)\n'), 'musl')
    assert.equal(
      classifyMaps(
        '7f00-7f01 r-xp 00000000 00:01 1 /lib/ld-musl-x86_64.so.1\n'
        + '7f02-7f03 r-xp 00000000 00:01 2 /lib/libc.so.6\n',
      ),
      'musl',
      'musl executable loader must take precedence over gcompat libc.so.6 shims',
    )
    assert.equal(
      classifyMaps(
        '7f00-7f01 r--p 00000000 00:01 1 /usr/lib/ld-musl-x86_64.so.1\n'
        + '7f02-7f03 r-xp 00000000 00:01 2 /usr/lib/x86_64-linux-gnu/libc.so.6\n',
      ),
      'glibc',
      'non-executable read-only mapping of ld-musl must not misclassify a glibc process as musl',
    )
    assert.equal(classifyMaps('7f00-7f01 r--p 00000000 00:01 1 /lib/ld-musl-x86_64.so.1\n'), undefined)
    assert.equal(classifyMaps('7f00-7f01 r--p 00000000 00:01 1 /usr/lib/x86_64-linux-gnu/libc.so.6\n'), undefined)
    assert.equal(classifyMaps('7f00-7f01 r-xp 00000000 00:01 1 /tmp/libc.so.6.bak\n'), undefined)
    assert.equal(classifyMaps('7f00-7f01 r-xp 00000000 00:01 1 /tmp/ld-musl-notes.txt\n'), undefined)

    if (process.platform === 'linux' || process.platform === 'darwin') {
      const work = mkdtempSync(join(tmpdir(), 'dsmatrix-flock-seam-'))
      const lockFile = join(work, 'session.lock')
      const fd1 = openSync(lockFile, 'a+', 0o600)
      const fd2 = openSync(lockFile, 'a+', 0o600)
      let fd1Closed = false
      let fd2Closed = false
      try {
        const { tryLockExclusive } = await import(pathToFileURL(flockJsPath).href)
        await tryLockExclusive(fd1)
        await assert.rejects(
          () => tryLockExclusive(fd2),
          (err) => err instanceof Error && (err.code === 'EAGAIN' || err.code === 'EWOULDBLOCK'),
        )
        closeSync(fd1)
        fd1Closed = true
        await tryLockExclusive(fd2)
        closeSync(fd2)
        fd2Closed = true

        if (process.platform === 'linux') {
          const probe = spawnSync(
            process.execPath,
            [
              '--input-type=module',
              '--eval',
              `
                import { closeSync, openSync } from 'node:fs'
                process.report.getReport = () => { throw new Error('unexpected process.report.getReport() call on Linux') }
                const { tryLockExclusive } = await import(${JSON.stringify(pathToFileURL(flockJsPath).href)})
                const fd = openSync(${JSON.stringify(lockFile)}, 'a+', 0o600)
                try { await tryLockExclusive(fd) } finally { closeSync(fd) }
              `,
            ],
            { encoding: 'utf8', timeout: 10_000 },
          )
          assert.equal(
            probe.status,
            0,
            `Linux flock fast-path probe failed:\n${probe.error?.message || probe.stderr || `exit=${String(probe.status)}`}`,
          )
        }
      } finally {
        if (!fd1Closed) closeSync(fd1)
        if (!fd2Closed) closeSync(fd2)
        rmSync(work, { recursive: true, force: true })
      }
    }
    console.log('✓ native/system flock fast Linux libc detection seam verified')
  })
}
