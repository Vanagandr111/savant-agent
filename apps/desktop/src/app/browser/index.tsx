/** The Browser page: a placeholder for the in-app web browser (remote control of this machine
 *  through the same UI). Nothing is wired to a real browser engine yet. The body mirrors the
 *  chat surface — one full-height stream with the notice centred in it — so the page has the
 *  same geometry as a conversation instead of a raised footer strip. */
export function BrowserView({ onClose }: { onClose: () => void }) {
  return (
    <div className="flex h-full min-h-0 w-full flex-col" data-slot="browser-view">
      <header className="flex items-center gap-3 border-b border-(--ui-stroke-tertiary) px-6 py-4">
        <span className="text-ds-body font-medium">Браузер</span>
        <span className="text-xs text-(--ui-text-tertiary)">Раздел в разработке</span>
        <button
          className="ml-auto rounded px-3 py-1 text-sm text-(--ui-text-secondary) hover:text-(--ui-text-primary)"
          onClick={onClose}
          type="button"
        >
          Закрыть
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex h-full max-w-3xl items-center justify-center px-6 py-8">
          <div className="w-full max-w-xl rounded-xl border border-(--ui-stroke-tertiary) bg-(--ui-surface-secondary,transparent) px-8 py-7 text-center">
            <p className="text-ds-body font-medium text-(--ui-text-primary)">
              Браузер пока не работает
            </p>
            <p className="mt-2 text-sm text-(--ui-text-secondary)">
              Мы этот раздел ещё делаем. Здесь откроется страница прямо внутри Savant.
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}
