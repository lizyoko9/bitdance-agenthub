import { MAX_DELIVERY_INPUTS } from '@/server/delivery-validation-engine'
import { isDeliverySnapshotPath } from '@/server/delivery-validation-snapshot'
import type { FileDeliveryTarget } from '@/shared/file-delivery-check'

type JsonFieldType = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null'
type JsonScalar = string | number | boolean | null
type NamedRequirement = { requirement: string; path: string }

export type FileDeliveryRequirement =
  | (NamedRequirement & { kind: 'field'; field: string })
  | (NamedRequirement & { kind: 'type'; field: string; valueType: JsonFieldType })
  | (NamedRequirement & { kind: 'value'; field: string; value: JsonScalar })
  | (NamedRequirement & { kind: 'heading'; heading: string; level?: number })
  | { kind: 'unsupported'; requirement: string; path?: string; reason: string }

export interface FileDeliveryPlan {
  intent: 'create' | 'update' | 'verify'
  targets: readonly FileDeliveryTarget[]
  requirements: readonly FileDeliveryRequirement[]
}

export interface DeliverySource {
  origin: 'user' | 'agent'
  sourcePath?: string
}

const MAX_REQUEST_LENGTH = 8192
const MAX_REQUIREMENTS = 32
const MAX_LABEL_LENGTH = 180
const MAX_QUOTE_LENGTH = 240
const TARGET_PREFIXES = [
  { intent: 'update', pattern: /^(?:(?:请(?:帮我)?|帮我|麻烦(?:你)?)\s*)?(?:更新|修改|修订|编辑|改写|重写|重新生成)\s*/u },
  { intent: 'update', pattern: /^(?:(?:请(?:帮我)?|帮我)\s*)?(?:把|将)\s*/u, afterPath: /^\s*(?:更新|修改|修订|重写)(?:一下)?(?=$|\s|[，,。；：！])/u },
  { intent: 'verify', pattern: /^(?:(?:请(?:帮我)?|帮我|麻烦(?:你)?)\s*)?(?:检查|校验|验证|复验|核对|复核)(?:一下)?\s*/u },
  { intent: 'create', pattern: /^(?:(?:请(?:帮我)?|帮我|麻烦(?:你)?)\s*)?(?:(?:最终|最后)\s*)?(?:生成|新建|创建|交付|产出|写入|写到|保存(?:到|为)|输出(?:到|为))\s*(?:文件(?=\s|[:：`'"“])\s*)?[:：]?\s*/u },
  { intent: 'create', pattern: /^(?:(?:请(?:帮我)?|帮我|麻烦(?:你)?)\s*)?(?:把|将)\s*([^，,。！？；\r\n]{1,80}?)\s*(?:并)?(?:保存(?:到|为)|写入|写到|输出(?:到|为)|交付为)\s*/u },
  { intent: 'create', pattern: /^(?:(?:请(?:帮我)?|帮我|麻烦(?:你)?)\s*)?((?:生成|创建|制作|撰写|整理|编写)[^，,。！？；\r\n]{1,80}?)[，,]?\s*(?:并)?(?:保存(?:到|为)|写入|写到|输出(?:到|为)|交付为)\s*/u },
  { intent: 'update', pattern: /^(?:please\s+)?(?:update|modify|edit|revise|rewrite|regenerate)\s+/iu },
  { intent: 'verify', pattern: /^(?:please\s+)?(?:verify|validate|check|inspect)\s+/iu },
  { intent: 'create', pattern: /^(?:please\s+)?(?:create|generate|deliver|produce|write(?:\s+to)?|(?:save|output)\s+(?:to|as))\s+(?:(?:a|the)\s+file\s+(?:(?:named|called)\s+)?)?/iu },
  { intent: 'create', pattern: /^(?:please\s+)?(?:save|write|export|output)\s+([^,;?!\r\n]{1,80}?)\s+(?:to|as)\s+/iu },
] as const

const genericDestinationSubject = /^(?:(?:该|这份|这个)?(?:结果|输出)|(?:(?:the|this)\s+)?(?:result|output)|it)$/iu
const quotedPath = /^(?:`[^`\r\n]+`|"[^"\r\n]+"|'[^'\r\n]+'|“[^”\r\n]+”)/u
const barePath = /^[\p{L}\p{M}\p{N}_.+\/\\-]+?\.(?:json|markdown|md|txt)(?=$|[\s、，。；：！？,;:!?和及与或]|(?:是否|还是|中|里|的)|\.(?:\s|$))/iu
const listSeparator = /^\s*(?:、|和|及|与|and\b)\s*/iu
const nextClause = /^(?:$|[，。；：！？,;:!?]|\.(?:\s|$))/u
const verifyClause = /^(?:是否\s*|有没有\s*|包含\s*|含有\s*|(?:has|contains|includes)\s+)/iu
const directiveClause = /^(?:要求\s*[:：]|使用|用(?:本|上|新|当前)|并(?:且|使用|包含)|(?:with|using|so that)\s+)/iu
const chatOnly = /(?:只(?:需|要)?在(?:对话|聊天)|(?:不需要?|不要|不用|无需)\s*(?:生成|保存|写入|创建)(?:任何)?文件|only in (?:the )?chat|without (?:creating|writing|saving) (?:a |the )?file)/iu
const ambiguousChoice = /^\s*(?:[，,]\s*)?(?:或者?|还是|任选|or\b)/iu
const quotedContent = /^(`([^`\r\n]+)`|"((?:[^"\\\r\n]|\\.)*)"|'([^'\r\n]*)'|“([^”\r\n]*)”|「([^」\r\n]*)」)$/u
const clauseBoundaries = /`[^`\r\n]*`|"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*'|“[^”\r\n]*”|「[^」\r\n]*」|[，,。；;！？!?\r\n]+|\.(?=\s|$)|\s+\b(?:and|but)\b\s+|\s*(?:并且|而且|以及|且)\s*/giu
const jsonTypes: Readonly<Record<string, JsonFieldType>> = {
  object: 'object', 对象: 'object',
  array: 'array', 数组: 'array',
  string: 'string', 字符串: 'string',
  number: 'number', 数值: 'number', 数字: 'number',
  boolean: 'boolean', 布尔: 'boolean', 布尔值: 'boolean',
  null: 'null', 空值: 'null',
}
const typeAssertion = /^(?:字段\s*)?(.+?)\s*(?:必须|应当|应该|应|须)\s*(?:是|为|属于)\s*(?:一个)?\s*(对象|数组|字符串|数值|数字|布尔值?|空值|null)$/iu
const englishTypeAssertion = /^(?:(?:the\s+)?(?:JSON\s+)?field\s+)?(.+?)\s+(?:must\s+be|is|should\s+be)\s+(?:an?\s+)?(object|array|string|number|boolean|null)$/iu
const valueAssertion = /^(?:字段\s*)?(.+?)\s*(?:必须|应当|应该|应|须)\s*(?:等于|为)\s*(.+)$/u
const englishValueAssertion = /^(?:(?:the\s+)?(?:JSON\s+)?field\s+)?(.+?)\s+(?:must\s+equal|should\s+equal|equals)\s+(.+)$/iu
const presenceAssertions = [
  /^(?:(?:必须|应当|应|需|请)\s*)?(?:包含|包括|含有|有)\s*(?:JSON\s*)?字段\s*[:：]?\s*(.+)$/iu,
  /^(?:(?:必须|应当|应|需|请)\s*)?(?:包含|包括|含有|有)\s*(.+?)\s*字段$/u,
  /^(?:字段\s*)?(.+?)\s*(?:必须|应当|应|须)\s*存在$/u,
  /^(?:(?:must|should)\s+)?(?:contain|include|have|contains|includes|has)\s+(?:the\s+)?(?:JSON\s+)?(?:field|key)\s+(.+)$/iu,
  /^(?:(?:the\s+)?(?:JSON\s+)?(?:field|key)\s+)?(.+?)\s+(?:must|should)\s+exist$/iu,
]
const headingAssertions = [
  /^(?:(?:必须|应当|应|需|请)\s*)?(?:包含|包括|含有|有)\s*(?:Markdown\s*)?(?:标题|小节标题)\s*[:：]?\s*(.+)$/iu,
  /^(?:(?:must|should)\s+)?(?:contain|include|have|contains|includes|has)\s+(?:the\s+)?(?:Markdown\s+)?heading\s+(.+)$/iu,
]

function readTarget(text: string): { target: FileDeliveryTarget; rest: string } | null {
  const quoted = quotedPath.exec(text)?.[0]
  const token = quoted ?? barePath.exec(text)?.[0]
  if (!token) return null
  const relative = (quoted ? token.slice(1, -1) : token).replace(/\\/g, '/').replace(/^\.\//u, '')
  const extension = /\.(json|markdown|md|txt)$/iu.exec(relative)?.[1].toLowerCase()
  if (!extension || !isDeliverySnapshotPath(relative)) return null
  const format = extension === 'json' ? 'json' : extension === 'txt' ? 'text' : 'markdown'
  return { target: { path: relative, format }, rest: text.slice(token.length) }
}

function readTargetList(text: string): { targets: FileDeliveryTarget[]; rest: string } | undefined {
  let parsed = readTarget(text)
  let count = 0
  const targets = new Map<string, FileDeliveryTarget>()
  while (parsed) {
    if (++count > MAX_DELIVERY_INPUTS || ambiguousChoice.test(parsed.rest)) return
    targets.set(parsed.target.path, parsed.target)
    const separator = listSeparator.exec(parsed.rest)
    if (!separator) return { targets: [...targets.values()], rest: parsed.rest.trimStart() }
    parsed = readTarget(parsed.rest.slice(separator[0].length))
  }
}

function splitClauses(text: string): string[] {
  const clauses: string[] = []
  let start = 0
  for (const token of text.matchAll(clauseBoundaries)) {
    if (/^[`"'“「]/u.test(token[0])) continue
    const clause = text.slice(start, token.index).trim()
    if (clause) clauses.push(clause)
    start = token.index + token[0].length
  }
  const last = text.slice(start).trim()
  if (last) clauses.push(last)
  return clauses
}

function unquote(text: string): string {
  const match = quotedContent.exec(text.trim())
  if (!match) return text.trim()
  if (match[3] !== undefined) {
    try { return JSON.parse(match[1]) as string } catch { return text.trim() }
  }
  return match[2] ?? match[4] ?? match[5] ?? match[6]
}

function fieldName(text: string): string | undefined {
  const value = unquote(text)
  return /^[\p{L}\p{M}\p{N}_$-]{1,128}$/u.test(value) ? value : undefined
}

function literalScalar(text: string): JsonScalar | undefined {
  const value = text.trim()
  const quoted = quotedContent.exec(value)
  if (quoted && quoted[2] === undefined) {
    const literal = unquote(value)
    return literal !== value && literal.length <= MAX_LABEL_LENGTH ? literal : undefined
  }
  const token = quoted?.[2] ?? value
  if (/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?)$/iu.test(token)) {
    try {
      const scalar = JSON.parse(token) as Exclude<JsonScalar, string>
      return typeof scalar !== 'number' || Number.isFinite(scalar) ? scalar : undefined
    } catch { return }
  }
  if (token.length > MAX_LABEL_LENGTH) return
  if (quoted || /^[A-Za-z0-9][A-Za-z0-9_.:/@%+\-]*$/u.test(token)) return token
}

function checkNamedRequirement(
  clause: string,
  target: FileDeliveryTarget,
  requirement: string,
): FileDeliveryRequirement | undefined {
  const named = { path: target.path, requirement }
  if (target.format === 'json') {
    const type = typeAssertion.exec(clause) ?? englishTypeAssertion.exec(clause)
    const field = type && fieldName(type[1])
    if (field && type) return { ...named, kind: 'type', field, valueType: jsonTypes[type[2].toLowerCase()] }
    const equality = valueAssertion.exec(clause) ?? englishValueAssertion.exec(clause)
    if (equality) {
      const field = fieldName(equality[1])
      const value = literalScalar(equality[2])
      if (field && value !== undefined) return { ...named, kind: 'value', field, value }
      return
    }
    for (const pattern of presenceAssertions) {
      const match = pattern.exec(clause)
      const name = match && fieldName(match[1])
      if (name) return { ...named, kind: 'field', field: name }
    }
  }
  if (target.format === 'markdown') {
    for (const pattern of headingAssertions) {
      const match = pattern.exec(clause)
      if (!match) continue
      const text = unquote(match[1])
      const atx = /^(#{1,6})\s+(.+)$/u.exec(text)
      const heading = atx?.[2] ?? text
      if (!heading || heading.length > MAX_LABEL_LENGTH || /[\r\n]/u.test(heading)) return
      if (!quotedContent.test(match[1]) && !/^[\p{L}\p{M}\p{N}_-]+$/u.test(heading)) return
      return { ...named, kind: 'heading', heading, ...(atx ? { level: atx[1].length } : {}) }
    }
  }
}

/** A source heading is actionable only when the cited clause assigns it to this deliverable. */
export function supportsDeliveryHeading(
  quote: string, targets: readonly FileDeliveryTarget[], path: string, heading: string, level?: number,
): boolean {
  const markdown = targets.filter(target => target.format === 'markdown')
  for (const sentence of quote.split(/[。；;！？!?]|\.(?=\s|$)/u)) {
    let clause = sentence.trim().replace(/^[-*+]\s+/u, '')
    const named = readTarget(clause)
    if (named ? named.target.path !== path : markdown.length !== 1) continue
    if (named) clause = named.rest.replace(/^\s*(?:[:：]|中(?:的)?|里(?:的)?|的)?\s*/u, '')
    if (clause.length > MAX_QUOTE_LENGTH) continue
    const explicit = checkNamedRequirement(clause, { path, format: 'markdown' }, clause)
    if (explicit?.kind === 'heading' && explicit.heading === heading && explicit.level === level) return true
    if (level !== undefined) continue
    const section = /^(?:必须|应当|应|须|请)?在\s*(.+?)\s*(?:小节|章节)(?:中|下)?\s*(?:列出|列明|写明|记录|说明|包含|展示|汇总|给出)/u.exec(clause)
      ?? /^(?:must|should)\s+(?:include|contain|have)\s+(?:the\s+|a\s+)?(.+?)\s+(?:section|heading)$/iu.exec(clause)
    if (section && unquote(section[1]) === heading) return true
  }
  return false
}

function readRequirements(text: string, targets: readonly FileDeliveryTarget[], subject?: string): FileDeliveryRequirement[] {
  const clauses = splitClauses(text)
  const requirements: FileDeliveryRequirement[] = []
  if (subject && !genericDestinationSubject.test(subject)) {
    requirements.push({
      kind: 'unsupported',
      requirement: subject.slice(0, MAX_QUOTE_LENGTH),
      path: targets.length === 1 ? targets[0].path : undefined,
      reason: '文件路径前的内容要求没有可用的确定性检查。',
    })
  }
  for (const requirement of clauses) {
    let clause = requirement.replace(/^\s*[:：]?\s*(?:[-*+]\s+)?(?:并\s*)?(?:(?:具体)?要求\s*[:：]\s*)?/u, '').trim()
    if (!clause || /^(?:具体)?要求$/u.test(clause)) continue
    if (requirements.length >= MAX_REQUIREMENTS - 1) {
      requirements.push({ kind: 'unsupported', requirement: requirement.slice(0, MAX_QUOTE_LENGTH), reason: '还有要求超出可检查条数。' })
      break
    }
    const qualifier = readTarget(clause)
    const hasPath = qualifier && /^(?:\s*[:：中里的]|\s+)/u.test(qualifier.rest)
    const target = hasPath ? targets.find((item) => item.path === qualifier.target.path)
      : targets.length === 1 ? targets[0] : undefined
    if (hasPath) clause = qualifier.rest.replace(/^\s*(?:[:：]|中(?:的)?|里(?:的)?|的)?\s*/u, '')
    clause = clause.replace(/^\s*(?:(?:具体)?要求\s*[:：]\s*|是否\s*|有没有\s*)/u, '').trim()

    const quote = requirement.slice(0, MAX_QUOTE_LENGTH)
    const parsed = target && requirement.length <= MAX_QUOTE_LENGTH && checkNamedRequirement(clause, target, quote)
    requirements.push(parsed || {
      kind: 'unsupported',
      requirement: quote,
      path: target?.path,
      reason: target ? '此项要求没有可用的确定性检查。' : '无法把此项要求唯一关联到交付文件。',
    })
  }
  return requirements
}

/** Freeze only a direct request for named workspace files. Other clauses never supply additional targets. */
export function selectFileDeliveryPlan(text: string): FileDeliveryPlan | undefined {
  if (text.length > MAX_REQUEST_LENGTH || chatOnly.test(text)) return
  const firstLine = text.split(/\r?\n/u).find((line) => line.trim().length > 0)
  if (!firstLine || /^(?: {4}| *\t)/u.test(firstLine)) return
  const directive = firstLine.trimStart()
  for (const prefix of TARGET_PREFIXES) {
    const match = prefix.pattern.exec(directive)
    if (!match || (prefix.intent !== 'verify' && /[?？]$/u.test(directive.trimEnd()))) continue
    const parsed = readTargetList(directive.slice(match[0].length))
    if (!parsed) continue
    const afterPath = 'afterPath' in prefix ? prefix.afterPath.exec(parsed.rest) : undefined
    if ('afterPath' in prefix && !afterPath) continue
    const rest = afterPath ? parsed.rest.slice(afterPath[0].length).trimStart() : parsed.rest
    if (!nextClause.test(rest) && !directiveClause.test(rest) && !(prefix.intent === 'verify' && verifyClause.test(rest))) continue
    const later = text.slice(text.indexOf(firstLine) + firstLine.length)
    return {
      intent: prefix.intent,
      targets: parsed.targets,
      requirements: readRequirements(rest + later, parsed.targets, match[1]?.trim()),
    }
  }
}

export function selectFileDeliveryTargets(text: string): readonly FileDeliveryTarget[] {
  return selectFileDeliveryPlan(text)?.targets ?? []
}

const sourcePrefix = /^(?:(?:请(?:帮我)?\s*)?(?:根据|依据|按照?|参考)\s*|(?:please\s+)?(?:based on|according to)\s+)/iu
const sourceRead = /^(?:请)?先(?:阅读|读取|查看)(?:工作区中?的?)?\s*/u
const sourceQualifier = /^\s*(?:中?的?(?:交付)?(?:要求|规则|记录|说明|数据))?\s*[，,]?\s*/u
const codeBlock = /(?:^|\n)(?: {4}| *\t| *(?:\x60{3,}|~{3,}))/u

function readSourceClause(text: string) {
  const prefix = sourcePrefix.exec(text) ?? sourceRead.exec(text)
  if (!prefix) return
  const list = readTargetList(text.slice(prefix[0].length))
  if (!list || list.targets.some(target => target.format === 'json')) return
  let rest = list.rest.replace(sourceQualifier, '')
  if (sourceRead.test(text)) {
    const follow = /^(?:并)?(?:根据|依据|按照?)其中/u.exec(rest)
    if (!follow) return
    rest = rest.slice(follow[0].length).replace(sourceQualifier, '')
  } else if (rest && !/^(?:[。；;]|请|更新|生成|创建|修改|输出|交付|写入|检查|核对|验证|执行|完成|写文件|(?:update|modify|write|create|generate|verify|check)\b)/iu.test(rest)) return
  return { paths: list.targets.map(item => item.path), rest }
}

// Interpret the source directive only at the ordinary chat boundary, never for formal or isolated tasks.
export function selectOrdinaryDelivery(text: string, systemPrompt: string): {
  plan: FileDeliveryPlan
  directPlan?: FileDeliveryPlan
  source?: DeliverySource
} | undefined {
  if (text.length > MAX_REQUEST_LENGTH || chatOnly.test(text)) return
  const directPlan = selectFileDeliveryPlan(text)
  const first = codeBlock.test(text) ? undefined : readSourceClause(text.trimStart())
  const plan = directPlan ?? (first && selectFileDeliveryPlan(first.rest))
  if (!plan) return
  const sources = new Set<string>()
  let origin: DeliverySource['origin'] = 'agent'
  for (const [kind, instructions] of [['user', text], ['agent', systemPrompt]] as const) {
    if (codeBlock.test(instructions)) continue
    for (const clause of instructions.split(/[。；;\r\n]/u)) {
      const parsed = readSourceClause(clause.trim())
      if (!parsed) continue
      if (kind === 'user') origin = 'user'
      for (const file of parsed.paths) sources.add(file)
    }
  }
  if (!sources.size) return directPlan && { plan: directPlan, directPlan }
  const [file] = sources
  const eligible = sources.size === 1 && !plan.targets.some(target => target.path.toLowerCase() === file.toLowerCase())
  return { plan, directPlan, source: { origin, sourcePath: eligible ? file : undefined } }
}
