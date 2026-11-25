import { closeSync, openSync, readFileSync, readSync } from 'node:fs'
import path from 'node:path'

import { and, eq } from 'drizzle-orm'
import { z } from 'zod'

import { db, schema } from '@/db/client'
import type { AttachmentRow } from '@/db/schema'
import { MAX_FILE_SIZE, getAttachmentAbsolutePath } from '@/server/attachment-service'
import { getWorkspaceForConversation } from '@/server/fs-service'

import { createTextPage, readScopedFile, textPageParameter, textPageSchema, type TextPageRequest } from './text-page'
import type { ToolDef } from './types'

const ArgsSchema = z.object({
  attachmentId: z.string().min(1),
  page: textPageSchema.optional(),
})

// 文本类附件直接读 utf-8；超过这个上限会截断（防 prompt 爆炸）
const MAX_TEXT_CHARS = 50_000
const PDF_HEADER = Buffer.from('%PDF-')

const TEXT_MIME_PREFIXES = ['text/']
const TEXT_MIME_FULL = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-yaml',
])

function isTextLike(mime: string): boolean {
  if (TEXT_MIME_FULL.has(mime)) return true
  return TEXT_MIME_PREFIXES.some((p) => mime.startsWith(p))
}

/**
 * read_attachment —— 读取「会话文件库」里的附件内容（与用户上传相关，不要和 read_artifact 混淆）。
 *
 * - id 以 `att_` 开头的是 attachment，必须用 read_attachment
 * - id 以 `art_` 开头的是 artifact（agent 自己产出的产物），用 read_artifact
 *
 * 文本类附件直接返回内容；PDF 懒解析成文本；图片附件提示走 multimodal channel；
 * 其他二进制（docx / zip 等）只返回元信息。
 */
export const readAttachmentTool: ToolDef = {
  name: 'read_attachment',
  description:
    "Read a user-uploaded attachment (id starts with 'att_'). Text files and extractable PDF text support optional UTF-8 pages of at most 16 KiB. To continue with the same attachmentId, use nextOffsetBytes as offsetBytes and sha256 as expectedSha256. A null nextOffsetBytes marks the end. Images and other binary formats return metadata. Use read_artifact for 'art_' ids.",
  parameters: {
    type: 'object',
    required: ['attachmentId'],
    properties: {
      attachmentId: {
        type: 'string',
        description: 'Attachment id, format att_xxx (NOT an artifact id)',
      },
      page: textPageParameter,
    },
  },
  async handler(args, ctx) {
    const parsed = ArgsSchema.safeParse(args)
    if (!parsed.success) {
      return { ok: false, error: `Invalid args: ${parsed.error.message}` }
    }

    const { attachmentId, page } = parsed.data
    const signal = ctx.abortSignal
    if (signal.aborted) return { ok: false, error: 'Attachment read cancelled' }

    // 防误用：如果传入的明显是 artifact id，给出更友好的提示
    if (attachmentId.startsWith('art_')) {
      return {
        ok: false,
        error: `'${attachmentId}' is an artifact id (art_*), not an attachment. Use read_artifact instead.`,
      }
    }

    const row = await db.query.attachments.findFirst({
      where: and(
        eq(schema.attachments.id, attachmentId),
        eq(schema.attachments.conversationId, ctx.conversationId),
      ),
    })
    if (signal.aborted) return { ok: false, error: 'Attachment read cancelled' }
    if (!row) {
      return {
        ok: false,
        error: `Attachment not found in this conversation: ${attachmentId}`,
      }
    }

    const meta = {
      id: row.id,
      fileName: row.fileName,
      size: row.size,
      mimeType: row.mimeType,
      kind: row.kind,
    }

    if (page || ctx.textPagingEnabled === true) {
      try {
        const workspace = await getWorkspaceForConversation(ctx.conversationId)
        signal.throwIfAborted()
        if (!workspace) return { ok: false, error: 'Workspace not found' }
        const text = await readPagedAttachmentText(row, workspace.rootPath, page, signal)
        signal.throwIfAborted()
        if (text) return { ok: true, value: { ...meta, ...text } }
        if (page) return { ok: false, error: 'Text paging is only available for text files and PDFs' }
      } catch (err) {
        if (signal.aborted) return { ok: false, error: 'Attachment read cancelled' }
        const error = err instanceof Error ? err.message : String(err)
        return { ok: false, error }
      }
    } else {
      const absPath = await getAttachmentAbsolutePath(attachmentId)
      if (signal.aborted) return { ok: false, error: 'Attachment read cancelled' }
      if (!absPath) return { ok: false, error: 'Attachment file missing on disk' }

      if (hasPdfMetadata(row) || hasPdfFileHeader(absPath)) {
        try {
          const { text, ...extracted } = await extractPdfText(readFileSync(absPath), signal)
          return { ok: true, value: { ...meta, ...truncateText(text), ...extracted } }
        } catch (err) {
          const error = signal.aborted ? 'PDF extraction aborted'
            : `Failed to extract PDF text: ${err instanceof Error ? err.message : String(err)}`
          return { ok: false, error }
        }
      }

      if (isTextLike(row.mimeType)) {
        try {
          const raw = readFileSync(absPath, 'utf8')
          return { ok: true, value: { ...meta, ...truncateText(raw) } }
        } catch (err) {
          return {
            ok: false,
            error: `Failed to read text file: ${err instanceof Error ? err.message : String(err)}`,
          }
        }
      }
    }

    if (row.kind === 'image') {
      return {
        ok: true,
        value: {
          ...meta,
          note: 'Image bytes are delivered through the multimodal user message (if the agent supports vision). You should already see this image in the conversation content blocks.',
        },
      }
    }

    // 其他二进制（Office / 压缩等）
    return {
      ok: true,
      value: {
        ...meta,
        note: `This is a ${row.mimeType} binary file. AgentHub does not yet extract text from this format; only metadata is available. Ask the user for a text version if you need to inspect content.`,
      },
    }
  },
}

function hasPdfMetadata(row: AttachmentRow): boolean {
  return row.mimeType === 'application/pdf' || path.extname(row.fileName).toLowerCase() === '.pdf'
}

function hasPdfFileHeader(absPath: string): boolean {
  const fd = openSync(absPath, 'r')
  try {
    const header = Buffer.alloc(PDF_HEADER.length)
    const bytesRead = readSync(fd, header, 0, header.length, 0)
    return bytesRead === header.length && header.toString('ascii') === '%PDF-'
  } catch {
    return false
  } finally {
    closeSync(fd)
  }
}

async function readPagedAttachmentText(
  row: AttachmentRow,
  root: string,
  request: TextPageRequest | undefined,
  signal: AbortSignal,
) {
  const attachmentPath = path.resolve(root, row.filePath)
  const declaredPdf = hasPdfMetadata(row)
  const textLike = isTextLike(row.mimeType)
  const prefixBytes = declaredPdf || textLike ? undefined : PDF_HEADER.length
  const { bytes } = await readScopedFile(attachmentPath, root, MAX_FILE_SIZE, signal, prefixBytes)
  if (declaredPdf || bytes.subarray(0, PDF_HEADER.length).equals(PDF_HEADER)) {
    const pdfBytes = prefixBytes === undefined ? bytes
      : (await readScopedFile(attachmentPath, root, MAX_FILE_SIZE, signal)).bytes
    const { text, ...pdf } = await extractPdfText(pdfBytes, signal)
    const page = createTextPage(text, request, signal)
    return { ...pdf, ...(page ? { page } : truncateText(text)) }
  }
  if (textLike) {
    const text = bytes.toString('utf8')
    const page = createTextPage(text, request, signal)
    return page ? { page } : truncateText(text)
  }
  return undefined
}

function truncateText(raw: string): { content: string; truncated: boolean } {
  const truncated = raw.length > MAX_TEXT_CHARS
  const content = truncated
    ? raw.slice(0, MAX_TEXT_CHARS) + `\n\n[TRUNCATED at ${MAX_TEXT_CHARS} chars]`
    : raw
  return { content, truncated }
}

async function extractPdfText(bytes: Buffer, signal: AbortSignal): Promise<{
  text: string
  pageCount: number
  note?: string
}> {
  signal.throwIfAborted()
  const { PDFParse } = await import('pdf-parse')
  signal.throwIfAborted()
  const parser = new PDFParse({ data: bytes })
  let stopExtraction: (() => void) | undefined
  let earlyDestroy: Promise<void> | undefined
  const cancellation = new Promise<never>((_, reject) => {
    stopExtraction = () => {
      earlyDestroy = parser.destroy().catch(() => undefined)
      reject(signal.reason)
    }
    signal.addEventListener('abort', stopExtraction, { once: true })
  })
  const extracting = parser.getText().finally(async () => {
    // Before load completes an early destroy may have no document to dispose.
    await earlyDestroy
    await parser.destroy().catch(() => undefined)
  })
  try {
    const result = await Promise.race([extracting, cancellation])
    signal.throwIfAborted()
    const text = result.text.trim()
    return {
      text,
      pageCount: result.total,
      ...(text
        ? {}
        : {
            note: 'No extractable text was found in this PDF. It may be scanned or image-only; OCR is required to inspect its content.',
          }),
    }
  } finally {
    if (stopExtraction) signal.removeEventListener('abort', stopExtraction)
  }
}
