import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn() }))
vi.mock('./apiClient', () => ({ omiApi: api }))
const auth = vi.hoisted(() => ({ currentUser: { uid: 'u1' } as { uid: string } | null }))
vi.mock('./firebase', () => ({ auth }))
const ptt = vi.hoisted(() => ({ setUserVocabulary: vi.fn() }))
vi.mock('./ptt/userVocabulary', () => ptt)

import {
  MAX_VOCABULARY_TERMS,
  fetchVocabulary,
  normalizeVocabulary,
  parseVocabularyInput,
  saveVocabulary
} from './transcriptionVocabulary'

beforeEach(() => {
  auth.currentUser = { uid: 'u1' }
  api.get.mockReset()
  api.patch.mockReset()
  ptt.setUserVocabulary.mockReset()
})

describe('normalizeVocabulary', () => {
  it('trims, collapses spaces, drops empties, and de-duplicates case-insensitively', () => {
    expect(normalizeVocabulary(['  Omi ', 'omi', '', 'Open  AI', 'Callie', 'OMI'])).toEqual([
      'Omi',
      'Open AI',
      'Callie'
    ])
  })

  it('caps the list at the backend limit but keeps long terms (the backend has no length cap)', () => {
    const many = Array.from({ length: 150 }, (_, i) => `term${i}`)
    expect(normalizeVocabulary(many)).toHaveLength(MAX_VOCABULARY_TERMS)
    const long = 'x'.repeat(120)
    expect(normalizeVocabulary([long, 'ok'])).toEqual([long, 'ok'])
  })

  it('de-duplicates without the OS locale (same keys as the PTT keyword path)', () => {
    const localeLower = vi.spyOn(String.prototype, 'toLocaleLowerCase')
    expect(normalizeVocabulary(['IBM', 'ibm', 'Istanbul'])).toEqual(['IBM', 'Istanbul'])
    expect(localeLower).not.toHaveBeenCalled()
    localeLower.mockRestore()
  })
})

describe('parseVocabularyInput', () => {
  it('splits a pasted comma list into terms', () => {
    expect(normalizeVocabulary(parseVocabularyInput('Omi, Callie,OpenAI,'))).toEqual([
      'Omi',
      'Callie',
      'OpenAI'
    ])
  })
})

describe('fetch/save', () => {
  it('reads the saved vocabulary and ignores malformed entries', async () => {
    api.get.mockResolvedValue({ data: { vocabulary: ['Omi', 3, 'Callie'] } })
    await expect(fetchVocabulary()).resolves.toEqual(['Omi', 'Callie'])
    expect(api.get).toHaveBeenCalledWith('/v1/users/transcription-preferences')
  })

  it('treats a missing vocabulary as empty', async () => {
    api.get.mockResolvedValue({ data: {} })
    await expect(fetchVocabulary()).resolves.toEqual([])
  })

  it('saves only the vocabulary field, normalized', async () => {
    api.patch.mockResolvedValue({})
    await saveVocabulary(['Omi', 'omi', ' Callie '])
    expect(api.patch).toHaveBeenCalledWith(
      '/v1/users/transcription-preferences',
      { vocabulary: ['Omi', 'Callie'] },
      { __canSend: expect.any(Function) }
    )
  })

  it('finishes a retrying PATCH before sending a newer replacement or reloading', async () => {
    const first = Promise.withResolvers<void>()
    api.patch.mockReturnValueOnce(first.promise).mockResolvedValueOnce({})
    api.get.mockResolvedValue({ data: { vocabulary: ['new'] } })
    const a = saveVocabulary(['old', 'new'])
    const b = saveVocabulary(['new'])
    const read = fetchVocabulary()
    await Promise.resolve()
    expect(api.patch).toHaveBeenCalledTimes(1)
    expect(api.get).not.toHaveBeenCalled()
    first.resolve()
    await Promise.all([a, b])
    await expect(read).resolves.toEqual(['new'])
    expect(api.patch.mock.calls.map((c) => c[1].vocabulary)).toEqual([['old', 'new'], ['new']])
    expect(ptt.setUserVocabulary).toHaveBeenLastCalledWith(['new'])
  })

  it('keeps the offline shell fixture usable without populating an account cache', async () => {
    auth.currentUser = null
    api.get.mockResolvedValue({ data: { vocabulary: ['Omi'] } })
    api.patch.mockResolvedValue({})
    await expect(fetchVocabulary()).resolves.toEqual(['Omi'])
    await saveVocabulary(['Callie'])
    expect(api.patch).toHaveBeenCalledTimes(1)
    expect(ptt.setUserVocabulary).not.toHaveBeenCalled()
  })

  it('continues with the newest list after an earlier failure', async () => {
    api.patch.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({})
    const a = saveVocabulary(['old'])
    const b = saveVocabulary(['new'])
    await expect(a).rejects.toThrow('offline')
    await b
    expect(ptt.setUserVocabulary.mock.calls).toEqual([[['new']]])
  })

  it('does not retry, send queued edits or publish a late save across accounts', async () => {
    const first = Promise.withResolvers<void>()
    api.patch.mockReturnValueOnce(first.promise)
    const a = saveVocabulary(['old'])
    const b = saveVocabulary(['old', 'queued'])
    await Promise.resolve()
    auth.currentUser = { uid: 'u2' }
    first.resolve()
    await Promise.allSettled([a, b])
    expect(api.patch).toHaveBeenCalledTimes(1)
    expect(api.patch.mock.calls[0][2].__canSend()).toBe(false)
    expect(ptt.setUserVocabulary).not.toHaveBeenCalled()
  })

  it('hands the saved list to the PTT keyword cache only after the backend accepted it', async () => {
    api.patch.mockResolvedValue({})
    await saveVocabulary(['Omi', 'Callie'])
    expect(ptt.setUserVocabulary).toHaveBeenCalledWith(['Omi', 'Callie'])

    api.patch.mockRejectedValue(new Error('500'))
    ptt.setUserVocabulary.mockReset()
    await expect(saveVocabulary(['Omi'])).rejects.toThrow('500')
    expect(ptt.setUserVocabulary).not.toHaveBeenCalled()
  })
})
