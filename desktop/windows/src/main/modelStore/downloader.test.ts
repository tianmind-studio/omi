import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'crypto'
import { once } from 'events'
import { existsSync } from 'fs'
import { link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises'
import { createServer, type Server, type ServerResponse } from 'http'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import type { ModelDownloadProgress } from '../../shared/types'
import * as cache from './hfCache'
import * as registry from './registry'
import { downloadModel } from './downloader'

vi.mock('fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('fs/promises')>()
  return { ...fs, link: vi.fn(fs.link) }
})

vi.mock('electron', () => ({
  net: { fetch: (...args: Parameters<typeof fetch>) => fetch(...args) }
}))

const bytes = Buffer.alloc(256 * 1024, 42)
const offset = 4096
const entry = {
  ...registry.MODEL_REGISTRY[0],
  sizeBytes: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex')
}

describe('model transfers', () => {
  let root: string
  let part: string
  let target: string
  let server: Server
  let serve: (res: ServerResponse) => void
  let events: ModelDownloadProgress[]
  let ranges: (string | undefined)[]

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'omi-model-'))
    part = registry.modelPartPath(root, entry)
    target = registry.modelFilePath(root, entry)
    await mkdir(dirname(part), { recursive: true })
    vi.spyOn(cache, 'defaultCacheRoots').mockReturnValue([root])
    events = []
    ranges = []
    serve = (res) => res.end(bytes)
    server = createServer((req, res) => {
      ranges.push(req.headers.range)
      serve(res)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing test port')
    vi.spyOn(registry, 'hfDownloadUrl').mockReturnValue('http://127.0.0.1:' + address.port)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  })

  const run = (signal?: AbortSignal) => downloadModel(entry, root, (p) => events.push(p), signal)
  const digest = async () =>
    createHash('sha256')
      .update(await readFile(target))
      .digest('hex')

  it.each([206, 200])('resumes safely when Range returns %i', async (status) => {
    await writeFile(part, bytes.subarray(0, offset))
    serve = (res) => {
      if (status === 206) {
        res.writeHead(206, { 'Content-Range': 'bytes 4096-262143/262144' })
        res.end(bytes.subarray(offset))
      } else res.end(bytes)
    }
    await run()
    expect(ranges).toEqual(['bytes=4096-'])
    expect(events.at(-1)).toMatchObject({ phase: 'done', received: bytes.length })
    expect(await digest()).toBe(entry.sha256)
    expect(existsSync(part)).toBe(false)
    expect(events.every((p) => p.received <= p.total)).toBe(true)
  })

  it('rejects a mismatched range without appending to the saved prefix', async () => {
    await writeFile(part, bytes.subarray(0, offset))
    serve = (res) => {
      res.writeHead(206, { 'Content-Range': 'bytes 1-262143/262144' })
      res.end(bytes.subarray(1))
    }
    await run()
    expect(events.at(-1)?.phase).toBe('error')
    expect(existsSync(target)).toBe(false)
    expect((await stat(part)).size).toBe(offset)
  })

  it.each(['truncated', 'wrong hash'])('removes a %s download before a retry', async (failure) => {
    serve = (res) =>
      res.end(failure === 'truncated' ? bytes.subarray(0, offset) : Buffer.alloc(bytes.length, 3))
    await run()
    expect(events.at(-1)).toMatchObject({ phase: 'error', received: 0 })
    expect(existsSync(part)).toBe(false)
    expect(existsSync(target)).toBe(false)
    serve = (res) => res.end(bytes)
    await run()
    expect(ranges).toEqual([undefined, undefined])
    expect(await digest()).toBe(entry.sha256)
  })

  it('bounds progress notifications without losing verification or completion', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(100)
    await run()
    expect(events.map((p) => p.phase)).toEqual(['download', 'verify', 'done'])
  })

  it('closes a cancelled transfer and resumes from the bytes actually written', async () => {
    const controller = new AbortController()
    serve = (res) => {
      res.writeHead(200, { 'Content-Length': bytes.length })
      res.write(bytes.subarray(0, offset))
    }
    const downloading = run(controller.signal)
    await vi.waitFor(async () => expect((await stat(part)).size).toBe(offset))
    controller.abort()
    await downloading
    expect(events.filter((p) => p.phase === 'cancelled')).toEqual([
      { id: entry.id, phase: 'cancelled', received: offset, total: bytes.length }
    ])
    expect(events.at(-1)?.phase).toBe('cancelled')
    expect(existsSync(target)).toBe(false)
    serve = (res) => {
      res.writeHead(206, { 'Content-Range': 'bytes 4096-262143/262144' })
      res.end(bytes.subarray(offset))
    }
    await run()
    expect(ranges).toEqual([undefined, 'bytes=4096-'])
    expect(await digest()).toBe(entry.sha256)
  })

  it('does not promote a completed part when cancelled at verification', async () => {
    await writeFile(part, bytes)
    const controller = new AbortController()
    await downloadModel(
      entry,
      root,
      (p) => {
        events.push(p)
        if (p.phase === 'verify') controller.abort()
      },
      controller.signal
    )
    expect(events.map((p) => p.phase)).toEqual(['verify', 'cancelled'])
    expect(existsSync(target)).toBe(false)
    await run()
    expect(ranges).toEqual([])
    expect(await digest()).toBe(entry.sha256)
  })

  it('copies a cache hit through a verified part when hard links are unavailable', async () => {
    const [blob] = cache.cacheCandidates(root, entry)
    await mkdir(dirname(blob), { recursive: true })
    await writeFile(blob, bytes)
    vi.mocked(link).mockRejectedValueOnce(
      Object.assign(new Error('cross-device link'), { code: 'EXDEV' })
    )
    await run()
    expect(ranges).toEqual([])
    expect(await digest()).toBe(entry.sha256)
    expect(existsSync(part)).toBe(false)
    expect(events.some((p) => p.phase === 'cache' && p.received > 0)).toBe(true)
    expect(events.slice(-2).map((p) => p.phase)).toEqual(['verify', 'done'])
  })

  it('reuses a verified blob without a second copy or a network request', async () => {
    const [blob] = cache.cacheCandidates(root, entry)
    await mkdir(dirname(blob), { recursive: true })
    await writeFile(blob, bytes)
    await run()
    expect(ranges).toEqual([])
    expect(await digest()).toBe(entry.sha256)
    expect((await stat(target)).ino).toBe((await stat(blob)).ino)
    expect(events.map((p) => p.phase)).toEqual(['cache', 'done'])
  })
})
