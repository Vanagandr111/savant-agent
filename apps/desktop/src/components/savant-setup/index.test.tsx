import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'

import { SavantSetup } from '@/components/savant-setup'
import { $desktopOnboarding, type OnboardingContext } from '@/store/onboarding'

const requestGateway = (async () => undefined) as OnboardingContext['requestGateway']

describe('SavantSetup account form', () => {
  beforeEach(() => {
    $desktopOnboarding.set({ ...$desktopOnboarding.get(), configured: false })
  })

  it('shows the form when Accounts and tariff asked for a sign-in', () => {
    $desktopOnboarding.set({ ...$desktopOnboarding.get(), configured: true })

    render(
      <SavantSetup
        enabled
        onRequestClose={() => undefined}
        profile="default"
        requestGateway={requestGateway}
      />
    )

    expect(screen.getByText('Подключение Savant')).toBeTruthy()
    expect(screen.getByLabelText('Почта')).toBeTruthy()
    expect(screen.getByLabelText('Пароль')).toBeTruthy()
  })

  it('stays hidden behind a configured install without the account flow', () => {
    $desktopOnboarding.set({ ...$desktopOnboarding.get(), configured: true })

    const { container } = render(
      <SavantSetup enabled profile="default" requestGateway={requestGateway} />
    )

    expect(container.textContent).not.toContain('Подключение Savant')
  })
})
