// Built-in scene-pack templates following common department, role, and IM platform splits in mainland China.
// Pure data and helpers only (no DOM, no i18n import), so console logic checks can import it directly.
import type { ProtocolToolCapability } from '@dsmatrix/protocol/desired-state'
import { applyPermissionMode, getPermissionModeTemplate, type PermissionModeId } from './profiles/policy-model.ts'
import type { CatalogModelRecord, DepartmentRecord, ModelRoute, ProfileSpec, TargetRef } from './types.ts'

export type ScenePolicyId = PermissionModeId

export interface ScenePolicyDef {
  label: string
  desc: string
  denyCapabilities: readonly ProtocolToolCapability[]
  deny: readonly string[]
  message?: string
}

function policyFromCatalog(id: ScenePolicyId): ScenePolicyDef {
  const tpl = getPermissionModeTemplate(id)
  return {
    label: tpl.labelZh,
    desc: tpl.descriptionZh,
    denyCapabilities: tpl.denyCapabilities,
    deny: tpl.deny,
  }
}

export const SCENE_POLICIES: Record<ScenePolicyId, ScenePolicyDef> = {
  unrestricted: policyFromCatalog('unrestricted'),
  'readonly-qa': policyFromCatalog('readonly-qa'),
  'text-office': policyFromCatalog('text-office'),
  'doc-analysis-office': policyFromCatalog('doc-analysis-office'),
  engineering: policyFromCatalog('engineering'),
}

export interface SceneCategory {
  id: string
  label: string
  desc: string
}

export const SCENE_CATEGORIES: SceneCategory[] = [
  { id: 'base', label: '全员通用', desc: '分配给全员，提供所有岗位都用得上的写作、周报与会议协作能力' },
  { id: 'im', label: '办公 IM 联动', desc: '官方开源 CLI 技能套件，打通飞书、钉钉、企业微信的消息、文档、表格、日程与会议' },
  { id: 'function', label: '职能部门', desc: '行政、人力、财务、法务、采购等支持性部门' },
  { id: 'business', label: '业务部门', desc: '销售、市场、客服、运营等面向客户与增长的部门' },
  { id: 'tech', label: '产品与技术', desc: '产品、设计、研发、测试、运维、数据等岗位' },
]

export interface ScenePackTemplate {
  id: string
  category: string
  target?: 'tenant'
  imSource?: 'feishu' | 'dingtalk' | 'wecom'
  policy: ScenePolicyId
  name: string
  description: string
  keywords: string[]
  modelTags: string[]
  cliNote?: string
  skillIds: string[]
}

export const SCENE_PACKS: ScenePackTemplate[] = [
  {
    id: 'all-staff',
    category: 'base',
    target: 'tenant',
    policy: 'unrestricted',
    name: '全员基础包',
    description: '项目状态汇报、跨源信息综合、企业内部沟通与中文去 AI 味润色，分配给全员，不限制工具',
    keywords: [],
    modelTags: [],
    skillIds: ['ops-status-report', 'knowledge-synthesis', 'internal-comms', 'humanizer-zh'],
  },
  {
    id: 'im-feishu',
    category: 'im',
    target: 'tenant',
    imSource: 'feishu',
    policy: 'unrestricted',
    name: '飞书办公联动',
    description: '飞书官方 lark-cli 开源技能套件（MIT）：消息卡片、云文档、多维表格、日历、会议妙记、任务、审批与知识库',
    keywords: [],
    modelTags: [],
    cliNote: '配套飞书官方开源 CLI（@larksuite/cli，MIT 协议），员工端完成授权后即可使用。注意：命令行联动依赖终端工具；若成员同时命中禁用命令行的场景包（如「纯文字办公」或「只读问答」），将被禁止调用命令行。',
    skillIds: [
      'lark-shared',
      'lark-im',
      'lark-doc',
      'lark-base',
      'lark-calendar',
      'lark-meeting',
      'lark-task',
      'lark-approval',
      'lark-wiki',
      'lark-workflow-meeting-summary',
      'lark-workflow-standup-report',
    ],
  },
  {
    id: 'im-dingtalk',
    category: 'im',
    target: 'tenant',
    imSource: 'dingtalk',
    policy: 'unrestricted',
    name: '钉钉办公联动',
    description: '钉钉官方 dingtalk-workspace-cli (dws) 开源技能套件（Apache-2.0）：群聊消息、文档、AI 表格、日程、妙记、待办与通讯录',
    keywords: [],
    modelTags: [],
    cliNote: '配套钉钉官方开源 CLI（DingTalk-Real-AI/dingtalk-workspace-cli / dws，Apache-2.0 协议）。注意：命令行联动依赖终端工具，与禁用命令行的「纯文字办公」「只读问答」策略互斥。',
    skillIds: [
      'dingtalk-shared',
      'dingtalk-chat',
      'dingtalk-doc',
      'dingtalk-aitable',
      'dingtalk-calendar',
      'dingtalk-minutes',
      'dingtalk-todo',
      'dingtalk-wiki',
      'dingtalk-contact',
    ],
  },
  {
    id: 'im-wecom',
    category: 'im',
    target: 'tenant',
    imSource: 'wecom',
    policy: 'unrestricted',
    name: '企业微信办公联动',
    description: '企业微信官方 wecom-cli 开源技能套件（MIT）：消息推送、文档、智能表格、日程、预约会议、待办、微盘与通讯录',
    keywords: [],
    modelTags: [],
    cliNote: '配套企业微信官方开源 CLI（WecomTeam/wecom-cli / @wecom/cli，MIT 协议）。注意：命令行联动依赖终端工具，与禁用命令行的「纯文字办公」「只读问答」策略互斥。',
    skillIds: [
      'wecomcli-shared',
      'wecomcli-message',
      'wecomcli-doc',
      'wecomcli-smartsheet',
      'wecomcli-calendar',
      'wecomcli-meeting',
      'wecomcli-todo',
      'wecomcli-contact',
      'wecomcli-disk',
    ],
  },
  {
    id: 'admin',
    category: 'function',
    policy: 'doc-analysis-office',
    name: '行政办公',
    description: 'GB/T 9704 国标公文与红头文件排版，以及企业制度与标准流程文档编写',
    keywords: ['行政', '总经办', '综合管理', '综合部', '办公室', '后勤', '董事会办公室', '党群'],
    modelTags: ['long'],
    skillIds: ['chinese-official-writing', 'ops-process-doc'],
  },
  {
    id: 'hr',
    category: 'function',
    policy: 'doc-analysis-office',
    name: '人力资源',
    description: '招聘管线推进、结构化面试评估设计，以及基于证据的绩效评语与发展面谈',
    keywords: ['人力', '人事', 'HR', 'HRBP', '招聘', '薪酬', '组织发展', '培训', '人才'],
    modelTags: ['reasoning'],
    skillIds: ['hr-recruiting-pipeline', 'hr-interview-prep', 'hr-performance-review'],
  },
  {
    id: 'finance',
    category: 'function',
    policy: 'doc-analysis-office',
    name: '财务会计',
    description: '三大财务报表分析、预算执行差异拆解，以及总账/流水账目核对与勾稽排查',
    keywords: ['财务', '会计', '出纳', '资金', '税务', '财经', '核算', '结算中心'],
    modelTags: ['reasoning', 'long'],
    skillIds: ['finance-statements', 'finance-variance-analysis', 'finance-reconciliation'],
  },
  {
    id: 'legal',
    category: 'function',
    policy: 'text-office',
    name: '法务合规',
    description: '商业合同红线审查、保密协议 (NDA) 快速初审与合规风险排查，纯文字办公模式',
    keywords: ['法务', '法律', '合规', '风控', '内控', '审计', '风险管理'],
    modelTags: ['reasoning', 'long'],
    skillIds: ['legal-contract-review', 'legal-triage-nda', 'legal-compliance-check'],
  },
  {
    id: 'procurement',
    category: 'function',
    policy: 'doc-analysis-office',
    name: '采购供应链',
    description: '供应商准入与 SLA 履约评审，以及供应链与业务连续性风险评估矩阵',
    keywords: ['采购', '供应链', '物流', '仓储', '招标', '供应商', '物资'],
    modelTags: ['long'],
    skillIds: ['ops-vendor-review', 'ops-risk-assessment'],
  },
  {
    id: 'sales',
    category: 'business',
    policy: 'doc-analysis-office',
    name: '销售商务',
    description: '大客户拜访前背景调研与提问清单、销售异议应答与成单推进',
    keywords: ['销售', '商务', '大客户', '渠道', 'BD', 'KA', '业务拓展', '营业部', '区域'],
    modelTags: ['fast'],
    skillIds: ['sales-call-prep', 'sales-objection-handling'],
  },
  {
    id: 'marketing',
    category: 'business',
    policy: 'doc-analysis-office',
    name: '市场品牌',
    description: '高转化营销文案撰写、品牌内容矩阵规划与技术/内容 SEO 增长诊断',
    keywords: ['市场', '品牌', '公关', '营销', '推广', '新媒体', '内容', '传播'],
    modelTags: ['vision', 'fast'],
    skillIds: ['marketing-copywriting', 'marketing-content-strategy', 'marketing-seo-audit'],
  },
  {
    id: 'service',
    category: 'business',
    policy: 'text-office',
    name: '客户服务',
    description: '客户工单分级与升级路由、高共情合规客服答复起草，纯文字办公模式',
    keywords: ['客服', '客户服务', '售后', '客户成功', '呼叫中心', '服务中心', '客户体验'],
    modelTags: ['fast'],
    skillIds: ['support-ticket-triage', 'support-draft-response'],
  },
  {
    id: 'operations',
    category: 'business',
    policy: 'doc-analysis-office',
    name: '运营增长',
    description: '产品与活动上线攻略、增长 A/B 测试实验设计，以及跨团队业务流程优化',
    keywords: ['运营', '电商', '用户增长', '增长', '社群', '活动', '直播'],
    modelTags: ['fast'],
    skillIds: ['marketing-launch', 'marketing-ab-testing', 'ops-process-optimization'],
  },
  {
    id: 'product',
    category: 'tech',
    policy: 'doc-analysis-office',
    name: '产品经理',
    description: '结构化 PRD 与验收标准编写，配套 Mermaid 业务流程图与时序图生成',
    keywords: ['产品'],
    modelTags: ['reasoning', 'long'],
    skillIds: ['pm-write-spec', 'mermaid-diagrams'],
  },
  {
    id: 'design',
    category: 'tech',
    policy: 'doc-analysis-office',
    name: '设计创意',
    description: 'UI/UX Pro Max 设计系统与无障碍规范，以及高品质生产级前端视觉实现',
    keywords: ['设计', 'UI', 'UX', '视觉', '创意', '交互', '美术'],
    modelTags: ['vision'],
    skillIds: ['ui-ux-pro-max', 'frontend-design'],
  },
  {
    id: 'engineering',
    category: 'tech',
    policy: 'engineering',
    name: '研发工程',
    description: 'PR 代码评审、系统化根因调试、OWASP 安全加固与架构图绘制，保留完整开发工具',
    keywords: ['研发', '开发', '技术', '工程', '软件', '前端', '后端', '架构', '平台', '移动端', '算法'],
    modelTags: ['code', 'reasoning'],
    skillIds: ['requesting-code-review', 'systematic-debugging', 'security-and-hardening', 'mermaid-diagrams'],
  },
  {
    id: 'qa',
    category: 'tech',
    policy: 'engineering',
    name: '测试质量',
    description: '官方 playwright-cli 浏览器自动化测试、Web 应用测试与 TDD 测试驱动规范',
    keywords: ['测试', 'QA', '质量保障', '质量保证'],
    modelTags: ['code'],
    skillIds: ['playwright-cli', 'webapp-testing', 'test-driven-development'],
  },
  {
    id: 'it-ops',
    category: 'tech',
    policy: 'engineering',
    name: '运维与 IT 支持',
    description: '标准运维手册与变更 SOP 编写、线上故障分级止损与无责复盘',
    keywords: ['运维', 'IT', '信息中心', '信息技术', '信息化', '网络', '安全', 'SRE', '基础架构', 'DevOps'],
    modelTags: ['code', 'reasoning'],
    skillIds: ['ops-runbook', 'eng-incident-response'],
  },
  {
    id: 'data',
    category: 'tech',
    policy: 'engineering',
    name: '数据分析',
    description: '严谨口径数据分析简报，以及 SQL 性能调优与执行计划治理',
    keywords: ['数据', 'BI', '分析', '商业智能', '数仓'],
    modelTags: ['reasoning', 'code', 'long'],
    skillIds: ['data-analyze', 'sql-optimization'],
  },
]

const ASCII_KEYWORD = /^[A-Za-z0-9]+$/

export function keywordMatches(name: unknown, keyword: string): boolean {
  const text = String(name ?? '')
  if (ASCII_KEYWORD.test(keyword)) return new RegExp('(^|[^A-Za-z0-9])' + keyword + '($|[^A-Za-z0-9])', 'i').test(text)
  return text.includes(keyword)
}

export function matchDepartments(
  pack: Pick<ScenePackTemplate, 'keywords'>,
  departments: readonly DepartmentRecord[],
): DepartmentRecord[] {
  if (pack.keywords.length === 0) return []
  const byId = new Map(departments.map(dep => [dep.id, dep]))
  const hit = new Set(departments.filter(dep => pack.keywords.some(keyword => keywordMatches(dep.name, keyword))).map(dep => dep.id))
  return departments.filter((dep) => {
    if (!hit.has(dep.id)) return false
    let parent = dep.parent_id
    for (let guard = 0; parent && guard < 50; guard += 1) {
      if (hit.has(parent)) return false
      parent = byId.get(parent)?.parent_id ?? null
    }
    return true
  })
}

export function defaultTargets(
  pack: Pick<ScenePackTemplate, 'target' | 'keywords'>,
  departments: readonly DepartmentRecord[],
): TargetRef[] {
  if (pack.target === 'tenant') return [{ type: 'tenant', id: '' }]
  return matchDepartments(pack, departments).map(dep => ({ type: 'department', id: dep.id }))
}

export function shouldAutoSelectPack(
  pack: Pick<ScenePackTemplate, 'target' | 'imSource'>,
  { exists = false, targets = [] }: { exists?: boolean; targets?: readonly TargetRef[] } = {},
): boolean {
  if (exists) return false
  if (pack.imSource) return false
  if (pack.target === 'tenant') return true
  return targets.length > 0
}

function modelMatchesTag(model: CatalogModelRecord, tag: string): boolean {
  if (tag === 'vision') return (model.input ?? []).includes('image') || (model.tags ?? []).includes('vision')
  if (tag === 'reasoning') return (model.reasoningEfforts != null && model.reasoningEfforts !== false) || (model.tags ?? []).includes('reasoning')
  if (tag === 'long') return (model.contextWindow ?? 0) >= 200000 || (model.tags ?? []).includes('long')
  return (model.tags ?? []).includes(tag)
}

export function pickDefaultModel(
  pack: Pick<ScenePackTemplate, 'modelTags'>,
  models: readonly CatalogModelRecord[],
): CatalogModelRecord | undefined {
  if (models.length === 0) return undefined
  const wanted = pack.modelTags
  let best: CatalogModelRecord | undefined
  let bestScore = -1
  for (const model of models) {
    const score = wanted.reduce((sum, tag, index) => sum + (modelMatchesTag(model, tag) ? (wanted.length - index) * 10 : 0), 0) + (model.recommended ? 1 : 0)
    if (score > bestScore) { best = model; bestScore = score }
  }
  return best
}

export function buildPackSpec(
  pack: ScenePackTemplate,
  {
    modelRoute,
    catalogModels = [],
  }: {
    modelRoute?: { key: string; route: ModelRoute }
    catalogModels?: readonly CatalogModelRecord[]
  } = {},
): ProfileSpec {
  const spec: ProfileSpec = {}
  const policyId: ScenePolicyId = Object.hasOwn(SCENE_POLICIES, pack.policy) ? pack.policy : 'unrestricted'
  applyPermissionMode(spec, policyId)
  const skillIds = [...new Set(pack.skillIds ?? [])]
  if (skillIds.length > 0) spec.skillLibrary = skillIds
  if (modelRoute && modelRoute.route.models.length > 0) {
    spec.models = { providers: { [modelRoute.key]: structuredClone(modelRoute.route) } }
    const routeIds = new Set(modelRoute.route.models.map(model => model.id))
    const choice = pickDefaultModel(pack, catalogModels.filter(model => routeIds.has(model.id)))
    if (choice) spec.models.default = { provider: modelRoute.key, model: choice.id }
  }
  return spec
}
