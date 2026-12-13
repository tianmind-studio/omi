// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  addPendingConversation,
  clearPendingConversations,
  conversationsCache,
  invalidateConversationsCache
} from '../lib/pageCache'
import {
  clearAllPersistedCaches,
  readPersistedCache,
  writePersistedCache
} from '../lib/persistentCache'
import { Conversations } from './Conversations'

const { get, retry } = vi.hoisted(() => ({ get: vi.fn(), retry: vi.fn() }))
vi.mock('../lib/apiClient', () => ({ omiApi: { get } }))
vi.mock('../lib/conversations/folders', () => ({
  loadCachedFolders: async () => [],
  fetchFolders: async () => []
}))
vi.mock('../lib/sync/conversationSync', () => ({ retryUnsyncedConversations: retry }))
vi.mock('../lib/sync/backfill', () => ({ backfillCandidates: () => [] }))

function showList(): void {
  render(
    <MemoryRouter initialEntries={['/conversations']}>
      <Conversations />
    </MemoryRouter>
  )
}

const row = (id: string) => ({ id, created_at: '2026-07-01T00:00:00Z', structured: { title: id } })
const first = { data: [row('Recent')], headers: { 'x-omi-has-more': 'true' } }
const last = { data: [row('Recent'), row('Older')] }
const uidKey = 'omi.lastSignedInUid'

beforeEach(() => {
  localStorage.setItem(uidKey, 'test-a')
  vi.stubGlobal('omi', { listLocalConversations: vi.fn().mockResolvedValue([]) })
  get.mockReset()
  retry.mockReset().mockResolvedValue(false)
})

afterEach(() => {
  cleanup()
  clearPendingConversations()
  invalidateConversationsCache()
  localStorage.clear()
  vi.unstubAllGlobals()
})

describe('Conversations pagination', () => {
  it('paints early but only caches, persists and retries sync once all pages arrive', async () => {
    let finish!: (page: typeof last) => void
    get.mockResolvedValueOnce(first).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      })
    )
    showList()
    await screen.findByText('Recent')
    await act(async () => {
      addPendingConversation('Local draft')
    })
    expect(conversationsCache.loaded).toBe(false)
    expect(readPersistedCache('conversations')).toBeNull()
    expect(retry).not.toHaveBeenCalled()
    await act(async () => finish(last))
    expect(screen.getAllByText('Recent')).toHaveLength(1)
    expect(conversationsCache.loaded).toBe(true)
    expect(readPersistedCache('conversations')).toEqual([
      expect.objectContaining({ id: 'Recent' }),
      expect.objectContaining({ id: 'Older' })
    ])
    expect(retry).toHaveBeenCalledTimes(1)
    fireEvent.change(screen.getByPlaceholderText(/Search conversations/), {
      target: { value: 'Older' }
    })
    expect(screen.getByText('Older')).toBeTruthy()
    expect(screen.queryByText('Recent')).toBeNull()
  })

  it('keeps the cold-start snapshot intact when the second page fails', async () => {
    const saved = [
      { id: 'old', title: 'Saved', source: 'cloud', preview: '', subtitle: '', sortAt: 1 }
    ]
    writePersistedCache('conversations', saved)
    get.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('offline'))
    showList()
    await screen.findByText(/Some conversations could not be loaded/)
    expect(screen.getByText('Saved')).toBeTruthy()
    expect(screen.queryByText('Recent')).toBeNull()
    expect(conversationsCache).toMatchObject({ loaded: false, rows: saved })
    expect(readPersistedCache('conversations')).toEqual(saved)
    expect(retry).not.toHaveBeenCalled()
  })

  it('keeps a truncated result visible but incomplete until a successful retry', async () => {
    get
      .mockResolvedValueOnce({ ...first, headers: { 'x-omi-list-truncated': 'true' } })
      .mockResolvedValueOnce(last)
    showList()
    await screen.findByText('Recent')
    expect(conversationsCache.rows).toBeNull()
    expect(readPersistedCache('conversations')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('Older')
    expect(screen.queryByText(/Some conversations could not be loaded/)).toBeNull()
    expect(conversationsCache.rows).toHaveLength(2)
  })

  it('does not republish the previous list during sign-out cache teardown', async () => {
    get.mockResolvedValueOnce(last)
    showList()
    await screen.findByText('Older')
    await act(async () => {
      invalidateConversationsCache()
      clearPendingConversations()
      clearAllPersistedCaches()
    })
    expect(conversationsCache.loaded).toBe(false)
    expect(conversationsCache.rows).toBeNull()
    expect(readPersistedCache('conversations')).toBeNull()
  })

  it('ignores local reads that finish after the list has unmounted', async () => {
    let finish!: () => void
    vi.mocked(window.omi.listLocalConversations).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve([])
      })
    )
    get.mockResolvedValueOnce(last)
    showList()
    await waitFor(() => expect(window.omi.listLocalConversations).toHaveBeenCalledTimes(1))
    cleanup()
    await act(async () => finish())
    expect(retry).not.toHaveBeenCalled()
    expect(conversationsCache.rows).toBeNull()
  })

  it('drops a late page from the previous account before accessing the new local store', async () => {
    let finish!: (page: typeof last) => void
    get.mockResolvedValueOnce(first).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      })
    )
    showList()
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2))
    localStorage.setItem(uidKey, 'test-b')
    expect(get.mock.calls[1][1].__canSend()).toBe(false)
    await act(async () => finish(last))
    expect(window.omi.listLocalConversations).toHaveBeenCalledTimes(1)
    expect(retry).not.toHaveBeenCalled()
    expect(conversationsCache.rows).toBeNull()
    expect(readPersistedCache('conversations')).toBeNull()
    expect(screen.queryByText('Older')).toBeNull()
  })
})
