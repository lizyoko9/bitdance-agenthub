import { expect, it } from 'vitest'

import { BUILTIN_AGENTS } from '../db/builtin-agents'

import { AGENT_BUILDER_PROVIDER_DEFAULTS } from './agent-builder-config'
import { getModelLimits, requestModelId } from './model-registry'

const legacy = { adapterName: 'custom', modelProvider: 'deepseek', modelId: 'deepseek-v4-flash' } as const

it('keeps built-ins and new agents on the official Flash name without increasing history budgets', () => {
  expect(AGENT_BUILDER_PROVIDER_DEFAULTS.deepseek.defaultModel).toBe('deepseek-flash')
  const agents = BUILTIN_AGENTS.filter(agent => agent.modelProvider === 'deepseek')
  expect(agents.length).toBeGreaterThan(0)
  for (const agent of agents) expect(agent.modelId).toBe('deepseek-flash')
  expect(getModelLimits('deepseek', 'deepseek-flash')).toEqual(getModelLimits('deepseek', legacy.modelId))
  expect(getModelLimits('openai-compatible', 'deepseek-flash').contextWindow).toBe(128_000)
})

it('resolves only the official legacy Flash alias without editing its saved configuration', () => {
  for (const apiBaseUrl of [undefined, null, 'https://api.deepseek.com', 'https://api.deepseek.com/v1/']) {
    const saved = Object.freeze({ ...legacy, apiBaseUrl })
    expect(requestModelId(saved)).toBe('deepseek-flash')
    expect(saved.modelId).toBe('deepseek-v4-flash')
  }
  expect(requestModelId({ ...legacy, modelProvider: 'openai-compatible' })).toBe(legacy.modelId)
  expect(requestModelId({ ...legacy, adapterName: 'codex' })).toBe(legacy.modelId)
  expect(requestModelId({ ...legacy, apiBaseUrl: 'https://api.deepseek.com.example.org/v1' })).toBe(legacy.modelId)
  expect(requestModelId({ ...legacy, modelId: 'deepseek-v4-pro' })).toBe('deepseek-v4-pro')
  expect(requestModelId({ ...legacy, modelId: null })).toBeNull()
})
