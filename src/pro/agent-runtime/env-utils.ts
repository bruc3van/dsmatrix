import { join } from 'node:path'

const SENSITIVE_SUBPROCESS_ENV_RE = /(?:KEY|SECRET|TOKEN|PASSWORD)/i

export function sanitizeSubprocessEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (SENSITIVE_SUBPROCESS_ENV_RE.test(key)) continue
    sanitized[key] = value
  }
  return sanitized
}

export function resolvePythonExecutable(runtimeDir: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32'
    ? join(runtimeDir, 'dependencies', 'python', 'python.exe')
    : join(runtimeDir, 'dependencies', 'python', 'bin', 'python3')
}
