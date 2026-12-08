import { canEditIsolatedProject } from '@/shared/isolated-workspace'

interface Props {
  value: boolean | null
  toolNames: readonly string[]
  onChange(value: boolean): void
}

export function IsolatedProjectPermission({ value, toolNames, onChange }: Props) {
  const checked = canEditIsolatedProject({
    adapterName: 'custom', isOrchestrator: false, toolNames, isolatedProjectEdit: value,
  })
  return (
    <label className="flex cursor-pointer items-start gap-2 rounded-md border px-3 py-2">
      <input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked)}
        className="mt-0.5 accent-primary" />
      <span>
        <span className="block text-xs font-medium">隔离项目编辑</span>
        <span className="block text-[11px] leading-4 text-muted-foreground">
          允许 Agent 用 Bash 在项目副本里读写和测试。改动经你审核后才应用到原项目。
        </span>
      </span>
    </label>
  )
}
