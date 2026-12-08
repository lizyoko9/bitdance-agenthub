import { STABLE_MEMORY_LIMITS } from '@/shared/stable-memory'

type StandingMemoryInstruction =
  | { kind: 'set'; label: string; content: string; excerpt: string }
  | { kind: 'forget'; label: string; excerpt: string }

const MAX_EXCERPT_BYTES = 4096
const TEMPORARY_OR_UNCERTAIN = /(?:这次|本次|这一轮|本轮|这回|仅限|临时|暂时|暂用|先用|先放|试试|示例|假设|可否|是否|是不是|\b(?:once|for now|this time|for this task|temporarily|hypothetical)\b)/iu
const CONDITIONAL_OR_NEGATIVE = /(?:如果|要是|前提是|不再|不用|不使用|不要|别用|\b(?:if|unless|maybe|do not|don't)\b)/iu
const CHINESE_STANDING = /^(?:请\s*)?(?:以后|今后|往后|从今以后|从现在起|此后)\s*(?:默认\s*)?(?:把\s*)?/u
const ENGLISH_STANDING = /^(?:from now on|going forward|henceforth)(?:\s*,\s*|\s+)/iu

function unwrap(value: string): string {
  const trimmed = value.trim()
  const quoted = /^(?:`([^`]+)`|「([^」]+)」|“([^”]+)”|"([^"]+)")$/u.exec(trimmed)
  return quoted?.slice(1).find(Boolean)?.trim() ?? trimmed
}

function trimLabel(value: string): string {
  return unwrap(value).normalize('NFC')
}

function isLabel(value: string): boolean {
  return value.length <= STABLE_MEMORY_LIMITS.labelChars
    && /^[\p{Letter}\p{Number}][\p{Letter}\p{Number}\p{Mark} _./-]*$/u.test(value)
}

function parseChineseAssignment(content: string): string[] | undefined {
  const explicit = /^(.+?)\s*(?:统一改为|改为|改成|默认为|固定为|设为|统一为)\s*(.+)$/u.exec(content)
  if (explicit) return explicit.slice(1)
  const followedBySpace = /^(.+?)\s*(?:都)?(?:使用|用|放到|放在)\s+(.+)$/u.exec(content)
  if (followedBySpace) return followedBySpace.slice(1)
  // A bare connector can also occur in an ordinary word. Unspaced assignments
  // use an identifiable value boundary such as a path, a quote, or a language.
  return /^(.+?)\s*(?:都)?(?:使用|用|放到|放在)(中文|英文|日文|法文|德文|[`「“"A-Za-z0-9/].*)$/u.exec(content)?.slice(1)
}

function parseEnglishAssignment(content: string): string[] | undefined {
  const use = /^use\s+(.+?)\s+for\s+(.+)$/iu.exec(content)
  if (use) return [use[2], use[1]]
  return /^(?:set|change)\s+(.+?)\s+to\s+(.+)$/iu.exec(content)?.slice(1)
    ?? /^(.+?)\s+(?:is now|should be|will be|is)\s+(.+)$/iu.exec(content)?.slice(1)
}

/** Accept whole-message standing instructions, with the verb stated by the user. */
export function parseStandingMemoryInstruction(message: string): StandingMemoryInstruction | undefined {
  const excerpt = message.trim()
  if (Buffer.byteLength(excerpt) > MAX_EXCERPT_BYTES || /[\u0000-\u001f\u007f]/u.test(excerpt)) return
  const text = excerpt.replace(/[。.]$/u, '').trim()
  if (TEMPORARY_OR_UNCERTAIN.test(text) || /[。；;！？!?]|(?:吗|么)$/u.test(text)) return

  const forget = /^(?:请\s*)?(?:忘记|忘掉|不再记住)\s*(.+)$/u.exec(text)
    ?? /^(?:please\s+)?forget\s+(.+)$/iu.exec(text)
  if (forget) {
    const label = trimLabel(forget[1])
    return isLabel(label) ? { kind: 'forget', label, excerpt } : undefined
  }
  if (CONDITIONAL_OR_NEGATIVE.test(text)) return

  const direct = /^(?:请\s*)?记住[，,：:]?\s*([^：:]+?)\s*[：:]\s*(.+)$/u.exec(text)?.slice(1)
  const assignment = direct ?? (
    CHINESE_STANDING.test(text) ? parseChineseAssignment(text.replace(CHINESE_STANDING, ''))
      : ENGLISH_STANDING.test(text) ? parseEnglishAssignment(text.replace(ENGLISH_STANDING, ''))
        : undefined
  )
  if (!assignment) return
  const label = trimLabel(assignment[0])
  const content = unwrap(assignment[1])
  if (!isLabel(label) || !content || content.length > STABLE_MEMORY_LIMITS.contentChars || /[，,]/u.test(content)) return
  return { kind: 'set', label, content, excerpt }
}
