const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024

export async function readVerifiedScreenshotDataUrl(res: Response): Promise<string | null> {
  if (res.status === 404) {
    await res.body?.cancel().catch(() => undefined)
    return null
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined)
    throw new Error(`Screenshot fetch failed (${String(res.status)})`)
  }
  const rawCt = (res.headers.get('content-type') ?? 'image/png').split(';')[0]?.trim().toLowerCase() ?? ''
  if (rawCt !== 'image/png' && rawCt !== 'image/jpeg' && rawCt !== 'image/webp') {
    await res.body?.cancel().catch(() => undefined)
    throw new Error('unsupported_screenshot_content_type')
  }
  const chunks: Buffer[] = []
  let total = 0
  if (res.body !== null) {
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value !== undefined) {
        total += value.byteLength
        if (total > MAX_SCREENSHOT_BYTES) {
          await reader.cancel().catch(() => undefined)
          throw new Error('screenshot_too_large')
        }
        chunks.push(Buffer.from(value))
      }
    }
  }
  const buf = Buffer.concat(chunks)
  const isPng = buf.byteLength >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
  const isJpeg = buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
  const isWebp = buf.byteLength >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP'
  if (!isPng && !isJpeg && !isWebp) {
    throw new Error('invalid_screenshot_magic')
  }
  const verifiedMime = isPng ? 'image/png' : isJpeg ? 'image/jpeg' : 'image/webp'
  return `data:${verifiedMime};base64,${buf.toString('base64')}`
}
