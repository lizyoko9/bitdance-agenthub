import { z } from 'zod'

import { MAX_READ_BYTES, getWorkspaceForConversation, readFileInWorkspace } from '@/server/fs-service'
import { assertPathWithinWorkspace, getEffectiveCwd } from '@/server/workspace-utils'

import { createTextPage, readScopedFile, textPageParameter, textPageSchema } from './text-page'
import type { ToolDef } from './types'

const ArgsSchema = z.object({
  path: z.string().min(1),
  page: textPageSchema.optional(),
})

/**
 * fs_read —— 读 workspace 内的文本文件。
 *
 * 路径可以是相对（基于 workspace effective cwd）或绝对，但 resolve 后必须落在
 * effective cwd 子树内，否则拒绝。
 */
export const fsReadTool: ToolDef = {
  name: 'fs_read',
  description:
    'Read a text file (up to 1 MiB) inside the workspace. Relative paths start at the workspace root. An unpaged result contains up to 50,000 characters. Each page contains at most 16 KiB of UTF-8 text. To continue with the same path, use nextOffsetBytes as offsetBytes and sha256 as expectedSha256. A null nextOffsetBytes marks the end.',
  parameters: {
    type: 'object',
    required: ['path'],
    properties: {
      path: {
        type: 'string',
        description: 'File path. Relative paths resolve from the workspace root.',
      },
      page: textPageParameter,
    },
  },
  async handler(args, ctx) {
    const parsed = ArgsSchema.safeParse(args)
    if (!parsed.success) {
      return { ok: false, error: `Invalid args: ${parsed.error.message}` }
    }

    try {
      const { path, page } = parsed.data
      const signal = ctx.abortSignal
      signal.throwIfAborted()
      const workspace = await getWorkspaceForConversation(ctx.conversationId)
      signal.throwIfAborted()
      if (!workspace) return { ok: false, error: 'Workspace not found' }

      if (!page && ctx.textPagingEnabled !== true) {
        return { ok: true, value: readFileInWorkspace(workspace, path) }
      }
      const absolutePath = assertPathWithinWorkspace(workspace, path)
      const cwd = getEffectiveCwd(workspace)
      const { bytes, size } = await readScopedFile(absolutePath, cwd, MAX_READ_BYTES, signal)
      const content = bytes.toString('utf8')
      const result = createTextPage(content, page, signal)
      const meta = { path, absolutePath, cwd, size }
      return { ok: true, value: result ? { ...meta, page: result } : { ...meta, content, truncated: false } }
    } catch (err) {
      if (ctx.abortSignal.aborted) return { ok: false, error: 'Workspace file read cancelled' }
      const error = err instanceof Error ? err.message : String(err)
      return { ok: false, error }
    }
  },
}
