import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AgentConfigFields } from '@/app/settings/agent-config-fields'
import { useAgentSettingsLayoutCopy } from '@/app/agent-settings/settings-layout-copy'
import type { ConfigFieldSchema } from '@/types/hermes'

vi.mock('@/i18n', async importOriginal => {
  const actual = await importOriginal<typeof import('@/i18n')>()
  return { ...actual, useI18n: () => ({ locale: 'ru', t: actual.TRANSLATIONS.ru }) }
})

afterEach(cleanup)

function CopyProbe() {
  const c = useAgentSettingsLayoutCopy()
  return <div data-testid="provider-copy">{c.rows['memory.provider'].join(' | ')}</div>
}

describe('agent memory & context page', () => {
  it('mounts MEMORY.md/USER.md inline between memory toggles and Long chats and hides duplicate limit fields', () => {
    const fields: [string, ConfigFieldSchema][] = [
      ['memory.memory_enabled', { type: 'boolean', description: '' } as ConfigFieldSchema],
      ['memory.user_profile_enabled', { type: 'boolean', description: '' } as ConfigFieldSchema],
      ['memory.provider', { type: 'select', description: '', options: [''] } as ConfigFieldSchema],
      ['memory.memory_char_limit', { type: 'number', description: '' } as ConfigFieldSchema],
      ['memory.user_char_limit', { type: 'number', description: '' } as ConfigFieldSchema],
      ['compression.enabled', { type: 'boolean', description: '' } as ConfigFieldSchema]
    ]

    render(
      <>
        <CopyProbe />
        <AgentConfigFields
          fields={fields}
          inlineExtra={<div data-testid="builtin-memory-block">MEMORY.md USER.md</div>}
          renderField={([key]) => <div data-testid={`field-${key}`}>{key}</div>}
          sectionId="memory"
        />
      </>
    )

    const block = screen.getByTestId('builtin-memory-block')
    const memoryToggle = screen.getByTestId('field-memory.memory_enabled')
    const compression = screen.getByTestId('field-compression.enabled')
    expect(memoryToggle.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(block.compareDocumentPosition(compression) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByTestId('field-memory.memory_char_limit')).toBeNull()
    expect(screen.queryByTestId('field-memory.user_char_limit')).toBeNull()

    expect(screen.getByTestId('provider-copy').textContent).toContain(
      'Дополнительная база знаний поверх встроенных MEMORY.md и USER.md.'
    )
    expect(screen.getByTestId('provider-copy').textContent).toContain('Дополнительный провайдер памяти')
  })

  it('uses the clarified built-in provider option label in the ru locale', async () => {
    const actual = await vi.importActual<typeof import('@/i18n')>('@/i18n')
    expect(actual.TRANSLATIONS.ru.settings.config.builtinOnly).toBe('Только встроенная память')
    expect(actual.TRANSLATIONS.ru.settings.memoryLayers.charLimit).toBe('Лимит символов')
  })
})
