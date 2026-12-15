import { expect, it } from 'vitest'

import { readSkillSection } from './skill-sections'

const skill = { id: 'method', updatedAt: 1, instruction: '' }

function indexFor(instruction: string) {
  const index = readSkillSection({ ...skill, instruction }, 'index')
  if (!index?.sections) throw new Error('Missing Skill section index')
  return index
}

it('lists real second-level headings and returns only the requested section including subheadings', () => {
  const intro = '# Title\r\nRead first\r\n````md\r\n## Sample\r\n```\r\n## Still fenced\r\n````\r\n'
  const first = '## 方法 ##\r\nFirst\r\n### Details\r\n~~~js\r\n## Fake\r\n~~~\r\n'
  const second = '  ## 方法\r\nSecond\r\n'
  const instruction = intro + first + second + '# Next chapter\r\nOther contents'
  const index = indexFor(instruction)
  expect(index.instruction).toBe(intro)
  expect(index.sections.map(item => item.heading)).toEqual(['方法', '方法'])
  const [a, b] = index.sections.map(item => item.section)
  expect(a).not.toBe(b)
  expect(readSkillSection({ ...skill, instruction }, a)).toEqual({ section: a, instruction: first })
  expect(readSkillSection({ ...skill, instruction }, b)).toEqual({ section: b, instruction: second })
})

it('refuses stale and foreign IDs, including when edits share a timestamp', () => {
  const instruction = '## Title\nBody'
  const key = indexFor(instruction).sections[0].section
  expect(readSkillSection({ ...skill, instruction, id: 'different' }, key)).toBeUndefined()
  expect(readSkillSection({ ...skill, instruction: instruction + ' changed' }, key)).toBeUndefined()
  expect(readSkillSection({ ...skill, instruction }, '../Title')).toBeUndefined()
})

it('bounds the index, handles methods without headings and retains the exact last indexed section', () => {
  const intro = '📖'.repeat(1080)
  expect(indexFor(intro)).toMatchObject({
    instruction: '📖'.repeat(1024), introTruncated: true, sections: [], omittedSections: 0,
  })
  const items = Array.from({ length: 34 }, (_, i) => `## ${'火'.repeat(99)}\nItem ${i}\n`)
  const instruction = intro + '\n' + items.join('')
  const index = indexFor(instruction)
  expect(index.sections).toHaveLength(32)
  expect(index.omittedSections).toBe(2)
  expect(index.sections[0].heading).toBe('火'.repeat(79) + '…')
  expect(readSkillSection({ ...skill, instruction }, index.sections[31].section)?.instruction).toBe(items[31])
})
