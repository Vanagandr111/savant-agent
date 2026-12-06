/** The Browser page: a placeholder for the in-app web browser (remote control of this machine
 *  through the same UI). Nothing is wired to a real browser engine yet. */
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
      <div className="flex flex-1 items-center justify-center p-8 text-center">
        <div className="max-w-md space-y-2">
          <p className="text-ds-body text-(--ui-text-secondary)">Здесь будет браузер внутри Savant.</p>
          <p className="text-sm text-(--ui-text-tertiary)">
            Страница открывается в этом же окне и служит для удалённой работы с компьютером.
          </p>
        </div>
      </div>
    </div>
  )
}
