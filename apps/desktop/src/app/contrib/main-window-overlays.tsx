import type { ComponentProps } from 'react'

import { DesktopInstallOverlay } from '@/components/desktop-install-overlay'
import { FreeTierSignInDialog } from '@/components/free-tier/sign-in-dialog'
import { SavantSetup } from '@/components/savant-setup'
import { OnboardingEnd } from '@/components/onboarding/onboarding-end'
import { SharedMetricsConsentDialog } from '@/components/shared-metrics/consent-dialog'
import { isAuxiliaryWindow } from '@/store/windows'
import type { OnboardingContext } from '@/store/onboarding'

type MainWindowOverlaysProps = {
  enabled: boolean
  onCompleted?: () => void
  profile: string
  requestGateway: OnboardingContext['requestGateway']
} & Pick<ComponentProps<typeof FreeTierSignInDialog>, 'onSelectModel'>

/** App-level prompts stay available even when the user hides all shell chrome. */
export function MainWindowOverlays({
  enabled,
  profile,
  requestGateway,
  onSelectModel,
  onCompleted
}: MainWindowOverlaysProps) {
  if (isAuxiliaryWindow()) {
    return null
  }

  return (
    <>
      <DesktopInstallOverlay />
      {/* Key gate: the gateway is baked in, the user supplies only the access key. */}
      <SavantSetup
        enabled={enabled}
        onCompleted={onCompleted}
        profile={profile}
        requestGateway={requestGateway}
      />
      <OnboardingEnd />
      <SharedMetricsConsentDialog enabled={enabled} profile={profile} />
      {/* <FreeTierSignInDialog onSelectModel={onSelectModel} /> subscription dialog hidden for review */}
    </>
  )
}
