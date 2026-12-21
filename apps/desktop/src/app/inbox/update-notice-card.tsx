import { useStore } from '@nanostores/react'

import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'
import { notifyError } from '@/store/notifications'
import { dismissUpdateNotice, $updateNotice } from '@/store/update-notice'
import { $desktopVersion } from '@/store/updates'
import { devBuildSuffix } from '@/lib/version-label'

/**
 * The release notice in the Inbox. It reads the SAME feed the startup dialog
 * reads (`savantUpdate.check`), so the two can never offer different versions —
 * the mismatch the user saw ("0.59 is latest" next to an offer of 1.0.60) came
 * from the pill and About page using the git checkout instead.
 *
 * Install goes through `savantUpdate.install`, the existing renderer path for a
 * feed install (downloads the release and runs it with a progress window).
 * `requestActiveUpdate` is deliberately NOT used: on this packaged build the
 * packaged strategy declines and it would fall through to the source-checkout
 * handoff, which updates the runtime tree, not the app.
 */
export function UpdateNoticeCard() {
  const { t } = useI18n()
  const notice = useStore($updateNotice)
  // Same rule as the tray card: the notice quotes the feed, and a dev install reads the dev feed.
  const installed = useStore($desktopVersion)

  if (!notice) {
    return null
  }

  const install = () => {
    void window.hermesDesktop?.savantUpdate
      ?.install({ url: notice.url, version: notice.version })
      .then(result => {
        if (!result?.ok) {
          notifyError(new Error(result?.error || 'install-failed'), t.updates.notAvailableTitle)
        }
      })
  }

  return (
    <div
      className="mx-auto mb-3 flex max-w-3xl items-start justify-between gap-3 rounded-md border border-(--stroke-nous) bg-(--chrome-action-hover) px-3 py-2.5"
      data-slot="update-notice"
    >
      <div className="min-w-0">
        <p className="text-[0.8125rem] font-semibold text-foreground">
          {t.updates.availableTitle}
          <span className="ml-1.5 font-mono tabular-nums">
            Savant {notice.version}
            {devBuildSuffix(installed?.branch)}
          </span>
        </p>
        <p className="mt-0.5 text-xs leading-relaxed text-(--ui-text-secondary)">
          {notice.notes || t.updates.availableBody}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button onClick={install} size="sm">
          {t.updates.updateNow}
        </Button>
        <Button
          aria-label={t.notifications.dismiss}
          onClick={() => dismissUpdateNotice(notice.version)}
          size="icon-sm"
          variant="ghost"
        >
          <span aria-hidden="true">✕</span>
        </Button>
      </div>
    </div>
  )
}
