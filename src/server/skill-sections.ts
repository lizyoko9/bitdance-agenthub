import { createHash } from 'node:crypto'

import type { SkillRow } from '@/db/schema'

const MAX_SECTIONS = 32
const MAX_INTRO = 1024
const MAX_HEADING = 80

interface Section {
  section: string
  heading: string
  start: number
  end: number
}

export function readSkillSection(skill: Pick<SkillRow, 'id' | 'instruction' | 'updatedAt'>, selector: string) {
  const { instruction } = skill
  // A timestamp alone can miss two edits within the same millisecond.
  const version = createHash('sha256').update(JSON.stringify([skill.id, skill.updatedAt, instruction]))
    .digest('hex').slice(0, 16)
  const sections: Section[] = []
  let count = 0
  let active: Section | undefined
  let fence: string | undefined
  for (const line of instruction.matchAll(/^([^\r\n]*)(?:\r\n?|\n|$)/gmu)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line[1])
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = undefined
      continue
    }
    if (marker) {
      fence = marker[1]
      continue
    }
    const title = /^ {0,3}(#{1,2})(?:[ \t]+(.*)|$)/u.exec(line[1])
    if (!title) continue
    if (active) active.end = line.index
    active = undefined
    if (title[1] !== '##') continue
    count++
    if (count > MAX_SECTIONS) continue
    const heading = Array.from((title[2] ?? '').trimEnd().replace(/(?:^|[ \t])#+$/u, '').trim())
    active = {
      section: `s${count}-${version}`,
      heading: heading.length > MAX_HEADING ? heading.slice(0, MAX_HEADING - 1).join('') + '…' : heading.join(''),
      start: line.index,
      end: instruction.length,
    }
    sections.push(active)
  }

  if (selector === 'index') {
    const intro = Array.from(instruction.slice(0, sections[0]?.start))
    return {
      section: selector,
      instruction: intro.slice(0, MAX_INTRO).join(''),
      introTruncated: intro.length > MAX_INTRO,
      sections: sections.map(({ section, heading }) => ({ section, heading })),
      omittedSections: count - sections.length,
    }
  }
  const selected = sections.find(item => item.section === selector)
  if (!selected) return
  return { section: selector, instruction: instruction.slice(selected.start, selected.end) }
}
