import { useStore } from '@nanostores/react'

import { Progress } from '@/components/ui/progress'
import { $updateApply } from '@/store/updates'

/** Stage copy for the ribbon: the update stream's own stages, in the default language. */
const STAGE_LABELS: Record<string, string> = {
  prepare: 'Подготовка обновления',
  fetch: 'Загрузка обновления',
  pull: 'Получение обновления',
  pydeps: 'Установка компонентов',
  update: 'Применение обновления'
}

/** The non-dismissable download ribbon: it stays on screen for the whole download with
 *  the streamed percent, so «Качать» never runs invisibly behind a closed dialog. It
 *  disappears only when the stream reports a terminal stage (the window restarts then). */
export function UpdateProgressRibbon() {
  const apply = useStore($updateApply)

  if (!apply.applying) {
    return null
  }

  const percent = typeof apply.percent === 'number' ? apply.percent : null
  const stageLabel = STAGE_LABELS[apply.stage] ?? 'Обновление'

  return (
    <div
      className="fixed right-4 bottom-4 z-50 w-80 rounded-xl border border-(--ui-stroke-tertiary) bg-(--ui-surface-secondary,transparent) p-4 shadow-xl backdrop-blur"
      data-slot="update-progress-ribbon"
      role="status"
    >
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm font-medium text-(--ui-text-primary)">{stageLabel}</span>
        <span className="text-sm font-semibold tabular-nums text-(--ui-text-primary)">
          {percent === null ? '…' : `${Math.round(percent)}%`}
        </span>
      </div>
      <Progress className="mt-2" value={percent === null ? 0 : percent / 100} />
      {apply.message ? (
        <p className="mt-2 truncate text-xs text-(--ui-text-tertiary)" title={apply.message}>
          {apply.message}
        </p>
      ) : null}
    </div>
  )
}
