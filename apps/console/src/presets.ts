// Built-in official model providers, relays, local servers and model reference specs.
import { lang, t } from './i18n.ts'
import type { IdentityHeaderRule, ModelInputModality, ModelReasoningEfforts, ModelReasoningLevel } from './types.ts'

export type PresetLocalized = string | { zh: string; en: string }

export interface ProviderPresetRegion {
  id: string
  label?: PresetLocalized
  baseUrl: string
  keysUrl?: string
}

export interface ProviderPreset {
  id: string
  kind: 'vendor' | 'relay' | 'local'
  name: PresetLocalized
  baseUrl: string
  keysUrl?: string
  noKey?: boolean
  note?: PresetLocalized
  regions?: ProviderPresetRegion[]
  models?: string[]
}

export const PRESET_GROUPS: Array<{ id: 'vendor' | 'relay' | 'local'; label: () => string }> = [
  { id: 'vendor', label: () => t('官方厂商') },
  { id: 'relay', label: () => t('聚合与中转') },
  { id: 'local', label: () => t('本地与自建') },
]

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'deepseek',
    kind: 'vendor',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    keysUrl: 'https://platform.deepseek.com/api_keys',
    note: { zh: '官方直连 / Chat / Reasoner', en: 'Official API / Chat & Reasoner' },
    models: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'qwen',
    kind: 'vendor',
    name: { zh: '通义千问 / 阿里云百炼', en: 'Qwen / Alibaba Bailian' },
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    keysUrl: 'https://bailian.console.aliyun.com/?tab=model#/api-key',
    note: { zh: 'DashScope / 按量 / Token Plan', en: 'DashScope / Pay-as-you-go & Token Plan' },
    regions: [
      { id: 'cn', label: { zh: '中国大陆（按量）', en: 'China (Pay-as-you-go)' }, baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
      { id: 'plan-cn', label: { zh: '百炼 Token Plan', en: 'Bailian Token Plan' }, baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', keysUrl: 'https://bailian.console.aliyun.com/cn-beijing/subscription/token-plan/personal' },
      { id: 'intl', label: { zh: '国际（新加坡）', en: 'Global (Singapore)' }, baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', keysUrl: 'https://modelstudio.console.alibabacloud.com/?tab=playground#/api-key' },
    ],
    models: ['qwen-max', 'qwen-plus', 'qwen-turbo', 'qwen3-coder-plus', 'qwq-plus'],
  },
  {
    id: 'moonshot',
    kind: 'vendor',
    name: { zh: 'Kimi（月之暗面）', en: 'Kimi (Moonshot)' },
    baseUrl: 'https://api.moonshot.cn/v1',
    keysUrl: 'https://platform.moonshot.cn/console/api-keys',
    note: { zh: '按量 / Kimi Code 套餐', en: 'Pay-as-you-go & Kimi Code' },
    regions: [
      { id: 'cn', label: { zh: '中国大陆', en: 'China' }, baseUrl: 'https://api.moonshot.cn/v1' },
      { id: 'code-cn', label: { zh: 'Kimi Code（国内）', en: 'Kimi Code (China)' }, baseUrl: 'https://api.kimi.com/coding/v1', keysUrl: 'https://www.kimi.com/code/console' },
      { id: 'global', label: { zh: '国际', en: 'Global' }, baseUrl: 'https://api.moonshot.ai/v1', keysUrl: 'https://platform.kimi.ai/console/api-keys' },
      { id: 'code-global', label: { zh: 'Kimi Code（国际）', en: 'Kimi Code (Global)' }, baseUrl: 'https://api.kimi.ai/coding/v1', keysUrl: 'https://www.kimi.ai/code/console' },
    ],
    models: ['kimi-k2.5', 'kimi-k2-thinking', 'moonshot-v1-128k'],
  },
  {
    id: 'zhipu',
    kind: 'vendor',
    name: { zh: '智谱 GLM', en: 'Zhipu GLM' },
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    keysUrl: 'https://open.bigmodel.cn/usercenter/proj-mgmt/apikeys',
    note: { zh: '按量 / Coding Plan', en: 'Pay-as-you-go & Coding Plan' },
    regions: [
      { id: 'api', label: { zh: '国内按量付费', en: 'China (Pay-as-you-go)' }, baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
      { id: 'coding', label: { zh: '国内 Coding Plan', en: 'China Coding Plan' }, baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4' },
      { id: 'zai', label: { zh: '国际 Z.ai（按量）', en: 'Global Z.ai' }, baseUrl: 'https://api.z.ai/api/paas/v4', keysUrl: 'https://z.ai/manage-apikey/apikey-list' },
      { id: 'zai-coding', label: { zh: '国际 Z.ai Coding Plan', en: 'Global Z.ai Coding Plan' }, baseUrl: 'https://api.z.ai/api/coding/paas/v4', keysUrl: 'https://z.ai/manage-apikey/apikey-list' },
    ],
    models: ['glm-4.7', 'glm-4.5-air', 'glm-4-plus'],
  },
  {
    id: 'volcengine',
    kind: 'vendor',
    name: { zh: '火山方舟（豆包）', en: 'Volcengine Ark' },
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    keysUrl: 'https://ark.volcengine.com/region:cn-beijing/apikey',
    note: { zh: '按量 / Coding & Agent Plan', en: 'Pay-as-you-go & Coding/Agent Plan' },
    regions: [
      { id: 'api', label: { zh: '按量付费', en: 'Pay-as-you-go' }, baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' },
      { id: 'coding', label: { zh: 'Coding Plan', en: 'Coding Plan' }, baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3' },
      { id: 'agent', label: { zh: 'Agent Plan', en: 'Agent Plan' }, baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3' },
    ],
    models: ['ark-code-latest', 'doubao-seed-2.0-pro', 'deepseek-v3-250324'],
  },
  {
    id: 'minimax',
    kind: 'vendor',
    name: 'MiniMax',
    baseUrl: 'https://api.minimaxi.com/v1',
    keysUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
    note: { zh: '国内 / 国际', en: 'China & Global' },
    regions: [
      { id: 'cn', label: { zh: '中国大陆', en: 'China' }, baseUrl: 'https://api.minimaxi.com/v1' },
      { id: 'global', label: { zh: '国际', en: 'Global' }, baseUrl: 'https://api.minimax.io/v1', keysUrl: 'https://platform.minimax.io/user-center/basic-information/interface-key' },
    ],
    models: ['MiniMax-M1', 'MiniMax-Text-01'],
  },
  {
    id: 'stepfun',
    kind: 'vendor',
    name: { zh: '阶跃星辰 StepFun', en: 'StepFun' },
    baseUrl: 'https://api.stepfun.com/v1',
    keysUrl: 'https://platform.stepfun.com/interface-key',
    note: { zh: '按量 / Step Plan', en: 'Pay-as-you-go & Step Plan' },
    regions: [
      { id: 'api', label: { zh: '国内按量付费', en: 'China (Pay-as-you-go)' }, baseUrl: 'https://api.stepfun.com/v1' },
      { id: 'plan', label: { zh: '国内 Step Plan', en: 'China Step Plan' }, baseUrl: 'https://api.stepfun.com/step_plan/v1' },
      { id: 'global', label: { zh: '国际', en: 'Global' }, baseUrl: 'https://api.stepfun.ai/v1', keysUrl: 'https://platform.stepfun.ai/interface-key' },
    ],
    models: ['step-2-16k', 'step-1-flash'],
  },
  {
    id: 'tencent',
    kind: 'vendor',
    name: { zh: '腾讯云 TokenHub', en: 'Tencent Cloud TokenHub' },
    baseUrl: 'https://tokenhub.tencentmaas.com/v1',
    keysUrl: 'https://console.cloud.tencent.com/tokenhub/apikey',
    note: { zh: '混元及第三方托管模型', en: 'Hunyuan & hosted third-party models' },
    regions: [
      { id: 'cn', label: { zh: '国内按量付费', en: 'China (Pay-as-you-go)' }, baseUrl: 'https://tokenhub.tencentmaas.com/v1' },
      { id: 'plan', label: { zh: '国内 Token Plan', en: 'China Token Plan' }, baseUrl: 'https://tokenhub.tencentmaas.com/plan/v3', keysUrl: 'https://console.cloud.tencent.com/tokenhub/tokenplan' },
      { id: 'intl', label: { zh: '国际（新加坡）', en: 'Global (Singapore)' }, baseUrl: 'https://tokenhub-intl.tencentmaas.com/v1', keysUrl: 'https://console.tencentcloud.com/tokenhub/apikey' },
    ],
    models: ['auto', 'deepseek-chat'],
  },
  {
    id: 'baidu',
    kind: 'vendor',
    name: { zh: '百度千帆', en: 'Baidu Qianfan' },
    baseUrl: 'https://qianfan.baidubce.com/v2',
    keysUrl: 'https://console.bce.baidu.com/iam/#/iam/apikey/list',
    note: { zh: '按量 / 企业 Token Plan', en: 'Pay-as-you-go & Enterprise Token Plan' },
    regions: [
      { id: 'api', label: { zh: '按量付费', en: 'Pay-as-you-go' }, baseUrl: 'https://qianfan.baidubce.com/v2' },
      { id: 'team', label: { zh: 'Token Plan 企业版', en: 'Token Plan Enterprise' }, baseUrl: 'https://qianfan.baidubce.com/v2/tokenplan/team' },
      { id: 'personal', label: { zh: 'Token Plan 个人版', en: 'Token Plan Personal' }, baseUrl: 'https://qianfan.baidubce.com/v2/tokenplan/personal' },
    ],
    models: ['qianfan-code-latest'],
  },
  {
    id: 'openai',
    kind: 'vendor',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    keysUrl: 'https://platform.openai.com/api-keys',
    note: { zh: 'GPT / o 系列官方接口', en: 'Official GPT & o-series API' },
    models: ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'o4-mini'],
  },
  {
    id: 'google',
    kind: 'vendor',
    name: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    keysUrl: 'https://aistudio.google.com/apikey',
    note: { zh: 'Gemini OpenAI 兼容接口', en: 'Gemini OpenAI-compatible API' },
    models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
  },
  {
    id: 'xai',
    kind: 'vendor',
    name: 'xAI (Grok)',
    baseUrl: 'https://api.x.ai/v1',
    keysUrl: 'https://console.x.ai',
    note: { zh: 'Grok 官方接口', en: 'Official Grok API' },
    models: ['grok-3', 'grok-3-mini'],
  },
  {
    id: 'mistral',
    kind: 'vendor',
    name: 'Mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    keysUrl: 'https://console.mistral.ai/api-keys',
    note: { zh: 'Mistral / Codestral', en: 'Mistral & Codestral' },
    models: ['mistral-large-latest', 'codestral-latest'],
  },
  {
    id: 'groq',
    kind: 'vendor',
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    keysUrl: 'https://console.groq.com/keys',
    note: { zh: '低延迟推理接口', en: 'Low-latency inference API' },
    models: ['llama-3.3-70b-versatile'],
  },
  {
    id: 'openrouter',
    kind: 'relay',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    keysUrl: 'https://openrouter.ai/keys',
    note: { zh: '全球多模型统一聚合', en: 'Unified multi-vendor aggregator' },
    models: ['anthropic/claude-sonnet-4', 'openai/gpt-4.1', 'deepseek/deepseek-chat'],
  },
  {
    id: 'siliconflow',
    kind: 'relay',
    name: { zh: '硅基流动 SiliconFlow', en: 'SiliconFlow' },
    baseUrl: 'https://api.siliconflow.cn/v1',
    keysUrl: 'https://cloud.siliconflow.cn/account/ak',
    note: { zh: '国内开源模型托管', en: 'Hosted open-weight models' },
    regions: [
      { id: 'cn', label: { zh: '中国大陆', en: 'China' }, baseUrl: 'https://api.siliconflow.cn/v1' },
      { id: 'intl', label: { zh: '国际', en: 'Global' }, baseUrl: 'https://api.siliconflow.com/v1', keysUrl: 'https://cloud.siliconflow.com/account/ak' },
    ],
    models: ['deepseek-ai/DeepSeek-V3', 'deepseek-ai/DeepSeek-R1', 'Qwen/Qwen3-Coder-480B-A35B-Instruct'],
  },
  {
    id: 'modelscope',
    kind: 'relay',
    name: { zh: '魔搭 ModelScope', en: 'ModelScope' },
    baseUrl: 'https://api-inference.modelscope.cn/v1',
    keysUrl: 'https://modelscope.cn/my/myaccesstoken',
    note: { zh: '魔搭 API-Inference', en: 'ModelScope API-Inference' },
    models: ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen3-235B-A22B'],
  },
  {
    id: 'nvidia',
    kind: 'relay',
    name: 'NVIDIA NIM',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    keysUrl: 'https://build.nvidia.com/settings/api-keys',
    note: { zh: 'NVIDIA 托管推理服务', en: 'NVIDIA hosted inference' },
    models: ['deepseek-ai/deepseek-r1'],
  },
  {
    id: 'together',
    kind: 'relay',
    name: 'Together AI',
    baseUrl: 'https://api.together.xyz/v1',
    keysUrl: 'https://api.together.ai/settings/api-keys',
    note: { zh: '开源模型推理云', en: 'Open model inference cloud' },
  },
  {
    id: 'fireworks',
    kind: 'relay',
    name: 'Fireworks AI',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    keysUrl: 'https://app.fireworks.ai/settings/users/api-keys',
    note: { zh: '高速推理云', en: 'Fast inference platform' },
  },
  {
    id: '302ai',
    kind: 'relay',
    name: '302.AI',
    baseUrl: 'https://api.302.ai/v1',
    keysUrl: 'https://302.ai/api-keys/list',
    note: { zh: '多厂商聚合中转', en: 'Multi-vendor API relay' },
  },
  {
    id: 'aihubmix',
    kind: 'relay',
    name: 'AiHubMix',
    baseUrl: 'https://aihubmix.com/v1',
    keysUrl: 'https://console.aihubmix.com/token',
    note: { zh: '多厂商聚合中转', en: 'Multi-vendor API relay' },
  },
  {
    id: 'ollama',
    kind: 'local',
    name: 'Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    noKey: true,
    note: { zh: '本机 / 内网 Ollama，端口 11434', en: 'Local Ollama server (port 11434)' },
  },
  {
    id: 'vllm',
    kind: 'local',
    name: 'vLLM / SGLang',
    baseUrl: 'http://127.0.0.1:8000/v1',
    noKey: true,
    note: { zh: '内网自建推理服务，默认端口 8000', en: 'Self-hosted vLLM / SGLang (port 8000)' },
  },
  {
    id: 'lmstudio',
    kind: 'local',
    name: 'LM Studio',
    baseUrl: 'http://127.0.0.1:1234/v1',
    noKey: true,
    note: { zh: '本机 LM Studio，端口 1234', en: 'Local LM Studio (port 1234)' },
  },
  {
    id: 'gpustack',
    kind: 'local',
    name: 'GPUStack',
    baseUrl: 'http://127.0.0.1/v1',
    note: { zh: '自建 GPU 集群管理服务', en: 'Self-hosted GPU cluster server' },
  },
]

export function presetText(value: PresetLocalized | null | undefined): string {
  if (!value) return ''
  if (typeof value === 'string') return value
  return lang === 'en' ? (value.en || value.zh || '') : (value.zh || value.en || '')
}

function tryUrlHost(raw: string): string | null {
  try {
    return new URL(raw).hostname.toLowerCase()
  } catch (_invalidUrl) {
    // Ignore malformed candidate URLs during preset matching.
    return null
  }
}

export function findPresetByUrl(url: string): { preset: ProviderPreset; region: ProviderPresetRegion } | null {
  const host = tryUrlHost(url)
  if (host === null) return null
  const norm = String(url).replace(/\/+$/, '').toLowerCase()
  for (const preset of PROVIDER_PRESETS) {
    const candidates: ProviderPresetRegion[] = preset.regions?.length ? preset.regions : [{ id: '', baseUrl: preset.baseUrl }]
    for (const region of candidates) {
      if (region.baseUrl.replace(/\/+$/, '').toLowerCase() === norm) return { preset, region }
    }
  }
  for (const preset of PROVIDER_PRESETS) {
    const candidates: ProviderPresetRegion[] = preset.regions?.length ? preset.regions : [{ id: '', baseUrl: preset.baseUrl }]
    for (const region of candidates) {
      if (tryUrlHost(region.baseUrl) === host) return { preset, region }
    }
  }
  return null
}

const DEFAULT_REASONING: ModelReasoningEfforts = { off: null, low: 'low', medium: 'medium', high: 'high' }

interface ModelSpecRule {
  match: RegExp
  name: string
  input: number
  output: number
  cacheRead: number
  contextWindow: number
  maxTokens: number
  modalities: ModelInputModality[]
  reasoningEfforts: ModelReasoningEfforts | null
  recommended?: boolean
}

const MODEL_SPECS: ModelSpecRule[] = [
  { match: /^deepseek-chat$/i, name: 'DeepSeek Chat', input: 2, output: 3, cacheRead: 0.2, contextWindow: 128000, maxTokens: 8192, modalities: ['text'], reasoningEfforts: null, recommended: true },
  { match: /^deepseek-reasoner$/i, name: 'DeepSeek Reasoner', input: 2, output: 3, cacheRead: 0.2, contextWindow: 128000, maxTokens: 65536, modalities: ['text'], reasoningEfforts: DEFAULT_REASONING, recommended: true },
  { match: /deepseek[-_]?r1/i, name: 'DeepSeek R1', input: 4, output: 16, cacheRead: 1, contextWindow: 128000, maxTokens: 32768, modalities: ['text'], reasoningEfforts: DEFAULT_REASONING },
  { match: /deepseek[-_]?v3/i, name: 'DeepSeek V3', input: 2, output: 8, cacheRead: 0.5, contextWindow: 128000, maxTokens: 8192, modalities: ['text'], reasoningEfforts: null },
  { match: /deepseek(?:[-_]?v4(?:\.\d)?)?[-_]?flash/i, name: 'DeepSeek Flash', input: 2.16, output: 8.64, cacheRead: 0.0432, contextWindow: 1000000, maxTokens: 128000, modalities: ['text', 'image'], reasoningEfforts: DEFAULT_REASONING, recommended: true },
  { match: /deepseek[-_]?v4.*pro/i, name: 'DeepSeek V4 Pro', input: 4, output: 12, cacheRead: 0.4, contextWindow: 128000, maxTokens: 65536, modalities: ['text'], reasoningEfforts: DEFAULT_REASONING, recommended: true },
  { match: /deepseek[-_]?v4/i, name: 'DeepSeek V4', input: 2, output: 6, cacheRead: 0.2, contextWindow: 128000, maxTokens: 16384, modalities: ['text'], reasoningEfforts: null, recommended: true },
  { match: /qwen.*coder/i, name: 'Qwen Coder', input: 4, output: 16, cacheRead: 0.8, contextWindow: 128000, maxTokens: 16384, modalities: ['text'], reasoningEfforts: null, recommended: true },
  { match: /qwen.*max/i, name: 'Qwen Max', input: 2.4, output: 9.6, cacheRead: 0.48, contextWindow: 128000, maxTokens: 16384, modalities: ['text'], reasoningEfforts: DEFAULT_REASONING, recommended: true },
  { match: /qwen.*plus/i, name: 'Qwen Plus', input: 0.8, output: 2, cacheRead: 0.16, contextWindow: 128000, maxTokens: 16384, modalities: ['text'], reasoningEfforts: null },
  { match: /qwen.*(turbo|flash)/i, name: 'Qwen Flash', input: 0.3, output: 0.6, cacheRead: 0.06, contextWindow: 128000, maxTokens: 8192, modalities: ['text'], reasoningEfforts: null },
  { match: /qwq/i, name: 'QwQ', input: 1.6, output: 4, cacheRead: 0.4, contextWindow: 128000, maxTokens: 32768, modalities: ['text'], reasoningEfforts: DEFAULT_REASONING },
  { match: /kimi[-_]?k2\.5/i, name: 'Kimi K2.5', input: 4, output: 21, cacheRead: 0.7, contextWindow: 256000, maxTokens: 32768, modalities: ['text', 'image'], reasoningEfforts: DEFAULT_REASONING, recommended: true },
  { match: /kimi[-_]?k2/i, name: 'Kimi K2', input: 4, output: 16, cacheRead: 1, contextWindow: 128000, maxTokens: 16384, modalities: ['text'], reasoningEfforts: null, recommended: true },
  { match: /kimi[-_]?k3/i, name: 'Kimi K3', input: 4, output: 21, cacheRead: 0.7, contextWindow: 256000, maxTokens: 32768, modalities: ['text', 'image'], reasoningEfforts: DEFAULT_REASONING, recommended: true },
  { match: /glm[-_]?4\.7|glm[-_]?5/i, name: 'GLM Flagship', input: 4, output: 16, cacheRead: 0.8, contextWindow: 128000, maxTokens: 16384, modalities: ['text'], reasoningEfforts: DEFAULT_REASONING, recommended: true },
  { match: /glm[-_]?4.*air|glm.*flash/i, name: 'GLM Air', input: 0.5, output: 2, cacheRead: 0.1, contextWindow: 128000, maxTokens: 8192, modalities: ['text'], reasoningEfforts: null },
  { match: /glm[-_]?4/i, name: 'GLM-4', input: 5, output: 5, cacheRead: 1, contextWindow: 128000, maxTokens: 8192, modalities: ['text'], reasoningEfforts: null },
  { match: /doubao.*pro|ark-code/i, name: 'Doubao Pro', input: 3.2, output: 16, cacheRead: 0.64, contextWindow: 256000, maxTokens: 32768, modalities: ['text', 'image'], reasoningEfforts: DEFAULT_REASONING, recommended: true },
  { match: /doubao.*(lite|mini|flash)/i, name: 'Doubao Lite', input: 0.6, output: 2, cacheRead: 0.12, contextWindow: 128000, maxTokens: 8192, modalities: ['text'], reasoningEfforts: null },
  { match: /minimax/i, name: 'MiniMax', input: 2, output: 8, cacheRead: 0.4, contextWindow: 200000, maxTokens: 16384, modalities: ['text'], reasoningEfforts: null },
  { match: /claude.*opus/i, name: 'Claude Opus', input: 108, output: 540, cacheRead: 10.8, contextWindow: 200000, maxTokens: 32768, modalities: ['text', 'image'], reasoningEfforts: DEFAULT_REASONING },
  { match: /claude.*sonnet/i, name: 'Claude Sonnet', input: 21.6, output: 108, cacheRead: 2.16, contextWindow: 200000, maxTokens: 32768, modalities: ['text', 'image'], reasoningEfforts: DEFAULT_REASONING, recommended: true },
  { match: /claude.*haiku/i, name: 'Claude Haiku', input: 5.8, output: 29, cacheRead: 0.58, contextWindow: 200000, maxTokens: 16384, modalities: ['text', 'image'], reasoningEfforts: null },
  { match: /gpt[-_]?4\.1[-_]?mini|gpt[-_]?4o[-_]?mini/i, name: 'GPT Mini', input: 2.9, output: 11.5, cacheRead: 0.72, contextWindow: 128000, maxTokens: 16384, modalities: ['text', 'image'], reasoningEfforts: null },
  { match: /gpt[-_]?4\.1|gpt[-_]?4o|gpt[-_]?5/i, name: 'GPT', input: 14.4, output: 57.6, cacheRead: 3.6, contextWindow: 128000, maxTokens: 32768, modalities: ['text', 'image'], reasoningEfforts: null, recommended: true },
  { match: /^o[134](-|$)/i, name: 'OpenAI Reasoning', input: 8, output: 32, cacheRead: 2, contextWindow: 200000, maxTokens: 100000, modalities: ['text'], reasoningEfforts: DEFAULT_REASONING },
  { match: /gemini.*pro/i, name: 'Gemini Pro', input: 9, output: 72, cacheRead: 2.25, contextWindow: 1000000, maxTokens: 65536, modalities: ['text', 'image'], reasoningEfforts: DEFAULT_REASONING, recommended: true },
  { match: /gemini.*flash/i, name: 'Gemini Flash', input: 1.1, output: 4.3, cacheRead: 0.27, contextWindow: 1000000, maxTokens: 65536, modalities: ['text', 'image'], reasoningEfforts: null },
  { match: /grok/i, name: 'Grok', input: 21.6, output: 108, cacheRead: 5.4, contextWindow: 131072, maxTokens: 32768, modalities: ['text'], reasoningEfforts: DEFAULT_REASONING },
]

export function prettyModelName(modelId: unknown): string {
  const bare = String(modelId ?? '').split('/').pop() ?? ''
  if (bare === '') return ''
  return bare
    .replace(/[-_]+/g, ' ')
    .replace(/\b([a-z])/g, (m) => m.toUpperCase())
    .replace(/\bGpt\b/g, 'GPT')
    .replace(/\bGlm\b/g, 'GLM')
    .replace(/\bDeepseek\b/g, 'DeepSeek')
    .replace(/\bQwen\b/g, 'Qwen')
    .replace(/\bMinimax\b/g, 'MiniMax')
    .replace(/\bQwq\b/g, 'QwQ')
}

export interface GuessedModelSpec {
  name: string
  prices: { input: number | null; output: number | null; cacheRead: number | null }
  contextWindow: number | null
  maxTokens: number | null
  input: ModelInputModality[]
  reasoningEfforts: ModelReasoningEfforts | null
  recommended: boolean
  matched: boolean
}

export function guessModelSpec(modelId: unknown): GuessedModelSpec {
  const bare = String(modelId ?? '').trim().split('/').pop() ?? ''
  const hit = MODEL_SPECS.find(spec => spec.match.test(bare) || spec.match.test(String(modelId ?? '')))
  if (!hit) {
    return {
      name: prettyModelName(modelId),
      prices: { input: null, output: null, cacheRead: null },
      contextWindow: null,
      maxTokens: null,
      input: ['text'],
      reasoningEfforts: null,
      recommended: false,
      matched: false,
    }
  }
  return {
    name: prettyModelName(modelId) || hit.name,
    prices: { input: hit.input, output: hit.output, cacheRead: hit.cacheRead },
    contextWindow: hit.contextWindow,
    maxTokens: hit.maxTokens,
    input: [...hit.modalities],
    reasoningEfforts: hit.reasoningEfforts ? { ...hit.reasoningEfforts } : null,
    recommended: Boolean(hit.recommended),
    matched: true,
  }
}

export const REASONING_LEVELS: ModelReasoningLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
export const INPUT_MODALITIES: ModelInputModality[] = ['text', 'image']
export const CATALOG_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$/

export function setReasoningWire(
  efforts: ModelReasoningEfforts | null | undefined,
  index: number,
  wire: string | null,
): ModelReasoningEfforts {
  const entries = Object.entries(efforts ?? {})
  return Object.fromEntries(entries.map(([level, current], at) => (at === index ? [level, wire] : [level, current]))) as ModelReasoningEfforts
}

export function renameReasoningLevel(
  efforts: ModelReasoningEfforts | null | undefined,
  index: number,
  toLevel: ModelReasoningLevel,
): ModelReasoningEfforts {
  const entries = Object.entries(efforts ?? {})
  const target = entries[index]
  if (!target) return Object.fromEntries(entries) as ModelReasoningEfforts
  const [fromLevel, liveWire] = target
  const carried = typeof liveWire === 'string' && liveWire.length > 0 && liveWire !== fromLevel && fromLevel !== 'off' && toLevel !== 'off'
  const nextWire = toLevel === 'off' ? null : (carried ? liveWire : toLevel)
  return Object.fromEntries(entries.map((entry, at) => (at === index ? [toLevel, nextWire] : entry))) as ModelReasoningEfforts
}

export function removeReasoningLevel(
  efforts: ModelReasoningEfforts | null | undefined,
  index: number,
): ModelReasoningEfforts {
  return Object.fromEntries(Object.entries(efforts ?? {}).filter((_, at) => at !== index)) as ModelReasoningEfforts
}

export function addReasoningLevel(efforts: ModelReasoningEfforts | null | undefined): ModelReasoningEfforts {
  const entries = Object.entries(efforts ?? {})
  const used = entries.map(([level]) => level as ModelReasoningLevel)
  const highest = Math.max(-1, ...used.map(level => REASONING_LEVELS.indexOf(level)))
  const level = REASONING_LEVELS.find((candidate, index) => index > highest && !used.includes(candidate))
    ?? REASONING_LEVELS.find(candidate => !used.includes(candidate))
  if (!level) return Object.fromEntries(entries) as ModelReasoningEfforts
  return Object.fromEntries([...entries, [level, level === 'off' ? null : level]]) as ModelReasoningEfforts
}

export interface McpPreset {
  id: string
  title: string
  description: PresetLocalized
  proxy?: boolean
  identityHeaders?: IdentityHeaderRule[]
  config:
    | { transport: 'streamable-http'; url: string; headers?: Record<string, string> }
    | { transport: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
}

export const MCP_PRESETS: McpPreset[] = [
  {
    id: 'context7',
    title: 'Context7',
    description: { zh: '实时获取最新开源库与框架官方文档', en: 'Fetch up-to-date library and framework documentation' },
    config: { transport: 'streamable-http', url: 'https://mcp.context7.com/mcp' },
  },
  {
    id: 'github',
    title: 'GitHub MCP',
    description: { zh: '查询仓库、Issue、PR 与代码评审', en: 'Access GitHub repositories, issues, and pull requests' },
    config: { transport: 'streamable-http', url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: 'Bearer <YOUR_GITHUB_PAT>' } },
  },
  {
    id: 'ragflow',
    title: 'RAGFlow',
    description: { zh: '连接企业私有 RAGFlow 知识检索 MCP 服务，自动透传防篡改员工身份头', en: 'Connect private RAGFlow knowledge MCP server with tamper-proof user identity headers' },
    proxy: true,
    identityHeaders: [
      { header: 'X-DSMatrix-User-Id', value: '{{user.id}}', required: true },
      { header: 'X-DSMatrix-User-Email', value: '{{user.email}}', required: false },
      { header: 'X-DSMatrix-Department', value: '{{user.department}}', required: false },
    ],
    config: { transport: 'streamable-http', url: 'https://ragflow.example.com/mcp', headers: { Authorization: 'Bearer <YOUR_RAGFLOW_API_KEY>' } },
  },
  {
    id: 'dify',
    title: 'Dify Knowledge',
    description: { zh: '连接企业私有 Dify 知识库与工作流 MCP 服务，自动透传防篡改员工身份头', en: 'Connect private Dify knowledge/workflow MCP server with tamper-proof user identity headers' },
    proxy: true,
    identityHeaders: [
      { header: 'X-DSMatrix-User-Id', value: '{{user.id}}', required: true },
      { header: 'X-DSMatrix-User-Email', value: '{{user.email}}', required: false },
      { header: 'X-DSMatrix-Department', value: '{{user.department}}', required: false },
    ],
    config: { transport: 'streamable-http', url: 'https://dify.example.com/mcp', headers: { Authorization: 'Bearer <YOUR_DIFY_API_KEY>' } },
  },
  {
    id: 'playwright',
    title: 'Playwright',
    description: { zh: '浏览器自动化、页面调试与截图验证', en: 'Browser automation, inspection, and screenshots' },
    config: { transport: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp@0.0.86'] },
  },
  {
    id: 'filesystem',
    title: 'Filesystem',
    description: { zh: '安全读写指定本地目录的文件', en: 'Read and edit files inside allowed local directories' },
    config: { transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem@2.4.1', '.'] },
  },
  {
    id: 'fetch',
    title: 'Fetch',
    description: { zh: '抓取网页并转换为 Markdown 供模型阅读', en: 'Fetch web pages and convert them to Markdown' },
    config: { transport: 'stdio', command: 'uvx', args: ['mcp-server-fetch==2026.11.27'] },
  },
  {
    id: 'postgres',
    title: 'PostgreSQL',
    description: { zh: '只读查询数据库表结构与业务数据', en: 'Read-only schema inspection and SQL queries' },
    config: { transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres@0.6.2', 'postgres://user:pass@host:5432/db'] },
  },
  {
    id: 'sequential-thinking',
    title: 'Sequential Thinking',
    description: { zh: '结构化分步推理与复杂问题拆解', en: 'Structured step-by-step reasoning and decomposition' },
    config: { transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-sequential-thinking@2.2.0'] },
  },
]
