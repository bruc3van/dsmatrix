/**
 * Shared browser + Node contract and self-contained Typert descriptors for
 * `@dsmatrix/workbench-plugin` (`dsmatrixWorkbench` remote service).
 * Matches upstream `TypertRegistry` / `ClientRemoteService` descriptor shape
 * (aligned with `packages/knowledge-plugin/src/shared/types.ts`).
 * Zero `node:*` imports.
 */

export const WORKBENCH_PACKAGE_NAME = '@dsmatrix/workbench-plugin'
export const WORKBENCH_SERVICE_KEY = 'dsmatrixWorkbench'
export const WORKBENCH_NAMESPACE = 'workbench'

interface SimpleSchema<T = unknown> {
  parse(value: unknown): T
  optional(): SimpleSchema<T | undefined>
  nonoptional(): SimpleSchema<Exclude<T, undefined>>
}

function makeSchema<T>(check: (value: unknown) => T): SimpleSchema<T> {
  return {
    parse: check,
    optional: () => makeSchema((value) => (value === undefined ? undefined : check(value))),
    nonoptional: () => makeSchema((value) => {
      if (value === undefined) throw new TypeError('required value is undefined')
      return check(value) as Exclude<T, undefined>
    }),
  }
}

const unknownSchema = makeSchema<unknown>((v) => v)
const strSchema = makeSchema<string>((v) => {
  if (typeof v !== 'string') throw new TypeError('expected string')
  return v
})
const boolSchema = makeSchema<boolean>((v) => {
  if (typeof v !== 'boolean') throw new TypeError('expected boolean')
  return v
})

function strictCodec<T>(typeSymbol: string, schema: SimpleSchema<T>, jsonSchema: Record<string, unknown>) {
  return {
    mode: 'strict' as const,
    typeSymbol,
    create: () => schema,
    jsonSchema,
  }
}

interface ParamDef {
  name: string
  wire?: string
  source: 'json'
  acceptsUndefined?: boolean
  codec: ReturnType<typeof strictCodec>
  strictCodec: ReturnType<typeof strictCodec>
}

interface MethodDef {
  parameters: ParamDef[]
  hasSignal?: boolean
  resultSymbol: string
}

function pStr(name: string, optional = false): ParamDef {
  const codec = strictCodec(`wb:${name}:string`, optional ? strSchema.optional() : strSchema, { type: 'string' })
  return { name, source: 'json', ...(optional ? { acceptsUndefined: true } : {}), codec, strictCodec: codec }
}

function pBool(name: string, optional = false): ParamDef {
  const codec = strictCodec(`wb:${name}:boolean`, optional ? boolSchema.optional() : boolSchema, { type: 'boolean' })
  return { name, source: 'json', ...(optional ? { acceptsUndefined: true } : {}), codec, strictCodec: codec }
}

function pUnknown(name: string, optional = false): ParamDef {
  const codec = strictCodec(`wb:${name}:unknown`, optional ? unknownSchema.optional() : unknownSchema, {})
  return { name, source: 'json', ...(optional ? { acceptsUndefined: true } : {}), codec, strictCodec: codec }
}

const METHOD_DEFS: Readonly<Record<string, MethodDef>> = {
  getStatus: { parameters: [], hasSignal: true, resultSymbol: 'wb:Status' },
  getSkills: { parameters: [], hasSignal: true, resultSymbol: 'wb:Skills' },
  setSkillSubscription: { parameters: [pStr('skillId'), pBool('installed')], hasSignal: true, resultSymbol: 'wb:SkillMutation' },
  listSkillSubmissions: { parameters: [], hasSignal: true, resultSymbol: 'wb:SkillSubmissions' },
  submitSkill: { parameters: [pUnknown('payload')], hasSignal: true, resultSymbol: 'wb:SkillSubmissions' },
  withdrawSkillSubmission: { parameters: [pStr('id')], hasSignal: true, resultSymbol: 'wb:SkillSubmissions' },
  getMcps: { parameters: [], hasSignal: true, resultSymbol: 'wb:Mcps' },
  setMcpSubscription: { parameters: [pStr('mcpId'), pBool('installed')], hasSignal: true, resultSymbol: 'wb:McpMutation' },
  getPlugins: { parameters: [], hasSignal: true, resultSymbol: 'wb:Plugins' },
  installPlugin: { parameters: [pStr('name')], hasSignal: true, resultSymbol: 'wb:PluginInstall' },
  removePlugin: { parameters: [pStr('name')], hasSignal: true, resultSymbol: 'wb:PluginRemove' },
  installAllPlugins: { parameters: [], hasSignal: true, resultSymbol: 'wb:PluginBatchInstall' },
  getQuotas: { parameters: [], hasSignal: true, resultSymbol: 'wb:Quotas' },
  getAccount: { parameters: [], hasSignal: true, resultSymbol: 'wb:Account' },
  revokeDevice: { parameters: [pStr('deviceId')], hasSignal: true, resultSymbol: 'wb:Account' },
  changePassword: { parameters: [pUnknown('payload')], hasSignal: true, resultSymbol: 'wb:Ok' },
  getPreferences: { parameters: [], hasSignal: true, resultSymbol: 'wb:Preferences' },
  updatePreferences: { parameters: [pUnknown('patch')], hasSignal: true, resultSymbol: 'wb:Preferences' },
  listSessions: { parameters: [pUnknown('options', true)], hasSignal: true, resultSymbol: 'wb:Sessions' },
  enterpriseAction: { parameters: [pStr('action')], hasSignal: true, resultSymbol: 'wb:ActionResult' },
  getSecurityState: { parameters: [], hasSignal: true, resultSymbol: 'wb:SecurityState' },
  listComputerNodes: { parameters: [], hasSignal: true, resultSymbol: 'wb:ComputerNodes' },
  listSchedules: { parameters: [pUnknown('options', true)], hasSignal: true, resultSymbol: 'wb:Schedules' },
  listRuns: { parameters: [pStr('status', true), pUnknown('options', true)], hasSignal: true, resultSymbol: 'wb:Runs' },
  getRunDetail: { parameters: [pStr('runId'), pUnknown('options', true)], hasSignal: true, resultSymbol: 'wb:RunDetail' },
  createRun: { parameters: [pUnknown('payload')], hasSignal: true, resultSymbol: 'wb:CreateRun' },
  cancelRun: { parameters: [pStr('runId'), pStr('reason', true)], hasSignal: true, resultSymbol: 'wb:CancelRun' },
  listApprovals: { parameters: [pStr('status', true), pUnknown('options', true)], hasSignal: true, resultSymbol: 'wb:Approvals' },
  decideApproval: { parameters: [pStr('id'), pUnknown('payload')], hasSignal: true, resultSymbol: 'wb:Approval' },
  requestVncTicket: { parameters: [pStr('id')], hasSignal: true, resultSymbol: 'wb:VncTicket' },
  requestArtifactDownloadTicket: { parameters: [pStr('id')], hasSignal: true, resultSymbol: 'wb:ArtifactTicket' },
  getApprovalScreenshot: { parameters: [pStr('id')], hasSignal: true, resultSymbol: 'wb:ApprovalScreenshot' },
  getWorkspace: { parameters: [], hasSignal: true, resultSymbol: 'wb:Workspace' },
  getPersonalIm: { parameters: [], hasSignal: true, resultSymbol: 'wb:PersonalIm' },
  createPersonalImBindCode: { parameters: [pStr('provider'), pStr('accountId', true)], hasSignal: true, resultSymbol: 'wb:PersonalImBindCode' },
  startPersonalWeixinQr: { parameters: [], hasSignal: true, resultSymbol: 'wb:PersonalWeixinQr' },
  pollPersonalWeixinQr: { parameters: [pStr('qrId')], hasSignal: true, resultSymbol: 'wb:PersonalWeixinQrPoll' },
  unbindPersonalImAccount: { parameters: [pStr('accountId')], hasSignal: true, resultSymbol: 'wb:Ok' },
}

export function createWorkbenchRemoteDescriptors() {
  return Object.entries(METHOD_DEFS).map(([method, def]) => {
    const parameters = def.parameters.map((param) => ({ ...param, wire: param.wire ?? param.name }))
    const resultCodec = strictCodec(def.resultSymbol, unknownSchema, {})
    return {
      id: `${WORKBENCH_PACKAGE_NAME}#${WORKBENCH_NAMESPACE}/${method}`,
      namespace: WORKBENCH_NAMESPACE,
      method,
      service: WORKBENCH_SERVICE_KEY,
      implementation: method,
      invocation: { kind: 'direct' as const },
      parameters,
      result: resultCodec,
      ...(def.hasSignal ? { cancellation: { parameter: 'signal' as const } } : {}),
    }
  })
}

export function createWorkbenchRemoteContribution() {
  return {
    package: WORKBENCH_PACKAGE_NAME,
    descriptors: createWorkbenchRemoteDescriptors(),
  }
}
