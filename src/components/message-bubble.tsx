import type { ComponentPropsWithoutRef, ReactNode } from 'react'

import { cn } from '@/lib/utils'
import type { MessageRecord } from '@/shared/types'

export function MessageHeader({ name, children }: { name: string; children?: ReactNode }) {
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground">
      <span className="font-medium">{name}</span>
      {children}
    </div>
  )
}

type BubbleProps = ComponentPropsWithoutRef<'div'> & {
  isUser?: boolean
  status?: MessageRecord['status']
}

export function MessageBubble({ isUser, status, className, ...props }: BubbleProps) {
  return (
    <div
      {...props}
      className={cn(
        'min-w-0 rounded-lg border bg-card px-3 py-2',
        isUser && 'bg-primary/5 border-primary/20',
        status === 'error' && 'border-red-300 bg-red-50/40 dark:border-red-900/50 dark:bg-red-950/20',
        status === 'aborted' && 'border-zinc-300 bg-zinc-50/60 dark:border-zinc-700 dark:bg-zinc-900/40',
        className,
      )}
    />
  )
}
