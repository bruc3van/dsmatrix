export function createMinimalHostContext() {
  const listeners = new Map()
  const cleanups = []
  const waterfalls = new Map()
  return {
    get() { return undefined },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {
        const cur = listeners.get(event) ?? []
        const idx = cur.indexOf(fn)
        if (idx >= 0) cur.splice(idx, 1)
      }
    },
    effect(fn) {
      const res = fn()
      if (typeof res === 'function') cleanups.push(res)
      return () => {}
    },
    onWaterfall(event, fn) {
      const list = waterfalls.get(event) ?? []
      list.push(fn)
      waterfalls.set(event, list)
    },
    clearWaterfalls() {
      waterfalls.clear()
    },
    waterfall(event, value, next = () => value) {
      const list = waterfalls.get(event) ?? []
      const run = (idx, current) => {
        if (idx >= list.length) return next()
        return list[idx](current, () => run(idx + 1, current))
      }
      return run(0, value)
    },
    emit(event, ...args) {
      const list = listeners.get(event) ?? []
      for (const fn of [...list]) fn(...args)
    },
    async dispose() {
      for (const cleanup of cleanups.reverse()) await cleanup()
    },
  }
}
