import {
  CREDENTIAL_NAME,
  KB_PERMISSIONS,
  KB_SHA256,
  KB_SLUG,
  KB_SPACE_ID,
  KB_SPACE_TYPES,
  KB_SYNC_POLICIES,
  type DesiredKnowledgeConfig,
  type DesiredKnowledgeCreationPolicy,
  type KbPermission,
  type KbSpaceType,
  type KbSyncPolicy,
  type ManagedKnowledgeSpace,
} from './desired-state.ts'
import { array, boolean, fail, httpUrl, integer, onlyKeys, optionalString, record, string } from './validation.ts'

export function parseKnowledgeCreationPolicy(value: unknown, path: string): DesiredKnowledgeCreationPolicy {
  const raw = record(value, path)
  onlyKeys(raw, path, ['enabled', 'allowedSpaceTypes', 'crossDeptAllowed', 'maxSpacesPerCreator', 'createdCount'])
  const enabled = boolean(raw['enabled'], path + '.enabled')
  const rawTypes = array(raw['allowedSpaceTypes'], path + '.allowedSpaceTypes', 10)
  const allowedSpaceTypes: KbSpaceType[] = []
  for (let i = 0; i < rawTypes.length; i += 1) {
    const item = string(rawTypes[i], `${path}.allowedSpaceTypes[${String(i)}]`)
    if (!(KB_SPACE_TYPES as readonly string[]).includes(item)) {
      fail(`${path}.allowedSpaceTypes[${String(i)}]`, 'must be one of ' + KB_SPACE_TYPES.join(', '))
    }
    if (!allowedSpaceTypes.includes(item as KbSpaceType)) {
      allowedSpaceTypes.push(item as KbSpaceType)
    }
  }
  const crossDeptAllowed = boolean(raw['crossDeptAllowed'], path + '.crossDeptAllowed')
  const maxSpacesPerCreator = integer(raw['maxSpacesPerCreator'], path + '.maxSpacesPerCreator', 0, 200)
  const createdCount = integer(raw['createdCount'], path + '.createdCount', 0, Number.MAX_SAFE_INTEGER)
  return { enabled, allowedSpaceTypes, crossDeptAllowed, maxSpacesPerCreator, createdCount }
}

export function parseKnowledge(value: unknown, path: string): DesiredKnowledgeConfig {
  const raw = record(value, path)
  onlyKeys(raw, path, ['serverUrl', 'credential', 'spaces', 'maxFileBytes', 'autoSyncMaxFileBytes', 'maxLocalBytes', 'creationPolicy'])
  const serverUrl = httpUrl(raw['serverUrl'], path + '.serverUrl')
  const credential = string(raw['credential'], path + '.credential', { pattern: CREDENTIAL_NAME })
  const ids = new Set<string>()
  const slugs = new Set<string>()
  const spaces = array(raw['spaces'], path + '.spaces', 200).map((item, index) => {
    const at = path + '.spaces[' + String(index) + ']'
    const space = record(item, at)
    onlyKeys(space, at, ['id', 'slug', 'name', 'description', 'permission', 'syncPolicy', 'subscribed', 'spaceType', 'isManager', 'allowContributions', 'manifestRevision', 'manifestHash', 'maintainPrefixes', 'autoSyncMaxFileBytes'])
    const id = string(space['id'], at + '.id', { pattern: KB_SPACE_ID })
    if (ids.has(id)) fail(at + '.id', 'is a duplicate')
    ids.add(id)
    const slug = string(space['slug'], at + '.slug', { pattern: KB_SLUG })
    if (slugs.has(slug)) fail(at + '.slug', 'is a duplicate')
    slugs.add(slug)
    const name = string(space['name'], at + '.name', { max: 120 })
    const description = optionalString(space['description'], at + '.description', { max: 500 })
    const permission = string(space['permission'], at + '.permission')
    if (!(KB_PERMISSIONS as readonly string[]).includes(permission)) {
      fail(at + '.permission', 'must be one of ' + KB_PERMISSIONS.join(', '))
    }
    const syncPolicy = string(space['syncPolicy'], at + '.syncPolicy')
    if (!(KB_SYNC_POLICIES as readonly string[]).includes(syncPolicy)) {
      fail(at + '.syncPolicy', 'must be one of ' + KB_SYNC_POLICIES.join(', '))
    }
    const subscribed = boolean(space['subscribed'], at + '.subscribed')
    const out: ManagedKnowledgeSpace = {
      id,
      slug,
      name,
      ...(description !== undefined ? { description } : {}),
      permission: permission as KbPermission,
      syncPolicy: syncPolicy as KbSyncPolicy,
      subscribed,
    }
    if (space['spaceType'] !== undefined) {
      const spaceType = string(space['spaceType'], at + '.spaceType')
      if (!(KB_SPACE_TYPES as readonly string[]).includes(spaceType)) {
        fail(at + '.spaceType', 'must be one of ' + KB_SPACE_TYPES.join(', '))
      }
      out.spaceType = spaceType as KbSpaceType
    }
    if (space['isManager'] !== undefined) {
      out.isManager = boolean(space['isManager'], at + '.isManager')
    }
    if (space['allowContributions'] !== undefined) {
      out.allowContributions = boolean(space['allowContributions'], at + '.allowContributions')
    }
    if (space['manifestRevision'] !== undefined) {
      out.manifestRevision = integer(space['manifestRevision'], at + '.manifestRevision', 1, Number.MAX_SAFE_INTEGER)
    }
    if (space['manifestHash'] !== undefined) {
      out.manifestHash = string(space['manifestHash'], at + '.manifestHash', { max: 64, pattern: KB_SHA256 })
    }
    if (space['maintainPrefixes'] !== undefined) {
      out.maintainPrefixes = array(space['maintainPrefixes'], at + '.maintainPrefixes', 200).map((prefix, prefixIndex) => string(prefix, at + '.maintainPrefixes[' + prefixIndex + ']', { max: 4096 }))
    }
    if (space['autoSyncMaxFileBytes'] !== undefined) {
      out.autoSyncMaxFileBytes = integer(space['autoSyncMaxFileBytes'], at + '.autoSyncMaxFileBytes', 1, 524_288_000)
    }
    return out
  })
  const out: DesiredKnowledgeConfig = { serverUrl, credential, spaces }
  if (raw['maxFileBytes'] !== undefined) {
    out.maxFileBytes = integer(raw['maxFileBytes'], path + '.maxFileBytes', 1, 524_288_000)
  }
  if (raw['autoSyncMaxFileBytes'] !== undefined) {
    out.autoSyncMaxFileBytes = integer(raw['autoSyncMaxFileBytes'], path + '.autoSyncMaxFileBytes', 1, 524_288_000)
  }
  if (raw['maxLocalBytes'] !== undefined) {
    out.maxLocalBytes = integer(raw['maxLocalBytes'], path + '.maxLocalBytes', 1, 107_374_182_400)
  }
  if (raw['creationPolicy'] !== undefined) {
    out.creationPolicy = parseKnowledgeCreationPolicy(raw['creationPolicy'], path + '.creationPolicy')
  }
  return out
}
