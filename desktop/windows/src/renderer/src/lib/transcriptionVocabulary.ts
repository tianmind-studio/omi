// Custom transcription vocabulary: names, brands, and jargon the speech model should
// expect. Stored on the account (PATCH /v1/users/transcription-preferences) — the
// backend loads it when each /v4/listen session starts and passes it to the STT
// provider as keywords, so no listen/PTT parameter is needed here. Shared with the
// macOS and mobile clients. Mac reference: SettingsContentView+Transcription.swift.
import type { AxiosRequestConfig } from 'axios'
import { omiApi } from './apiClient'
import { auth } from './firebase'
import { setUserVocabulary } from './ptt/userVocabulary'

/** Backend cap (database/users.set_user_transcription_preferences). The backend and
 *  macOS put no limit on a term's length, so neither do we. */
export const MAX_VOCABULARY_TERMS = 100

/** Trim, drop empties, de-duplicate case-insensitively (first spelling wins; plain
 *  toLowerCase like the PTT keyword path, so the result never depends on the OS
 *  locale), and cap at the backend's 100-term limit. */
export function normalizeVocabulary(terms: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of terms) {
    const term = raw.replace(/\s+/g, ' ').trim()
    if (!term) continue
    const key = term.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(term)
    if (out.length === MAX_VOCABULARY_TERMS) break
  }
  return out
}

/** Split a typed entry on commas so pasting "Omi, Callie, OpenAI" adds three terms. */
export function parseVocabularyInput(input: string): string[] {
  return input.split(',')
}

// The endpoint replaces the entire list. A retry of an older PATCH must finish
// before a newer edit, even if Settings was closed and reopened in between.
let pending: { owner: typeof auth.currentUser; done: Promise<void> } | null = null

export async function fetchVocabulary(): Promise<string[]> {
  const owner = auth.currentUser
  if (pending?.owner === owner) await pending.done.catch(() => {})
  if (auth.currentUser !== owner) throw new Error('Vocabulary account changed')
  const res = await omiApi.get<{ vocabulary?: unknown }>('/v1/users/transcription-preferences')
  if (auth.currentUser !== owner) throw new Error('Vocabulary account changed')
  const list = Array.isArray(res.data?.vocabulary) ? res.data.vocabulary : []
  return normalizeVocabulary(list.filter((t): t is string => typeof t === 'string'))
}

export async function saveVocabulary(terms: readonly string[]): Promise<void> {
  const owner = auth.currentUser
  const vocabulary = normalizeVocabulary(terms)
  const previous = pending?.owner === owner ? pending.done : null
  const uid = owner?.uid
  const canSend = (): boolean => auth.currentUser === owner && owner?.uid === uid
  const write = async (): Promise<void> => {
    // A failed predecessor doesn't invalidate this complete replacement.
    if (previous) await previous.catch(() => {})
    if (!canSend()) throw new Error('Vocabulary account changed')
    const config: AxiosRequestConfig & { __canSend: () => boolean } = { __canSend: canSend }
    await omiApi.patch('/v1/users/transcription-preferences', { vocabulary }, config)
    if (uid && canSend()) setUserVocabulary(vocabulary)
  }
  const done = write()
  pending = { owner, done }
  try {
    await done
  } finally {
    if (pending?.done === done) pending = null
  }
}
