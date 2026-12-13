import { createHash } from 'crypto'
import { net } from 'electron'
import { createReadStream, createWriteStream } from 'fs'
import { link, mkdir, readFile, realpath, rename, rm, stat } from 'fs/promises'
import { pipeline } from 'stream/promises'
import type { ModelEntry, ModelDownloadProgress } from '../../shared/types'
import { hfDownloadUrl, modelDir, modelFilePath, modelPartPath } from './registry'
import { cacheCandidates, defaultCacheRoots, planResume, refPath } from './hfCache'

type Emit = (p: ModelDownloadProgress) => void

async function sizeOf(path: string): Promise<number> {
  try {
    return (await stat(path)).size
  } catch {
    return 0
  }
}

async function matches(path: string, entry: ModelEntry, signal?: AbortSignal): Promise<boolean> {
  if (!entry.sha256) {
    const size = await sizeOf(path)
    return (
      size > 0 && (!entry.sizeBytes || Math.abs(size - entry.sizeBytes) <= entry.sizeBytes * 0.05)
    )
  }
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk)
  return hash.digest('hex') === entry.sha256
}

async function cachedFile(entry: ModelEntry, signal?: AbortSignal): Promise<string | undefined> {
  for (const root of defaultCacheRoots()) {
    const commit = await readFile(refPath(root, entry), 'utf8').catch(() => '')
    for (const candidate of cacheCandidates(root, entry, commit.trim())) {
      signal?.throwIfAborted()
      // Snapshot entries can be symlinks. Link the verified blob, not its relative symlink.
      const path = await realpath(candidate).catch(() => undefined)
      if (path && (await matches(path, entry, signal))) return path
    }
  }
  return undefined
}

async function transfer(
  source: AsyncIterable<Uint8Array>,
  part: string,
  start: number,
  report: (received: number) => void,
  signal?: AbortSignal
): Promise<void> {
  const out = createWriteStream(part, { flags: start ? 'a' : 'w' })
  const closed = new Promise<void>((resolve) => out.once('close', resolve))
  let received = start
  let lastUpdate = -Infinity
  try {
    await pipeline(
      source,
      async function* (chunks) {
        for await (const chunk of chunks) {
          received += chunk.byteLength
          const now = performance.now()
          if (now - lastUpdate >= 100) {
            report(received)
            lastUpdate = now
          }
          yield chunk
        }
      },
      out,
      { signal }
    )
  } finally {
    // An aborted pipeline can reject before Windows releases the file handle.
    out.destroy()
    await closed
  }
}

/** Reuse verified HF cache bytes, or resume a download and verify before promotion. */
export async function downloadModel(
  entry: ModelEntry,
  userDataDir: string,
  emit: Emit,
  signal?: AbortSignal
): Promise<void> {
  const target = modelFilePath(userDataDir, entry)
  const part = modelPartPath(userDataDir, entry)
  const report = (phase: ModelDownloadProgress['phase'], received: number, error?: string): void =>
    emit({ id: entry.id, phase, received, total: entry.sizeBytes, ...(error ? { error } : {}) })
  let discardOnError = false
  try {
    await mkdir(modelDir(userDataDir, entry), { recursive: true })
    signal?.throwIfAborted()
    const installed = await sizeOf(target)
    if (installed) return report('done', installed)

    const cached = await cachedFile(entry, signal)
    signal?.throwIfAborted()
    if (cached) {
      report('cache', 0)
      signal?.throwIfAborted()
      const linked = await link(cached, target).then(
        () => true,
        () => false
      )
      if (linked) {
        await rm(part, { force: true }).catch(() => {})
        return report('done', entry.sizeBytes)
      }
      // Cross-volume and non-linkable caches still get progress and atomic promotion.
      discardOnError = true
      await transfer(createReadStream(cached), part, 0, (n) => report('cache', n), signal)
    } else {
      const resume = planResume(await sizeOf(part), entry.sizeBytes)
      if (!resume.complete) {
        const headers = resume.rangeHeader ? { Range: resume.rangeHeader } : undefined
        const res = await net.fetch(hfDownloadUrl(entry), { headers, signal })
        if (res.status !== 200 && res.status !== 206) {
          await res.body?.cancel()
          throw new Error('HTTP ' + res.status)
        }
        if (!res.body) throw new Error('no body')
        if (res.status === 206) {
          const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(
            res.headers.get('content-range') ?? ''
          )
          if (!range || Number(range[1]) !== resume.start || Number(range[2]) < resume.start) {
            await res.body.cancel()
            throw new Error('Unexpected Content-Range')
          }
        }
        // A server ignoring Range returns a complete 200. Never append it to the prefix.
        const start = res.status === 206 ? resume.start : 0
        discardOnError = true
        await transfer(
          res.body as unknown as AsyncIterable<Uint8Array>,
          part,
          start,
          (n) => report('download', n),
          signal
        )
      }
    }

    signal?.throwIfAborted()
    const size = await sizeOf(part)
    report('verify', size)
    discardOnError = true
    if (!(await matches(part, entry, signal)))
      throw new Error(entry.sha256 ? 'sha256 mismatch' : 'size mismatch')
    signal?.throwIfAborted()
    discardOnError = false
    await rename(part, target)
    report('done', size)
  } catch (e) {
    if (signal?.aborted) return report('cancelled', await sizeOf(part))
    if (discardOnError) await rm(part, { force: true }).catch(() => {})
    report('error', await sizeOf(part), (e as Error).message)
  }
}

export async function deleteModel(entry: ModelEntry, userDataDir: string): Promise<void> {
  await rm(modelDir(userDataDir, entry), { recursive: true, force: true })
}
