import { describe, expect, it, vi } from 'vitest'

const { mockHermes } = vi.hoisted(() => ({ mockHermes: vi.fn() }))

vi.mock('@/api/client', () => ({
  connectionScoped: () => ({}),
  hermesApi: (...args: unknown[]) => mockHermes(...args),
  profileScoped: () => ({})
}))

import { en } from '@/i18n/en'
import { ruOverrides } from '@/i18n/ru'

import {
  getAtlasAudit,
  getAtlasSessionDay,
  getAtlasSessionSubject,
  getAtlasSessionsOverview,
  getLibrarianPending,
  getLibrarianStatus,
  postLibrarianEvolve,
  postLibrarianIngest,
  postLibrarianLint,
  postPendingDecision
} from '@/api/atlas'

describe('atlas API client', () => {
  it('calls the exact session overlay endpoints', async () => {
    mockHermes.mockResolvedValue({ ok: true })
    await getAtlasSessionsOverview({ core: 'alpha', limit: 12 })
    const overviewCall = mockHermes.mock.calls.at(-1)?.[0] as { path: string }
    expect(overviewCall.path).toContain('/api/atlas/sessions/overview?')
    expect(overviewCall.path).toContain('limit=12')
    expect(overviewCall.path).toContain('core=alpha')

    await getAtlasSessionDay('2026-12-18', { core: 'alpha' })
    const dayCall = mockHermes.mock.calls.at(-1)?.[0] as { path: string }
    expect(dayCall.path).toContain('/api/atlas/sessions/days/2026-12-18')
    expect(dayCall.path).toContain('core=alpha')

    await getAtlasSessionSubject('parser', { cwd: '/work/alpha' })
    const subjectCall = mockHermes.mock.calls.at(-1)?.[0] as { path: string }
    expect(subjectCall.path).toContain('/api/atlas/sessions/subjects/parser')
    expect(subjectCall.path).toContain('cwd=%2Fwork%2Falpha')

    await getAtlasAudit()
    const auditCall = mockHermes.mock.calls.at(-1)?.[0] as { path: string }
    expect(auditCall.path).toBe('/api/atlas/audit')

    await postLibrarianIngest({ core: 'alpha', source: 'ui' })
    const ingestCall = mockHermes.mock.calls.at(-1)?.[0] as { path: string; method: string; body: Record<string, unknown> }
    expect(ingestCall.path).toBe('/api/atlas/librarian/ingest')
    expect(ingestCall.method).toBe('POST')
    expect(ingestCall.body.core).toBe('alpha')

    await postLibrarianLint({ core: 'alpha', fix_index: true, use_llm: true })
    const lintCall = mockHermes.mock.calls.at(-1)?.[0] as { path: string; method: string; body: Record<string, unknown> }
    expect(lintCall.path).toBe('/api/atlas/librarian/lint')
    expect(lintCall.body.fix_index).toBe(true)
    expect(lintCall.body.use_llm).toBe(true)

    await getLibrarianStatus({ core: 'alpha' })
    const statusCall = mockHermes.mock.calls.at(-1)?.[0] as { path: string }
    expect(statusCall.path).toContain('/api/atlas/librarian/status?core=alpha')

    await postLibrarianEvolve({ core: 'alpha', use_llm: true })
    const evolveCall = mockHermes.mock.calls.at(-1)?.[0] as { path: string; method: string; body: Record<string, unknown> }
    expect(evolveCall.path).toBe('/api/atlas/librarian/evolve')
    expect(evolveCall.method).toBe('POST')
    expect(evolveCall.body.use_llm).toBe(true)

    await getLibrarianPending({ include_all: true })
    const pendingCall = mockHermes.mock.calls.at(-1)?.[0] as { path: string }
    expect(pendingCall.path).toContain('/api/atlas/librarian/pending?')
    expect(pendingCall.path).toContain('include_all=true')

    await postPendingDecision('p_abc123', 'approve')
    const approveCall = mockHermes.mock.calls.at(-1)?.[0] as { path: string; method: string }
    expect(approveCall.path).toBe('/api/atlas/librarian/pending/p_abc123/approve')
    expect(approveCall.method).toBe('POST')
  })
})

describe('atlas i18n contract', () => {
  it('has the same atlas keys in English and Russian', () => {
    expect(Object.keys(ruOverrides.atlas).sort()).toEqual(Object.keys(en.atlas).sort())
  })

  it('uses functions for dynamic copy keys', () => {
    expect(typeof en.atlas.degree).toBe('function')
    expect(typeof ruOverrides.atlas.linkUnresolved).toBe('function')
    expect(en.atlas.degree(3)).toContain('3')
  })
})
