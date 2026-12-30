import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'

const O_NOFOLLOW = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0

export function readTailUtf8Safe(filePath: string, maxBytes: number): string {
  let lst
  try {
    lst = lstatSync(filePath)
  } catch (_statErr) {
    // Missing or inaccessible log file yields empty tail.
    return ''
  }
  if (lst.isSymbolicLink() || !lst.isFile()) return ''

  let fd: number | undefined
  try {
    fd = openSync(filePath, constants.O_RDONLY | O_NOFOLLOW)
    const st = fstatSync(fd)
    if (!st.isFile() || st.size <= 0) return ''
    const length = Math.min(st.size, maxBytes)
    const offset = st.size - length
    const buf = Buffer.allocUnsafe(length)
    const bytesRead = readSync(fd, buf, 0, length, offset)
    const slice = buf.subarray(0, bytesRead)
    if (offset > 0) {
      const newline = slice.indexOf(0x0a)
      // Drop partial leading lines when reading a tail slice so secrets split across the cut cannot bypass redaction.
      if (newline < 0 || newline + 1 >= slice.length) return ''
      return slice.subarray(newline + 1).toString('utf8')
    }
    return slice.toString('utf8')
  } catch (_readErr) {
    // Unreadable or symlink-swapped log file yields empty tail.
    return ''
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch (_closeErr) {
        // Ignore close error on read-only file descriptor.
      }
    }
  }
}
