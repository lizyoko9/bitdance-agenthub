import type { ToolResult } from './tools/types'

export interface IsolatedWorkspaceBinding {
  workspaceId: string
  rootPath: string
  device: string
  inode: string
}

export interface IsolatedFile {
  path: string
  bytes: Buffer
  mode: number
}

export interface IsolatedSnapshot {
  files: IsolatedFile[]
  unsupported?: string[]
}

export const ISOLATED_WORKSPACE_PATH = '/workspace'
export const ISOLATED_WORKSPACE_TOOLS = ['fs_read', 'fs_list', 'fs_write', 'bash'] as const
export type IsolatedWorkspaceTool = typeof ISOLATED_WORKSPACE_TOOLS[number]
export type IsolatedToolProfile = 'bash-only' | 'file-tools-control'

export function isIsolatedToolProfile(profile: unknown): profile is IsolatedToolProfile {
  return profile === 'bash-only' || profile === 'file-tools-control'
}
export type ExecuteIsolatedTool = (name: IsolatedWorkspaceTool, args: unknown, signal: AbortSignal) => Promise<ToolResult>

export function isIsolatedWorkspaceTool(name: string): name is IsolatedWorkspaceTool {
  return ISOLATED_WORKSPACE_TOOLS.some((tool) => tool === name)
}

// Only these conversation-scoped handlers may run outside the worker for a dispatched copy.
export function isDispatchConversationTool(name: string): boolean {
  return ['report_task_result', 'ask_user', 'read_artifact', 'write_artifact', 'read_attachment', 'load_skill'].includes(name)
}
