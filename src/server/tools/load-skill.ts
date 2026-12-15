import { eq } from 'drizzle-orm'
import { z } from 'zod'

import { db, schema } from '@/db/client'
import { readSkillSection } from '@/server/skill-sections'
import { resolveEffectiveSkills } from '@/server/skill-service'

import type { ToolDef } from './types'

export const LOAD_SKILL_TOOL_NAME = 'load_skill'

const ArgsSchema = z.object({ skillId: z.string().min(1), section: z.string().min(1).max(64).optional() })

/**
 * 渐进披露：按需加载当前 Agent 已装备 Skill 的目录、单节或全文。
 * **作用域严格限定**：只能加载该 Agent 的**有效 Skill 集**（自选 ∪ 公共池）内的 skill；
 * 集合之外的 id 一律拒绝（防模型传任意 id 越权读其它 Skill）。
 * 见 design「知识检索工具严格作用域」同款原则。
 */
export const loadSkillTool: ToolDef = {
  name: LOAD_SKILL_TOOL_NAME,
  description:
    '仅加载 Skills catalog 中的 skillId。长方法先用 section="index" 取导言和目录，再传回选中条目的 section 读取原文。需要全文或目录不完整时省略 section。',
  parameters: {
    type: 'object',
    properties: {
      skillId: {
        type: 'string',
        description: '要加载的 Skill id（来自 Skills catalog 条目前的 `id`）',
      },
      section: {
        type: 'string',
        minLength: 1,
        maxLength: 64,
        description: '传 index 获取导言和二级标题目录，或原样传入目录返回的 section 标识。省略返回全文。',
      },
    },
    required: ['skillId'],
  },
  async handler(args, ctx) {
    const parsed = ArgsSchema.safeParse(args)
    if (!parsed.success) {
      return { ok: false, error: `Invalid args: ${parsed.error.message}` }
    }
    const { skillId, section } = parsed.data

    const agent = await db.query.agents.findFirst({ where: eq(schema.agents.id, ctx.agentId) })
    const effective = await resolveEffectiveSkills({ skillIds: agent?.skillIds ?? [] })
    const skill = effective.find((row) => row.id === skillId)
    if (!skill) {
      return { ok: false, error: `Skill 未绑定到当前 Agent 或不存在/已停用，拒绝加载: ${skillId}` }
    }
    const part = section === undefined ? { instruction: skill.instruction } : readSkillSection(skill, section)
    if (!part) return { ok: false, error: 'Skill 小节不存在或版本已变更，请用 section="index" 重新获取目录。' }
    return { ok: true, value: { id: skill.id, name: skill.name, description: skill.description, ...part } }
  },
}
