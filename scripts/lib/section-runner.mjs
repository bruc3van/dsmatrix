export function parseSectionArgs(suiteName, availableSections, argv = process.argv.slice(2), dependencies = {}) {
  const requested = []
  let listSections = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--list-sections') {
      listSections = true
    } else if (arg === '--section') {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`${suiteName}: --section requires at least one section name`)
      }
      i += 1
      const parsed = next.split(',').map((s) => s.trim()).filter(Boolean)
      if (parsed.length === 0) {
        throw new Error(`${suiteName}: --section requires at least one section name`)
      }
      requested.push(...parsed)
    } else if (arg.startsWith('--section=')) {
      const parsed = arg.slice('--section='.length).split(',').map((s) => s.trim()).filter(Boolean)
      if (parsed.length === 0) {
        throw new Error(`${suiteName}: --section requires at least one section name`)
      }
      requested.push(...parsed)
    } else {
      throw new Error(`${suiteName}: unknown argument ${JSON.stringify(arg)}`)
    }
  }
  const allowed = new Set(availableSections)
  for (const [depKey, deps] of Object.entries(dependencies)) {
    if (!allowed.has(depKey)) {
      throw new Error(`${suiteName}: unknown dependency section ${JSON.stringify(depKey)}`)
    }
    for (const dep of deps ?? []) {
      if (!allowed.has(dep)) {
        throw new Error(`${suiteName}: unknown dependency section ${JSON.stringify(dep)}`)
      }
    }
  }
  for (const name of requested) {
    if (!allowed.has(name)) {
      throw new Error(
        `${suiteName}: unknown section ${JSON.stringify(name)} (expected one of: ${availableSections.join(', ')})`,
      )
    }
  }
  if (requested.length === 0) {
    return { listSections, sections: new Set(availableSections) }
  }
  const expanded = new Set()
  const visiting = new Set()
  const addWithDeps = (name) => {
    if (visiting.has(name)) {
      throw new Error(`${suiteName}: cyclic section dependency involving ${JSON.stringify(name)}`)
    }
    if (expanded.has(name)) return
    visiting.add(name)
    for (const dep of dependencies[name] ?? []) addWithDeps(dep)
    visiting.delete(name)
    expanded.add(name)
  }
  for (const name of requested) addWithDeps(name)
  return { listSections, sections: expanded }
}

export function shouldRunSection(name, sections) {
  return sections.has(name)
}
