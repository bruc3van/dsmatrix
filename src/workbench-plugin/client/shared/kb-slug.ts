const RESERVED_SLUGS = new Set(['objects', 'ledger', 'attachments', 'desired-spaces'])
const PINYIN_COLLATOR = new Intl.Collator('zh-CN-u-co-pinyin')
const PINYIN_ANCHORS: ReadonlyArray<readonly [string, string]> = [
  ['a', '吖'], ['b', '八'], ['c', '嚓'], ['d', '哒'], ['e', '妸'], ['f', '发'],
  ['g', '旮'], ['h', '哈'], ['j', '丌'], ['k', '咔'], ['l', '垃'], ['m', '妈'],
  ['n', '拿'], ['o', '喔'], ['p', '趴'], ['q', '七'], ['r', '然'], ['s', '仨'],
  ['t', '他'], ['w', '挖'], ['x', '夕'], ['y', '丫'], ['z', '匝'],
]
const SLUG_STOP_WORDS = new Set(['与', '和', '及', '的', '之'])
const SLUG_TERM_ENTRIES: Array<readonly [string, string]> = [
  ['人工智能', 'ai'], ['机器学习', 'ml'], ['知识空间', 'space'], ['知识库', 'kb'],
  ['研发', 'eng'], ['工程', 'eng'], ['规范', 'specs'], ['测试', 'test'],
  ['产品', 'product'], ['设计', 'design'], ['运营', 'ops'], ['市场', 'marketing'],
  ['销售', 'sales'], ['财务', 'finance'], ['法务', 'legal'], ['人事', 'hr'],
  ['人力', 'hr'], ['行政', 'admin'], ['安全', 'security'], ['客服', 'support'],
  ['运维', 'devops'], ['数据', 'data'], ['文档', 'docs'], ['手册', 'handbook'],
  ['制度', 'policy'], ['流程', 'process'], ['项目', 'project'], ['团队', 'team'],
  ['公司', 'company'], ['企业', 'enterprise'], ['通用', 'general'], ['公共', 'public'],
  ['内部', 'internal'], ['技术', 'tech'], ['前端', 'frontend'], ['后端', 'backend'],
  ['算法', 'algo'], ['模板', 'templates'], ['培训', 'training'], ['入职', 'onboarding'],
  ['合规', 'compliance'], ['合同', 'contracts'], ['采购', 'procurement'], ['客户', 'customer'],
  ['业务', 'business'], ['质量', 'qa'], ['架构', 'arch'], ['接口', 'api'],
  ['需求', 'prd'], ['会议', 'meeting'], ['周报', 'weekly'], ['方案', 'solution'],
  ['指南', 'guide'], ['百科', 'wiki'], ['资料', 'materials'], ['档案', 'archive'],
  ['标准', 'standards'], ['部门', 'dept'], ['总部', 'hq'], ['演示', 'demo'],
  ['示例', 'sample'], ['个人', 'personal'], ['共享', 'shared'], ['中心', 'center'],
  ['平台', 'platform'], ['系统', 'system'], ['工具', 'tools'], ['帮助', 'help'],
  ['问答', 'faq'], ['说明', 'readme'],
]
const SLUG_TERMS: ReadonlyArray<readonly [string, string]> = SLUG_TERM_ENTRIES.sort((a, b) => b[0].length - a[0].length)

function hanPinyinInitial(ch: string): string {
  for (let i = PINYIN_ANCHORS.length - 1; i >= 0; i -= 1) {
    const anchor = PINYIN_ANCHORS[i]
    if (anchor !== undefined && PINYIN_COLLATOR.compare(ch, anchor[1]) >= 0) return anchor[0]
  }
  return 'a'
}

function shortSlugHash(text: string): string {
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36).slice(0, 4).padStart(4, '0')
}

export function suggestKnowledgeSpaceSlug(rawName: string, existingSlugs: readonly string[] = []): string {
  const input = rawName.trim()
  if (input === '') return ''
  const tokens: string[] = []
  let asciiBuf = ''
  let hanBuf = ''
  const flushAscii = () => {
    if (asciiBuf !== '') {
      tokens.push(asciiBuf.toLowerCase())
      asciiBuf = ''
    }
  }
  const flushHan = () => {
    if (hanBuf !== '') {
      tokens.push(hanBuf)
      hanBuf = ''
    }
  }
  let idx = 0
  while (idx < input.length) {
    let matched = false
    for (const [zh, en] of SLUG_TERMS) {
      if (input.startsWith(zh, idx)) {
        flushAscii()
        flushHan()
        tokens.push(en)
        idx += zh.length
        matched = true
        break
      }
    }
    if (matched) continue
    const ch = input[idx] ?? ''
    if (/[a-zA-Z0-9]/.test(ch)) {
      flushHan()
      asciiBuf += ch
    } else if (SLUG_STOP_WORDS.has(ch)) {
      flushAscii()
      flushHan()
    } else if (/\p{Script=Han}/u.test(ch)) {
      flushAscii()
      hanBuf += hanPinyinInitial(ch)
    } else {
      flushAscii()
      flushHan()
    }
    idx += 1
  }
  flushAscii()
  flushHan()
  const deduped: string[] = []
  for (const token of tokens) {
    const clean = token.replace(/[^a-z0-9]+/g, '')
    if (clean === '') continue
    if (deduped.at(-1) === clean) continue
    deduped.push(clean)
  }
  let base = deduped.join('-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-+$/g, '')
  if (base === '') base = 'space-' + shortSlugHash(input)
  if (RESERVED_SLUGS.has(base)) base = base.slice(0, 58) + '-space'
  const taken = new Set(existingSlugs.map(s => s.trim().toLowerCase()).filter(Boolean))
  if (!taken.has(base)) return base
  for (let n = 2; n < 10_000; n += 1) {
    const suffix = '-' + String(n)
    const candidate = base.slice(0, 64 - suffix.length).replace(/-+$/g, '') + suffix
    if (!RESERVED_SLUGS.has(candidate) && !taken.has(candidate)) return candidate
  }
  return base.slice(0, 59) + '-' + shortSlugHash(input + String(Date.now()))
}
