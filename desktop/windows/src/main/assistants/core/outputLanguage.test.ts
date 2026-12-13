import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ fetch: vi.fn(), fallback: vi.fn() }))
vi.mock('electron', () => ({ net: { fetch: h.fetch } }))
vi.mock('../../observability/fallback', () => ({ recordFallback: h.fallback }))

import { setBackendSession, setTokenRefresher } from './session'
import {
  getUserLanguage,
  outputLanguageInstruction,
  resetUserLanguageCache,
  withOutputLanguage
} from './outputLanguage'

// Like session.test.ts, only the local claim decoder sees these synthetic values.
function session(uid = 'test-a', lifetime = 3600) {
  const claims = { user_id: uid, exp: Math.floor(Date.now() / 1000) + lifetime }
  return {
    apiBase: 'https://api.test',
    desktopApiBase: 'https://desktop.test',
    token: `h.${Buffer.from(JSON.stringify(claims)).toString('base64')}.s`
  }
}

const respond = (language: string | null): void => {
  h.fetch.mockResolvedValue({ ok: true, json: async () => ({ language }) })
}

beforeEach(() => {
  resetUserLanguageCache()
  h.fetch.mockReset()
  h.fallback.mockReset()
  setBackendSession(session())
})

afterEach(() => {
  setTokenRefresher(null)
  setBackendSession(null)
})

describe('outputLanguageInstruction', () => {
  it('names the language for non-English codes', () => {
    expect(outputLanguageInstruction('es')).toContain('Spanish (es)')
    expect(outputLanguageInstruction('pt-BR')).toContain('Portuguese (pt-BR)')
    expect(outputLanguageInstruction('ar')).toContain('Arabic (ar)')
    expect(outputLanguageInstruction('vi')).toContain('Vietnamese (vi)')
    expect(outputLanguageInstruction('es-419')).toContain('Spanish (es-419)')
    expect(outputLanguageInstruction('zh-Hant')).toContain('Chinese (zh-Hant)')
  })

  it('ignores malformed codes rather than putting arbitrary text in the prompt', () => {
    expect(outputLanguageInstruction('es\nnot a language')).toBeNull()
    expect(outputLanguageInstruction('zz')).toBeNull()
  })

  it('is null for English, multi, and unset', () => {
    for (const code of ['en', 'en-GB', 'multi', '', '  ', null, undefined]) {
      expect(outputLanguageInstruction(code)).toBeNull()
    }
  })
})

describe('withOutputLanguage', () => {
  it('appends the instruction for a Spanish account', async () => {
    respond('es')
    const prompt = await withOutputLanguage('BASE')
    expect(prompt.startsWith('BASE\n\nIMPORTANT:')).toBe(true)
    expect(prompt).toContain('Spanish (es)')
  })

  it('leaves the prompt unchanged for English, signed-out, and failed lookups', async () => {
    respond('en')
    expect(await withOutputLanguage('BASE')).toBe('BASE')

    resetUserLanguageCache()
    setBackendSession(null)
    expect(await withOutputLanguage('BASE')).toBe('BASE')

    setBackendSession(session())
    h.fetch.mockRejectedValue(new Error('offline'))
    expect(await withOutputLanguage('BASE')).toBe('BASE')
  })
})

describe('getUserLanguage', () => {
  it('reads the language with a refreshed session when the original has expired', async () => {
    setBackendSession(session('test-a', -60))
    const fresh = session()
    setTokenRefresher(async () => fresh)
    respond('ar')
    expect(await withOutputLanguage('BASE')).toContain('Arabic (ar)')
    expect(h.fetch).toHaveBeenCalledTimes(1)
    expect(h.fetch).toHaveBeenCalledWith(
      'https://api.test/v1/users/language',
      expect.objectContaining({ headers: { Authorization: 'Bearer ' + fresh.token } })
    )
  })

  it('retries a 401 once with the new session instead of caching an English fallback', async () => {
    setTokenRefresher(async () => session('test-a', 7200))
    h.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }))
    respond('vi')
    expect(await getUserLanguage()).toBe('vi')
    expect(h.fetch).toHaveBeenCalledTimes(2)
  })

  it('does not send a previous account lookup after a refresh changes accounts', async () => {
    setBackendSession(session('test-a', -60))
    setTokenRefresher(async () => session('test-b'))
    respond('ja')
    expect(await getUserLanguage()).toBeNull()
    expect(h.fetch).not.toHaveBeenCalled()
    expect(await getUserLanguage()).toBe('ja')
  })

  it('caches a successful read for an hour', async () => {
    respond('es')
    expect(await getUserLanguage(0)).toBe('es')
    expect(await getUserLanguage(59 * 60_000)).toBe('es')
    expect(h.fetch).toHaveBeenCalledTimes(1)

    respond('fr')
    expect(await getUserLanguage(61 * 60_000)).toBe('fr')
    expect(h.fetch).toHaveBeenCalledTimes(2)
  })

  it('remembers a failed lookup for a minute instead of retrying on every run', async () => {
    h.fetch.mockResolvedValue({ ok: false })
    expect(await getUserLanguage(0)).toBeNull()
    respond('de')
    expect(await getUserLanguage(30_000)).toBeNull()
    expect(h.fetch).toHaveBeenCalledTimes(1)
    expect(h.fallback).toHaveBeenCalledTimes(1)
    expect(h.fallback).toHaveBeenCalledWith({
      component: 'backend_fetch',
      from: 'account_language',
      to: 'default_prompt',
      reason: 'other',
      outcome: 'degraded'
    })
    expect(await getUserLanguage(61_000)).toBe('de')
    expect(h.fetch).toHaveBeenCalledTimes(2)

    resetUserLanguageCache()
    h.fetch.mockReset().mockRejectedValue(new Error('timeout'))
    expect(await getUserLanguage(0)).toBeNull()
    expect(await getUserLanguage(10_000)).toBeNull()
    expect(h.fetch).toHaveBeenCalledTimes(1)
  })

  it('never serves the previous account’s language after a session change', async () => {
    respond('es')
    expect(await getUserLanguage(0)).toBe('es')
    setBackendSession(session('test-b'))
    respond('en')
    expect(await getUserLanguage(1_000)).toBe('en')
    expect(h.fetch).toHaveBeenCalledTimes(2)
  })

  it('does not file a lookup that finished after a session change under the new account', async () => {
    let land: (v: unknown) => void = () => {}
    h.fetch.mockReturnValueOnce(new Promise((r) => (land = r)))
    const stale = getUserLanguage(0)
    setBackendSession(session('test-b'))
    land({ ok: true, json: async () => ({ language: 'es' }) })
    expect(await stale).toBeNull()
    respond('en')
    expect(await getUserLanguage(1_000)).toBe('en')
  })

  it('shares one request between assistants asking at the same time', async () => {
    let land: (v: unknown) => void = () => {}
    h.fetch.mockReturnValueOnce(new Promise((r) => (land = r)))
    const calls = Array.from({ length: 5 }, () => getUserLanguage(0))
    land({ ok: true, json: async () => ({ language: 'es' }) })
    expect(await Promise.all(calls)).toEqual(['es', 'es', 'es', 'es', 'es'])
    expect(h.fetch).toHaveBeenCalledTimes(1)
  })
})
