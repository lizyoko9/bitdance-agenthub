import { readFileSync } from 'node:fs'

import OpenAI from 'openai'
import type { ChatCompletionCreateParamsStreaming } from 'openai/resources/chat/completions'

import { newMessageId } from '@/server/ids'
import { isDispatchConversationTool, isIsolatedWorkspaceTool } from '@/server/isolated-workspace-types'
import { readTaskResultReportFromToolResult, REPORT_TASK_RESULT_TOOL_NAME } from '@/server/task-result-report'
import { toolRegistry } from '@/server/tools/registry'
import type { ToolContext, ToolResult } from '@/server/tools/types'
import type { DeployStatusRecord, ModelProvider, StreamEvent } from '@/shared/types'

import { resolveCustomProviderClientConfig } from './custom-provider-client'
import {
  CustomAgentTerminationError, CustomAgentTextOnlyResponseError, resolveCustomMaxTurns, resolveCustomRequestTimeoutMs,
} from './custom-agent-limits'
import {
  CustomRequestTracker, mergeCustomRequestUsage, readCustomRequestUsage,
  type CustomAgentAdapterOptions, type CustomRequestStatus,
} from './custom-request-policy'
import {
  buildArchivedBashContextResult, createCustomContextBudget, estimateMessageTokens, resolveCustomContextBudgetEnabled, trimCustomRunContext,
  type CustomContextArchiveResult, type CustomContextExchange,
} from './custom-context-budget'
import { projectCustomToolResult, type PreparedCustomProjection } from './custom-context-projection'
import { CustomFileTaskProgress } from './custom-file-task-progress'
import type { AdapterAttachment, AdapterInput, AgentPlatformAdapter } from './types'

/**
 * CustomAgentAdapter —— 自配置 Agent 的适配器。
 *
 * 通过 openai SDK 调用底层模型（OpenAI Chat Completions 兼容协议），
 * 自己实现 tool loop：流式拉模型输出 → 解析 tool_calls → 调用 ToolExecutor →
 * 把结果回灌到 messages → 续写下一轮，直到模型不再调工具。
 *
 * 详细规格见 specs/05-adapter-interface.md。
 */

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam

// A report is a tool call. The adapter still needs a separate response with an explicit stop.
function dispatchBudgetNote(remaining: number, reported: boolean) {
  if (!reported && remaining > 6) return
  let instruction: string
  if (reported) {
    instruction = 'Report received. This is not a verification result. End now with a brief reply and no further tools.'
  } else if (remaining === 1) {
    instruction = 'No report received. There is no room for both a tool call and a final reply. State what remains incomplete without claiming success.'
  } else if (remaining === 2) {
    instruction = 'Call only report_task_result now. Report complete only if verified, otherwise failed or blocked with details. Then end with a reply without tools.'
  } else {
    instruction = 'Finish essential work and verification now. Reserve two responses for report_task_result and a final reply without tools. Report incomplete work honestly.'
  }
  return {
    role: 'user' as const,
    content: `<dispatch_budget>Hub: ${remaining} ${remaining === 1 ? 'response' : 'responses'} left including this one. ${instruction}</dispatch_budget>`,
  }
}

type DeliveryCorrection =
  | { feedback: string; allowWrite: (args: unknown) => Promise<boolean> }
  | { feedback: string; executeBash: (args: unknown, signal: AbortSignal) => Promise<ToolResult>; confirmBatch: () => void }

export type PrepareDeliveryCorrection = () => Promise<DeliveryCorrection | undefined>

interface AccumulatingToolCall {
  id: string
  name: string
  argsBuffer: string
}

/** 防止单条 user message 塞太多图片（token 爆炸 + provider 通常有上限） */
const MAX_IMAGES_PER_MESSAGE = 5

export class CustomAgentAdapter implements AgentPlatformAdapter {
  readonly name = 'custom' as const
  private readonly maxTurns: number
  private readonly contextBudgetEnabled: boolean
  private readonly artifactPagingEnabled: boolean
  private readonly bashOutputArchiveEnabled: boolean

  constructor(private options: CustomAgentAdapterOptions = {}) {
    this.maxTurns = resolveCustomMaxTurns(options.maxTurns)
    this.contextBudgetEnabled = resolveCustomContextBudgetEnabled(options.contextBudgetEnabled)
    const artifactPaging = process.env.AGENTHUB_CUSTOM_ARTIFACT_PAGING
    if (options.artifactPagingEnabled === undefined && artifactPaging !== undefined && artifactPaging !== 'on' && artifactPaging !== 'off') {
      throw new Error('Invalid AGENTHUB_CUSTOM_ARTIFACT_PAGING: expected on or off')
    }
    this.artifactPagingEnabled = options.artifactPagingEnabled ?? (artifactPaging === 'on')
    const bashOutputArchive = process.env.AGENTHUB_CUSTOM_BASH_OUTPUT_ARCHIVE
    if (options.bashOutputArchiveEnabled === undefined && bashOutputArchive !== undefined && bashOutputArchive !== 'on' && bashOutputArchive !== 'off') {
      throw new Error('Invalid AGENTHUB_CUSTOM_BASH_OUTPUT_ARCHIVE: expected on or off')
    }
    this.bashOutputArchiveEnabled = options.bashOutputArchiveEnabled ?? (bashOutputArchive === 'on')
    this.options = { ...options, requestTimeoutMs: resolveCustomRequestTimeoutMs(options.requestTimeoutMs) }
  }

  async *stream(
    input: AdapterInput,
    signal: AbortSignal,
    prepareDeliveryCorrection?: PrepareDeliveryCorrection,
  ): AsyncIterable<StreamEvent> {
    if (!input.customConfig) {
      throw new Error('CustomAgentAdapter requires customConfig')
    }
    if (!input.modelId) {
      throw new Error('CustomAgentAdapter requires modelId')
    }
    const { modelProvider, supportsVision } = input.customConfig
    const modelId = input.modelId
    const systemPrompt = input.systemPrompt
    const apiKey = input.apiKey

    const defaultClient = this.options.requestPolicy
      ? undefined
      : buildClient(modelProvider, apiKey, input.apiBaseUrl, this.options)

    const textOnlyLimit = this.options.textOnlyResponseMaxBytes
    const toolNames = textOnlyLimit === undefined ? input.toolNames.filter(name => name !== 'read_bash_output') : []
    const archiveBashOutput = this.bashOutputArchiveEnabled && !input.executeIsolatedTool && toolNames.includes('bash')
    if (archiveBashOutput) toolNames.push('read_bash_output')
    const toolDefs = toolRegistry.resolve(toolNames)
    const allowedTools = new Set(toolDefs.map(tool => tool.name))
    const isolatedTools = input.executeIsolatedTool ? allowedTools : null
    const apiTools = toolDefs.map((tool) => {
      if (isolatedTools && tool.name === 'bash') return toApiTool({
        ...tool,
        description: 'Run /bin/sh in the isolated Linux project copy. Keep cwd in /workspace. Read stdout/stderr (shared 10,000-char preview). Duplicate output may be omitted. Check status, exitCode, failure and truncation flags. For truncation, use bash for bounded reads of outputFiles if present.',
      })
      if (!isolatedTools || tool.name !== 'fs_read') return toApiTool(tool)
      return toApiTool({
        name: tool.name,
        description: 'Read a text file from the workspace. Path can be relative (to the workspace root) or absolute (must still resolve inside the workspace). Returns UTF-8 contents truncated to 50,000 characters. Use this to inspect source code, configs, etc.',
        parameters: {
          type: 'object',
          required: ['path'],
          properties: { path: { type: 'string', description: 'File path. Relative paths resolve from the workspace root.' } },
        },
      })
    })

    const ctx: ToolContext = {
      conversationId: input.conversationId,
      workspacePath: input.workspacePath,
      agentId: input.agentId,
      runId: input.runId,
      abortSignal: signal,
      ...(input.authorizeDispatch ? { authorizeDispatch: input.authorizeDispatch } : {}),
      ...(this.artifactPagingEnabled && !isolatedTools ? { artifactPagingEnabled: true } : {}),
      ...(archiveBashOutput ? { bashOutputArchiveEnabled: true } : {}),
      ...(input.textPagingEnabled && !isolatedTools ? { textPagingEnabled: true } : {}),
      ...(input.historySearchEnabled && !isolatedTools ? { historySearchEnabled: true } : {}),
    }

    const checkDispatch = () => {
      if (ctx.authorizeDispatch && !ctx.authorizeDispatch()) throw new Error('Dispatch workspace or permissions changed')
    }

    // 构造 user message content：若 agent 声明 vision + 实际有图片，走 multimodal blocks
    const imageAttachments =
      input.attachments?.filter((a) => a.kind === 'image').slice(0, MAX_IMAGES_PER_MESSAGE) ?? []
    const useMultimodal = !!supportsVision && imageAttachments.length > 0

    const userContent: ChatMessage['content'] = useMultimodal
      ? buildMultimodalUserContent(input.prompt, imageAttachments)
      : input.prompt

    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      // 跨 run 历史：spec 13 序列化的对话上下文。空数组时行为与旧版一致（向后兼容）。
      ...(input.history ?? []),
      { role: 'user', content: userContent },
    ]
    const progress = input.fileTaskPlan && !this.options.requestPolicy && textOnlyLimit === undefined
      ? new CustomFileTaskProgress(input.fileTaskPlan, input.workspacePath, !!isolatedTools)
      : undefined
    const trackDispatchBudget = !!input.authorizeDispatch && allowedTools.has(REPORT_TASK_RESULT_TOOL_NAME)
      && !this.options.requestPolicy && !this.options.toolPolicy && textOnlyLimit === undefined
    let reported = false
    const limits = this.contextBudgetEnabled || progress || trackDispatchBudget
      ? createCustomContextBudget(modelProvider, modelId, apiTools, this.options.requestSettings?.max_completion_tokens ?? undefined)
      : undefined
    const budget = this.contextBudgetEnabled ? limits : undefined
    let estimatedTokens = limits?.toolTokens ?? 0
    let countedMessages = 0
    const fixedMessageCount = messages.length
    const exchanges: CustomContextExchange[] = []
    const recordProjection = input.executeIsolatedTool ? undefined : input.recordCustomProjection
    const omittedExchanges: string[] = []
    const parameters: ChatCompletionCreateParamsStreaming = {
      model: modelId,
      messages,
      tools: apiTools.length > 0 ? apiTools : undefined,
      stream: true,
      stream_options: { include_usage: true },
      ...this.options.requestSettings,
    }

    let turn = 0
    let correction: Awaited<ReturnType<PrepareDeliveryCorrection>>
    // 跨 turn 累加 token 用量；run 结束前 yield run.usage 给 AgentRunner 落库
    const runUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      lastInputTokens: 0,
      inputTokensIncludeCache: true,
    }

    while (turn < this.maxTurns) {
      if (signal.aborted) return
      turn++
      if (budget) {
        const previousExchanges = recordProjection ? exchanges.slice() : []
        const { fits, omittedExchanges: omittedCount, estimatedInputTokens } = trimCustomRunContext(messages, fixedMessageCount, exchanges, budget)
        estimatedTokens = estimatedInputTokens
        if (omittedCount && recordProjection) {
          const retained = new Set(exchanges)
          for (const exchange of previousExchanges) {
            if (exchange.messageId && !retained.has(exchange)) omittedExchanges.push(exchange.messageId)
          }
        }
        if (!fits) {
          if (recordProjection) {
            reportCustomProjection(recordProjection, 'context_budget_rejected', turn, parameters, fixedMessageCount, exchanges, omittedExchanges)
          }
          if (correction) break
          yield baseEvent(input, {
            type: 'run.usage',
            runId: input.runId,
            usage: { ...runUsage, model: modelId },
          })
          throw new CustomAgentTerminationError('context_budget_exhausted', turn, this.maxTurns)
        }
      }

      const messageId = newMessageId()
      yield baseEvent(input, {
        type: 'message.start',
        messageId,
        agentId: input.agentId,
        runId: input.runId,
      })

      let textPartIndex = -1
      let textBuffer = ''
      let thinkingPartIndex = -1
      let reasoningBuffer = ''
      let responseBytes = 0
      let nextPartIndex = 0
      const toolCallBuffer = new Map<number, AccumulatingToolCall>()

      const request = this.options.requestPolicy
        ? new CustomRequestTracker(this.options.requestPolicy, {
            runId: input.runId,
            agentId: input.agentId,
            conversationId: input.conversationId,
            messageId,
            requestedModel: modelId,
            provider: modelProvider,
            turn,
          }, signal)
        : undefined
      const client = defaultClient ?? buildClient(modelProvider, apiKey, input.apiBaseUrl, this.options, request?.fetch)
      // Only completed tool batches advance this loop outside the separate correction turn.
      let prepared = parameters
      const note = !correction && (trackDispatchBudget
        ? dispatchBudgetNote(this.maxTurns - turn + 1, reported)
        : turn > 2 && progress?.message())
      if (note && limits) {
        // Without T02 the history is append-only. Count each retained message just once.
        if (!budget) {
          while (countedMessages < messages.length) estimatedTokens += estimateMessageTokens(messages[countedMessages++])
        }
        if (estimatedTokens + estimateMessageTokens(note) <= limits.maxInputTokens) {
          prepared = { ...parameters, messages: [...messages, note] }
        }
      }
      let stream: Awaited<ReturnType<typeof client.chat.completions.create>>
      try {
        checkDispatch()
        if (recordProjection) {
          reportCustomProjection(recordProjection, 'prepared', turn, prepared, fixedMessageCount, exchanges, omittedExchanges)
        }
        stream = await client.chat.completions.create(prepared, { signal, ...(correction ? { maxRetries: 0 } : {}) })
      } catch (err) {
        request?.finish(signal.aborted ? 'aborted' : 'failed')
        yield baseEvent(input, { type: 'message.end', messageId })
        if (correction) break
        throw request?.policyError ?? err
      }

      let finishReason: string | null = null
      // 本 turn 单条 message 的 usage（per-message）；与 runUsage 同时维护
      const msgUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, inputTokensIncludeCache: true }
      let responseUsage = readCustomRequestUsage(null)

      let requestStatus: CustomRequestStatus = 'interrupted'
      try {
        for await (const chunk of stream as AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>) {
          if (signal.aborted) return
          request?.observeChunk(chunk)
          if (chunk.usage) responseUsage = mergeCustomRequestUsage(responseUsage, chunk.usage)
          if (textOnlyLimit !== undefined && chunk.choices.some(({ delta, finish_reason }) =>
            delta.tool_calls?.length || delta.function_call
            || finish_reason === 'tool_calls' || finish_reason === 'function_call')) {
            throw new CustomAgentTextOnlyResponseError('unexpected_tool')
          }
          const choice = chunk.choices[0]
          if (!choice) continue
          // DeepSeek V4/R1 等 thinking-mode 模型在 delta 上加了 reasoning_content
          // 字段，OpenAI SDK 的官方类型不含，这里宽放成扩展形态。
          const delta = choice.delta as OpenAI.Chat.Completions.ChatCompletionChunk['choices'][number]['delta'] & {
            reasoning_content?: string
          }

          if (textOnlyLimit !== undefined) {
            responseBytes += Buffer.byteLength(delta.content ?? '', 'utf8')
              + Buffer.byteLength(delta.reasoning_content ?? '', 'utf8')
            if (responseBytes > textOnlyLimit) throw new CustomAgentTextOnlyResponseError('response_size')
          }

          // —— reasoning_content (thinking mode) —— 先 yield 出来让 UI 渲染 thinking part
          if (textOnlyLimit === undefined
            && typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
            if (thinkingPartIndex < 0) {
              thinkingPartIndex = nextPartIndex++
              yield baseEvent(input, {
                type: 'part.start',
                messageId,
                partIndex: thinkingPartIndex,
                part: { type: 'thinking', content: '' },
              })
            }
            reasoningBuffer += delta.reasoning_content
            yield baseEvent(input, {
              type: 'part.delta',
              messageId,
              partIndex: thinkingPartIndex,
              delta: { type: 'thinking.append', text: delta.reasoning_content },
            })
          }

          if (typeof delta.content === 'string' && delta.content.length > 0) {
            if (textPartIndex < 0) {
              textPartIndex = nextPartIndex++
              yield baseEvent(input, {
                type: 'part.start',
                messageId,
                partIndex: textPartIndex,
                part: { type: 'text', content: '' },
              })
            }
            textBuffer += delta.content
            yield baseEvent(input, {
              type: 'part.delta',
              messageId,
              partIndex: textPartIndex,
              delta: { type: 'text.append', text: delta.content },
            })
          }

          if (delta.tool_calls) {
            for (const tcd of delta.tool_calls) {
              const idx = tcd.index
              let entry = toolCallBuffer.get(idx)
              if (!entry) {
                entry = { id: '', name: '', argsBuffer: '' }
                toolCallBuffer.set(idx, entry)
              }
              if (tcd.id) entry.id = tcd.id
              if (tcd.function?.name) entry.name = tcd.function.name
              if (tcd.function?.arguments) entry.argsBuffer += tcd.function.arguments
            }
          }

          if (choice.finish_reason) finishReason = choice.finish_reason
        }
        requestStatus = 'completed'
      } catch (error) {
        requestStatus = signal.aborted ? 'aborted' : 'failed'
        if (!correction) throw error
      } finally {
        request?.finish(signal.aborted ? 'aborted' : requestStatus)
      }

      msgUsage.inputTokens = responseUsage.inputTokens ?? 0
      msgUsage.outputTokens = responseUsage.outputTokens ?? 0
      msgUsage.cacheReadTokens = responseUsage.cacheReadTokens ?? 0
      runUsage.inputTokens += msgUsage.inputTokens
      runUsage.outputTokens += msgUsage.outputTokens
      runUsage.cacheReadTokens += msgUsage.cacheReadTokens
      runUsage.cacheCreationTokens += responseUsage.cacheCreationTokens ?? 0
      if (responseUsage.inputTokens !== null) runUsage.lastInputTokens = responseUsage.inputTokens

      if (thinkingPartIndex >= 0) {
        yield baseEvent(input, { type: 'part.end', messageId, partIndex: thinkingPartIndex })
      }
      if (textPartIndex >= 0) {
        yield baseEvent(input, { type: 'part.end', messageId, partIndex: textPartIndex })
      }

      const toolCalls = Array.from(toolCallBuffer.values()).filter((tc) => tc.id && tc.name)
      const exchangeStart = messages.length

      // 写回 assistant message
      // DeepSeek thinking-mode 模型要求把 reasoning_content 一起回传到下一轮，
      // 否则 API 返回 "The reasoning_content in the thinking mode must be passed back".
      // OpenAI SDK 类型不识 reasoning_content，用扩展 cast。
      const assistantMsg = {
        role: 'assistant' as const,
        content: textBuffer || null,
        tool_calls:
          toolCalls.length > 0
            ? toolCalls.map((tc) => ({
                id: tc.id,
                type: 'function' as const,
                function: { name: tc.name, arguments: tc.argsBuffer || '{}' },
              }))
            : undefined,
        ...(reasoningBuffer ? { reasoning_content: reasoningBuffer } : {}),
      }
      messages.push(assistantMsg as ChatMessage)

      const modelStopped = finishReason === 'stop' && toolCallBuffer.size === 0
      const requestsTools = requestStatus === 'completed'
        && finishReason === 'tool_calls' && toolCalls.length > 0 && toolCalls.length === toolCallBuffer.size
      if (!requestsTools) {
        if (msgUsage.inputTokens > 0 || msgUsage.outputTokens > 0) {
          yield baseEvent(input, { type: 'message.usage', messageId, usage: msgUsage })
        }
        yield baseEvent(input, { type: 'message.end', messageId })
        if (correction) break
        const correctionTool = isolatedTools ? 'bash' : 'fs_write'
        if (modelStopped && turn < this.maxTurns && !signal.aborted && textOnlyLimit === undefined
          && toolNames.includes(correctionTool) && prepareDeliveryCorrection) {
          correction = await prepareDeliveryCorrection()
          if (correction) {
            messages.push({ role: 'user', content: correction.feedback })
            const lastExchange = exchanges.at(-1)
            if (lastExchange) lastExchange.messageCount += 2
            else if (budget || recordProjection) exchanges.push({ messageId, messageCount: 2, hadError: false })
            parameters.tools = apiTools.filter((tool) => tool.type === 'function' && tool.function.name === correctionTool)
            continue
          }
        }
        yield baseEvent(input, {
          type: 'run.usage',
          runId: input.runId,
          usage: { ...runUsage, model: modelId },
        })
        if (!modelStopped) {
          const reason = finishReason === 'length' ? 'output_limit'
            : finishReason === 'content_filter' ? 'content_filter' : 'model_interrupted'
          throw new CustomAgentTerminationError(reason, turn, this.maxTurns)
        }
        return
      }

      // 执行工具
      let exchangeHadError = false
      const archiveResults: CustomContextArchiveResult[] = []
      const denyTool = (tc: AccumulatingToolCall, error: string) => {
        const denial = { kind: 'policy_denied', error, toolName: tc.name }
        if (!correction) progress?.recordDenial()
        messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(denial) })
        exchangeHadError = true
        return baseEvent(input, { type: 'tool.result', messageId, callId: tc.id, result: denial, isError: true })
      }
      for (const tc of toolCalls) {
        if (isolatedTools && (!isolatedTools.has(tc.name) ||
            !(isIsolatedWorkspaceTool(tc.name) || (input.isolatedDispatch && isDispatchConversationTool(tc.name))))) {
          yield denyTool(tc, 'Tool is not authorized for this isolated task')
          continue
        }
        let args: unknown
        try {
          args = tc.argsBuffer ? JSON.parse(tc.argsBuffer) : {}
        } catch {
          args = {}
        }
        if (correction && ('allowWrite' in correction
          ? isolatedTools || tc.name !== 'fs_write' || !await correction.allowWrite(args)
          : !isolatedTools || tc.name !== 'bash')) {
          exchangeHadError = true
          continue
        }
        if (isolatedTools && tc.name === 'fs_read' && args && typeof args === 'object' && 'page' in args) {
          yield denyTool(tc, 'Paged reads are unavailable in isolated tasks')
          continue
        }

        try {
          // Consumers may execute a tool as soon as tool.call is published.
          checkDispatch()
          this.options.toolPolicy?.beforeTool({
            runId: input.runId,
            agentId: input.agentId,
            conversationId: input.conversationId,
            messageId,
            requestedModel: modelId,
            provider: modelProvider,
            turn,
            callId: tc.id,
            toolName: tc.name,
            args,
          }, signal)
        } catch (error) {
          if (correction) {
            exchangeHadError = true
            break
          }
          if (msgUsage.inputTokens > 0 || msgUsage.outputTokens > 0) {
            yield baseEvent(input, { type: 'message.usage', messageId, usage: msgUsage })
          }
          yield baseEvent(input, { type: 'message.end', messageId })
          yield baseEvent(input, { type: 'run.usage', runId: input.runId, usage: { ...runUsage, model: modelId } })
          throw error
        }

        if (!allowedTools.has(tc.name)) {
          yield denyTool(tc, 'Tool is not authorized for this run')
          continue
        }
        yield baseEvent(input, {
          type: 'tool.call',
          messageId,
          callId: tc.id,
          toolName: tc.name,
          args,
        })

        // The event consumer can yield control before the handler runs.
        checkDispatch()
        const result = correction && 'executeBash' in correction
          ? await correction.executeBash(args, signal)
          : input.executeIsolatedTool && isIsolatedWorkspaceTool(tc.name)
          ? await input.executeIsolatedTool(tc.name, args, signal)
          : await toolRegistry.execute(tc.name, args, ctx)
        const value = result.ok ? result.value : { error: result.error }
        const isError = !result.ok || result.isError === true
        if (trackDispatchBudget && tc.name === REPORT_TASK_RESULT_TOOL_NAME && !isError && readTaskResultReportFromToolResult(value)) {
          reported = true
        }
        if (!correction) progress?.observe(tc.name, result)
        exchangeHadError ||= isError

        yield baseEvent(input, {
          type: 'tool.result',
          messageId,
          callId: tc.id,
          result: value,
          isError,
        })

        // 工具结果含 artifactId 视为「创建了产物」的约定，统一由 adapter 发布
        // artifact.create 事件，让上层 AgentRunner 注入 artifact_ref part。
        if (tc.name === 'write_artifact' && result.ok && hasArtifactId(value)) {
          const artifactId = (value as { artifactId: string }).artifactId
          const { db, schema } = await import('@/db/client')
          const { eq } = await import('drizzle-orm')
          const artifact = await db.query.artifacts.findFirst({
            where: eq(schema.artifacts.id, artifactId),
          })
          if (artifact) {
            yield baseEvent(input, {
              type: 'artifact.create',
              artifact: {
                id: artifact.id,
                conversationId: artifact.conversationId,
                type: artifact.type,
                title: artifact.title,
                content: artifact.content,
                version: artifact.version,
                parentArtifactId: artifact.parentArtifactId ?? undefined,
                createdByAgentId: artifact.createdByAgentId,
                createdAt: artifact.createdAt,
              },
            })
          }
        }

        if (
          (tc.name === 'deploy_artifact' || tc.name === 'deploy_workspace') &&
          result.ok &&
          isDeployStatusRecord(value)
        ) {
          yield baseEvent(input, {
            type: 'deploy.status',
            messageId,
            deployment: value,
          })
        }

        if (budget && archiveBashOutput && tc.name === 'bash' && !isError) {
          const archived = buildArchivedBashContextResult(value, messages.length - exchangeStart)
          if (archived) archiveResults.push(archived)
        }
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify(projectCustomToolResult(tc.name, value, result.ok ? result.isError : true)),
        })
      }
      if (budget || recordProjection) {
        exchanges.push({
          messageId,
          messageCount: messages.length - exchangeStart,
          hadError: exchangeHadError,
          ...(archiveResults.length > 0 ? { archiveResults } : {}),
        })
      }

      if (msgUsage.inputTokens > 0 || msgUsage.outputTokens > 0) {
        yield baseEvent(input, { type: 'message.usage', messageId, usage: msgUsage })
      }
      yield baseEvent(input, { type: 'message.end', messageId })
      if (correction) {
        if ('confirmBatch' in correction && !exchangeHadError && !signal.aborted) correction.confirmBatch()
        break
      }
      // 继续下一轮
    }
    yield baseEvent(input, {
      type: 'run.usage',
      runId: input.runId,
      usage: { ...runUsage, model: modelId },
    })
    if (signal.aborted || correction) return
    throw new CustomAgentTerminationError('iteration_limit', turn, this.maxTurns)
  }
}

function reportCustomProjection(
  record: NonNullable<AdapterInput['recordCustomProjection']>,
  state: PreparedCustomProjection['state'],
  turn: number,
  parameters: ChatCompletionCreateParamsStreaming,
  fixedMessageCount: number,
  exchanges: readonly CustomContextExchange[],
  omittedExchangeMessageIds: readonly string[],
): void {
  try {
    let start = fixedMessageCount
    const sources: PreparedCustomProjection['exchanges'] = []
    for (const exchange of exchanges) {
      const calls: PreparedCustomProjection['exchanges'][number]['calls'] = []
      const archives = new Map(exchange.archiveResults?.map((archive) => [archive.messageOffset, archive.content]))
      for (let offset = 1; offset < exchange.messageCount; offset++) {
        const message = parameters.messages[start + offset]
        if (message.role === 'tool') {
          calls.push({ id: message.tool_call_id, compacted: message.content === archives.get(offset) })
        }
      }
      if (exchange.messageId) sources.push({ messageId: exchange.messageId, calls })
      start += exchange.messageCount
    }
    record({ turn, state, parameters, exchanges: sources, omittedExchangeMessageIds: [...omittedExchangeMessageIds] })
  } catch {
    console.warn('[custom-adapter] could not record request projection')
  }
}

// ─── 辅助 ────────────────────────────────────────────────

/**
 * OpenAI SDK 默认 maxRetries=2，对 408 / 429 / >= 500 / APIConnectionError 自动指数退避重试。
 * 这里显式声明同样的 2 次重试，让 spec 05 §「错误处理」承诺的「网络/速率限制重试」在代码层
 * 可见且可调（未来按 provider 调整时只动这一个常量）。
 *
 * 注意：重试只对「初始连接」生效；stream 一旦开始 emit chunks 就不会再重试。
 */
const MAX_API_RETRIES = 2

function buildClient(
  provider: ModelProvider,
  overrideKey?: string | null,
  apiBaseUrl?: string | null,
  options: CustomAgentAdapterOptions = {},
  fetch?: typeof globalThis.fetch,
): OpenAI {
  return new OpenAI({
    ...resolveCustomProviderClientConfig(provider, overrideKey, apiBaseUrl),
    maxRetries: options.maxRetries ?? MAX_API_RETRIES,
    ...(options.requestTimeoutMs === undefined ? {} : { timeout: options.requestTimeoutMs }),
    ...(fetch ? { fetch } : {}),
  })
}

function toApiTool(t: {
  name: string
  description: string
  parameters: Record<string, unknown>
}): OpenAI.Chat.Completions.ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }
}

function hasArtifactId(value: unknown): value is { artifactId: string } {
  return (
    value !== null &&
    typeof value === 'object' &&
    'artifactId' in value &&
    typeof (value as { artifactId: unknown }).artifactId === 'string'
  )
}

function isDeployStatusRecord(value: unknown): value is DeployStatusRecord {
  return (
    value !== null &&
    typeof value === 'object' &&
    'id' in value &&
    typeof (value as { id: unknown }).id === 'string' &&
    'artifactId' in value &&
    typeof (value as { artifactId: unknown }).artifactId === 'string' &&
    'previewPath' in value &&
    typeof (value as { previewPath: unknown }).previewPath === 'string' &&
    'status' in value &&
    ((value as { status: unknown }).status === 'ready' ||
      (value as { status: unknown }).status === 'failed') &&
    'createdAt' in value &&
    typeof (value as { createdAt: unknown }).createdAt === 'number'
  )
}

/**
 * 构造 OpenAI 风格的多模态 user message content：
 *   [{ type: 'text', text: ... }, { type: 'image_url', image_url: { url: 'data:...' } }, ...]
 *
 * DeepSeek 兼容 OpenAI schema；Anthropic 的 image block 形态不同，目前 CustomAgentAdapter
 * 走 openai SDK + OpenAI-compatible endpoint，先只支持这一套。
 */
function buildMultimodalUserContent(
  prompt: string,
  images: AdapterAttachment[],
): OpenAI.Chat.Completions.ChatCompletionContentPart[] {
  const blocks: OpenAI.Chat.Completions.ChatCompletionContentPart[] = [
    { type: 'text', text: prompt },
  ]
  for (const img of images) {
    try {
      const data = readFileSync(img.absPath).toString('base64')
      blocks.push({
        type: 'image_url',
        image_url: {
          url: `data:${img.mimeType};base64,${data}`,
        },
      })
    } catch (err) {
      console.warn('[CustomAgentAdapter] failed to read image', img.absPath, err)
    }
  }
  return blocks
}

function baseEvent<T extends Omit<StreamEvent, 'conversationId' | 'timestamp'>>(
  input: AdapterInput,
  body: T,
): StreamEvent {
  return {
    ...body,
    conversationId: input.conversationId,
    timestamp: Date.now(),
  } as StreamEvent
}
