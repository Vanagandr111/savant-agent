import { MessagePrimitive } from '@assistant-ui/react'
import { type FC, useState } from 'react'

import { MessageTimelineTimestamp } from '@/components/assistant-ui/thread/timeline-timestamp'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

/** Past this many characters (or lines) a `/goal` notice collapses: the full
 *  plaque — goal, continuation promise, control list — otherwise owns the whole
 *  chat column. The threshold counts the WHOLE notice, so the standard three-line
 *  plaque starts collapsed and its first line keeps the budget and goal preview. */
export const GOAL_COLLAPSE_CHARS = 160
export const GOAL_COLLAPSE_LINES = 2

export function goalNoticeCollapsible(text: string): boolean {
  const body = text.trim()

  return body.length > GOAL_COLLAPSE_CHARS || body.split('\n').length > GOAL_COLLAPSE_LINES
}

interface GoalNoticeProps {
  /** The slash header (`/goal`) when the row is a recorded command; omitted for a bare notice. */
  command?: string
  text: string
}

/** The `⊙ Цель задана …` plaque: a two-line preview (budget + goal) with an
 *  expand/collapse toggle, so a standing goal never floods the transcript. */
export const GoalNotice: FC<GoalNoticeProps> = ({ command, text }) => {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const collapsible = goalNoticeCollapsible(text)
  const collapsed = collapsible && !open

  return (
    <MessagePrimitive.Root
      className="flex w-full min-w-0 max-w-full flex-col items-stretch gap-0.5 self-start px-2 py-0.5 text-left text-[0.6875rem] leading-5 text-muted-foreground/70"
      data-role="system"
      data-slot="aui_system-message-root"
    >
      {command && (
        <span className="font-mono text-muted-foreground/55" data-slot="goal-notice-command">
          {command}
        </span>
      )}
      <span
        className={cn('min-w-0 max-w-full wrap-anywhere', collapsed && 'line-clamp-2')}
        data-slot="goal-notice-text"
      >
        {text}
      </span>
      {collapsible && (
        <Button
          aria-expanded={!collapsed}
          className="self-start px-0 text-[length:inherit]"
          data-slot="goal-notice-toggle"
          onClick={() => setOpen(!open)}
          size="inline"
          type="button"
          variant="textStrong"
        >
          <Codicon aria-hidden name={collapsed ? 'chevron-down' : 'chevron-up'} size="0.75rem" />
          {collapsed ? t.common.expand : t.common.collapse}
        </Button>
      )}
      <MessageTimelineTimestamp />
    </MessagePrimitive.Root>
  )
}
