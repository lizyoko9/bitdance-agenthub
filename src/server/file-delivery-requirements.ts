import {
  hasDeliveryMarkdownHeading,
  parseDeliveryJson,
  type DeliverySnapshot,
} from '@/server/delivery-validation-engine'
import type { FileDeliveryRequirementCheck } from '@/shared/file-delivery-check'

import type { FileDeliveryPlan, FileDeliveryRequirement } from './file-delivery-plan'

type NamedRequirement = Exclude<FileDeliveryRequirement, { kind: 'unsupported' }>
type JsonSnapshot =
  | { valid: true; value: unknown }
  | { valid: false }

const DISPLAY_LIMIT = 180

function jsonType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number' && !Number.isFinite(value)) return '非有限数值'
  return typeof value
}

function displayValue(value: unknown): string {
  const type = jsonType(value)
  if (type === 'object' || type === 'array' || type === '非有限数值') return type
  const text = JSON.stringify(value)
  if (text === undefined) return type
  return text.length <= DISPLAY_LIMIT ? text : text.slice(0, DISPLAY_LIMIT - 1) + '…'
}

function jsonLocation(field: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(field) ? '$.' + field : '$[' + JSON.stringify(field) + ']'
}

function readJson(snapshot: DeliverySnapshot | undefined): JsonSnapshot | undefined {
  if (snapshot?.status !== 'ready') return
  try { return { valid: true, value: parseDeliveryJson(snapshot.text) } } catch { return { valid: false } }
}

function evaluateNamed(
  check: NamedRequirement,
  snapshot: DeliverySnapshot | undefined,
  json: JsonSnapshot | undefined,
): FileDeliveryRequirementCheck {
  const { requirement, path } = check
  if (snapshot?.status !== 'ready') {
    return {
      requirement,
      location: path,
      status: snapshot?.status === 'missing' ? 'fail' : 'unverified',
      reason: snapshot?.status === 'missing' ? '文件不存在。' : snapshot?.reason ?? '没有稳定的文件快照。',
    }
  }
  if (check.kind === 'heading') {
    const expected = check.level ? '#'.repeat(check.level) + ' ' + check.heading : check.heading
    const present = hasDeliveryMarkdownHeading(snapshot.text, check.heading, check.level)
    return { requirement, location: path, expected, observed: present ? expected : '没有匹配的标题', status: present ? 'pass' : 'fail' }
  }
  if (!json?.valid) {
    return { requirement, location: path, status: 'fail', reason: '文件无法解析为键名唯一的 JSON。' }
  }
  if (json.value === null || typeof json.value !== 'object' || Array.isArray(json.value)) {
    return { requirement, location: '$', status: 'fail', expected: 'object', observed: jsonType(json.value) }
  }
  const location = jsonLocation(check.field)
  const expected = check.kind === 'field' ? '字段存在' : check.kind === 'type' ? check.valueType : displayValue(check.value)
  if (!Object.hasOwn(json.value, check.field)) {
    return { requirement, location, expected, observed: '字段缺失', status: 'fail' }
  }
  const value = (json.value as Record<string, unknown>)[check.field]
  switch (check.kind) {
    case 'field':
      return { requirement, location, expected, observed: '字段存在', status: 'pass' }
    case 'type': {
      const observed = jsonType(value)
      return { requirement, location, expected, observed, status: observed === check.valueType ? 'pass' : 'fail' }
    }
    case 'value':
      return { requirement, location, expected, observed: displayValue(value), status: value === check.value ? 'pass' : 'fail' }
  }
}

export function evaluateFileDeliveryRequirements(
  plan: FileDeliveryPlan,
  snapshotsByPath: ReadonlyMap<string, DeliverySnapshot>,
): ReadonlyMap<string, readonly FileDeliveryRequirementCheck[]> {
  return new Map(plan.targets.map(({ path, format }) => {
    const snapshot = snapshotsByPath.get(path)
    const requirements = plan.requirements.filter((requirement) => requirement.path === undefined || requirement.path === path)
    const json = format === 'json' && requirements.some((requirement) => requirement.kind !== 'unsupported')
      ? readJson(snapshot) : undefined
    const checks = requirements.map((requirement): FileDeliveryRequirementCheck => requirement.kind === 'unsupported'
      ? { requirement: requirement.requirement, status: 'unverified', reason: requirement.reason }
      : evaluateNamed(requirement, snapshot, json))
    return [path, checks]
  }))
}
