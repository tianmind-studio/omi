import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelDownloadProgress } from '../../shared/types'
import { MODEL_REGISTRY } from '../modelStore/registry'
import { deleteModel, downloadModel } from '../modelStore/downloader'
import { registerModelManagerHandlers } from './models'

const { handlers, send } = vi.hoisted(() => ({
  handlers: new Map<string, (e: unknown, id: string) => unknown>(),
  send: vi.fn<(channel: string, progress: ModelDownloadProgress) => void>()
}))
vi.mock('electron', () => ({
  app: { getPath: () => '/fixture' },
  ipcMain: {
    handle: (name: string, handler: (e: unknown, id: string) => unknown) =>
      handlers.set(name, handler)
  },
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send } }] }
}))
vi.mock('../modelStore/downloader', () => ({ downloadModel: vi.fn(), deleteModel: vi.fn() }))

describe('model transfer ownership', () => {
  const { id, sizeBytes } = MODEL_REGISTRY[0]
  const invoke = (name: string) => handlers.get('models:' + name)!(null, id)

  beforeEach(() => {
    vi.clearAllMocks()
    registerModelManagerHandlers()
  })

  it('holds the slot until cancellation settles and broadcasts one terminal event', async () => {
    let release!: () => void
    const closed = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.mocked(downloadModel)
      .mockImplementationOnce(async (_entry, _dir, emit, signal) => {
        await closed
        expect(signal?.aborted).toBe(true)
        emit({ id, phase: 'cancelled', received: 73, total: sizeBytes })
      })
      .mockImplementation(async (_entry, _dir, emit) => {
        emit({ id, phase: 'done', received: sizeBytes, total: sizeBytes })
      })
    const first = invoke('download')
    invoke('cancel')
    const retry = invoke('download')
    const deletion = invoke('delete')
    release()
    expect(await first).toEqual({ ok: false, error: 'cancelled' })
    expect(await retry).toEqual({ ok: false, error: 'already downloading' })
    expect(await deletion).toEqual({ ok: false, error: 'already downloading' })
    expect(downloadModel).toHaveBeenCalledTimes(1)
    invoke('cancel')
    expect(send.mock.calls.map(([, p]) => p)).toEqual([
      { id, phase: 'cancelled', received: 73, total: sizeBytes }
    ])
    expect(await invoke('download')).toEqual({ ok: true })
  })

  it('does not start a writer while the model directory is being deleted', async () => {
    let finish!: () => void
    vi.mocked(deleteModel).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve
      })
    )
    const deletion = invoke('delete')
    const retry = invoke('download')
    const repeat = invoke('delete')
    finish()
    expect(await deletion).toEqual({ ok: true })
    expect(await retry).toEqual({ ok: false, error: 'deleting model' })
    expect(await repeat).toEqual({ ok: false, error: 'deleting model' })
    expect(deleteModel).toHaveBeenCalledTimes(1)
  })
})
