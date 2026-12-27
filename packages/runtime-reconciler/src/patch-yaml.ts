import { DEFAULT_SCHEMA, load, Type } from 'js-yaml'

export const BUNDLED_PLUGIN_NAME = 'dsh-market-pro'
export const PLUGIN_MARKET_BUNDLE = '@deepseek-ai/dsh-experimental-plugin-market-bundle'

export const PATCH_SCHEMA = DEFAULT_SCHEMA.extend([
  new Type('!js', { kind: 'scalar', construct: (data: unknown) => String(data) }),
  new Type('!js', { kind: 'mapping', construct: (data: unknown) => data }),
  new Type('!js', { kind: 'sequence', construct: (data: unknown) => data }),
  new Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: (data: unknown) => String(data) }),
  new Type('tag:yaml.org,2002:js', { kind: 'mapping', construct: (data: unknown) => data }),
  new Type('tag:yaml.org,2002:js', { kind: 'sequence', construct: (data: unknown) => data }),
])

export function parsePatch(source: string): unknown {
  return load(source, { schema: PATCH_SCHEMA }) ?? []
}
