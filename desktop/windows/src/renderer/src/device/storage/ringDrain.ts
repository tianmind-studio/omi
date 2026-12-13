/**
 * Drains the device ring buffer (firmware 3.0.20 and later).
 *
 * The invariant this module exists to protect: the device's read pointer is
 * only advanced after the transfer reported success AND every chunk was
 * durably stored. Advancing earlier tells the device the audio is safe when it
 * is not, and the ring will overwrite it. A lost advance ACK is ambiguous: the
 * next attempt starts from a fresh device snapshot.
 *
 * Ported from Flutter `ring_storage_sync.dart`.
 */

import {
  RingRecordReassembler,
  encodeRingAdvance,
  encodeRingInfo,
  encodeRingRead,
  encodeStorageStop,
  parseRingNotification,
  parseRingStatus,
  unpackPayload,
  PAYLOAD_BYTES,
  RING_RECORD_BYTES,
  type RingNotification,
  type RingStatus
} from './storageProtocol'
import { DeviceTransportError } from '../transport/deviceTransport'
import { StorageChunker, stampFrames, type DrainedChunk } from './storageChunker'

/** First data must arrive within this or the device is not responding. */
export const FIRST_DATA_TIMEOUT_MS = 5_000
/** A whole ring drain may not exceed this. */
export const DRAIN_TIMEOUT_MS = 30 * 60_000

export interface StorageTransport {
  /** Writes a command to the storage control characteristic. */
  writeCommand(bytes: Uint8Array): Promise<void>
  /** Reads the storage status characteristic. */
  readStatus(): Promise<Uint8Array>
  /** Subscribes to control-characteristic notifications; returns unsubscribe. */
  subscribe(onNotification: (bytes: Uint8Array) => void): () => void
  /** Injectable so tests drive timeouts without waiting. */
  sleep: (ms: number, signal: AbortSignal) => Promise<'elapsed' | 'aborted'>
  now: () => number
}

// A GATT write response confirms delivery, not execution. The storage worker
// reports INFO and ADVANCE separately on the notification characteristic.
async function requestControl<K extends 'info' | 'ack'>(
  transport: StorageTransport,
  command: Uint8Array,
  kind: K
): Promise<Extract<RingNotification, { kind: K }>> {
  const abort = new AbortController()
  let unsubscribe = (): void => undefined
  const reply = new Promise<Extract<RingNotification, { kind: K }>>((resolve) => {
    unsubscribe = transport.subscribe((raw) => {
      const event = parseRingNotification(raw)
      if (event?.kind === kind) resolve(event as Extract<RingNotification, { kind: K }>)
    })
  })
  try {
    await transport.writeCommand(command)
    const result = await Promise.race([
      reply,
      transport.sleep(FIRST_DATA_TIMEOUT_MS, abort.signal).then(() => null)
    ])
    if (result === null) throw new Error(`device did not confirm ${kind}`)
    return result
  } finally {
    abort.abort()
    unsubscribe()
  }
}

export interface DrainSink {
  /** Persists one chunk. Must only resolve once the audio is durable. */
  persist: (chunk: DrainedChunk) => Promise<void>
}

export interface RingDrainOptions {
  transport: StorageTransport
  sink: DrainSink
  framesPerSecond: number
  onProgress?: (progress: { records: number; chunks: number; bytes: number }) => void
  /** Polled between records so the user can stop a long transfer. Stopping
   *  ends the drain as `incomplete`, which leaves the read pointer where it
   *  was, so nothing that was already read is lost. */
  shouldStop?: () => boolean
  /** Nominal encoded frame length, used only to estimate how far back the
   *  unread region started when the device clock cannot be trusted. */
  frameLengthBytes?: number
  /** Seconds of audio per stored chunk; defaults to the stored-audio size. */
  chunkSeconds?: number
}

export type RingDrainResult =
  | { kind: 'idle'; reason: 'nothing-to-read' | 'unsupported' }
  | { kind: 'drained'; records: number; chunks: number; advancedTo: bigint }
  /** Audio was read but not committed; the device still holds it. */
  | { kind: 'incomplete'; reason: string; records: number; chunks: number }

export class RingDrain {
  private readonly reassembler = new RingRecordReassembler()

  constructor(private readonly options: RingDrainOptions) {}

  /** Reads the status characteristic; null when this is not a ring firmware. */
  async status(): Promise<RingStatus | null> {
    try {
      return parseRingStatus(await this.options.transport.readStatus())
    } catch (error) {
      if (error instanceof DeviceTransportError && error.kind === 'characteristicNotFound') {
        return null
      }
      throw error
    }
  }

  async drain(knownStatus?: RingStatus): Promise<RingDrainResult> {
    const { transport, sink } = this.options
    const status = knownStatus ?? (await this.status())
    if (status === null) return { kind: 'idle', reason: 'unsupported' }
    if (status.unreadPackets === 0) return { kind: 'idle', reason: 'nothing-to-read' }

    // Kill any transfer left in flight by an interrupted session before
    // starting: the device would otherwise interleave its records with ours.
    await transport.writeCommand(encodeStorageStop()).catch(() => undefined)

    let info: Extract<RingNotification, { kind: 'info' }>
    try {
      info = await requestControl(transport, encodeRingInfo(), 'info')
    } catch (error) {
      await transport.writeCommand(encodeStorageStop()).catch(() => undefined)
      const reason = error instanceof Error ? error.message : String(error)
      return { kind: 'incomplete', reason, records: 0, chunks: 0 }
    }
    // A count of zero means "all available" on the wire, not an empty snapshot.
    const count = Number(info.writeSeq - info.readSeq)
    if (count === 0) return { kind: 'idle', reason: 'nothing-to-read' }
    if (count < 0 || count > 0xffffffff || info.packetSize !== RING_RECORD_BYTES) {
      return { kind: 'incomplete', reason: 'invalid ring info', records: 0, chunks: 0 }
    }
    if (this.options.shouldStop?.()) {
      return { kind: 'incomplete', reason: 'cancelled', records: 0, chunks: 0 }
    }

    const chunker = new StorageChunker({
      framesPerSecond: this.options.framesPerSecond,
      chunkSeconds: this.options.chunkSeconds
    })
    const persisted: DrainedChunk[] = []
    let records = 0
    let bytes = 0
    let doneSeq: bigint | null = null
    let failure: string | null = null
    let sawData = false
    // Capture timeline. The anchor is taken from the first record and every
    // later record is placed relative to it by the audio consumed so far,
    // matching Flutter's `chunkTimerStart += chunk.length ~/ fps`. Stamping
    // every record with the drain time instead would give every chunk the same
    // start, and chunks are identified by start, so all but the first would be
    // discarded as duplicates.
    let anchorSeconds: number | null = null
    let framesConsumed = 0

    const abort = new AbortController()
    let settle: () => void = () => undefined
    const finished = new Promise<void>((resolve) => {
      settle = resolve
    })

    const unsubscribe = transport.subscribe((raw) => {
      const notification = parseRingNotification(raw)
      if (notification === null || failure !== null || doneSeq !== null) return
      switch (notification.kind) {
        case 'readBegin':
          if (notification.startSeq !== info.readSeq || notification.packetCount !== count) {
            failure = 'device started a different ring range'
            settle()
          }
          return
        case 'data': {
          sawData = true
          for (const record of this.reassembler.push(notification.bytes)) {
            records += 1
            bytes += record.payload.byteLength
            const { frames, timestamps } = unpackPayload(record.payload)
            const trusted = status.rtcValid && record.epochSeconds > 0
            if (anchorSeconds === null) {
              // An unreliable device clock makes record times meaningless, so
              // the unread audio is placed as ending about now.
              anchorSeconds = trusted
                ? record.epochSeconds
                : Math.floor(transport.now() / 1000) - this.estimatedUnreadSeconds(count)
            }
            const stamped = stampFrames(
              frames,
              trusted
                ? record.epochSeconds
                : anchorSeconds + Math.floor(framesConsumed / this.options.framesPerSecond),
              timestamps,
              this.options.framesPerSecond
            )
            framesConsumed += frames.length
            for (const chunk of chunker.push(stamped)) persisted.push(chunk)
          }
          this.options.onProgress?.({ records, chunks: persisted.length, bytes })
          if (this.options.shouldStop?.() === true) {
            failure = 'cancelled'
            settle()
          }
          return
        }
        case 'done':
          if (!notification.ok) failure = `transfer reported status ${notification.status}`
          doneSeq = notification.nextSeq
          settle()
          return
        case 'ack':
          if (!notification.ok) {
            failure = `command rejected with status ${notification.status}`
            settle()
          }
          return
        default:
          return
      }
    })

    try {
      await transport.writeCommand(encodeRingRead(info.readSeq, count))

      const timedOut = await this.waitFor(finished, abort, () => sawData)
      if (timedOut !== null) failure = timedOut
      // DONE describes what the firmware sent, not what reached this receiver.
      if (doneSeq !== info.writeSeq || records !== count || this.reassembler.bufferedBytes !== 0) {
        failure ??= 'incomplete ring range'
      }
      if (framesConsumed === 0) failure ??= 'no audio frames received'
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
    } finally {
      abort.abort()
      unsubscribe()
      // Unsubscribing stops us listening but not the device sending. Telling it
      // to stop keeps the radio free until the next attempt.
      if (failure !== null) await transport.writeCommand(encodeStorageStop()).catch(() => undefined)
    }

    // Everything still buffered belongs to this transfer.
    for (const chunk of chunker.flush()) persisted.push(chunk)
    this.reassembler.reset()

    if (failure !== null || doneSeq === null) {
      // Read but not committed: the device keeps the audio and the next attempt
      // starts from the same sequence.
      return {
        kind: 'incomplete',
        reason: failure ?? 'transfer never completed',
        records,
        chunks: persisted.length
      }
    }

    // Persist BEFORE advancing. This ordering is the whole point: a pointer
    // moved ahead of durable storage tells the device to reuse space holding
    // audio that was never saved.
    try {
      for (const chunk of persisted) {
        if (this.options.shouldStop?.()) {
          return { kind: 'incomplete', reason: 'cancelled', records, chunks: persisted.length }
        }
        await sink.persist(chunk)
      }
    } catch (error) {
      return {
        kind: 'incomplete',
        reason: `storing failed: ${error instanceof Error ? error.message : String(error)}`,
        records,
        chunks: persisted.length
      }
    }

    if (this.options.shouldStop?.()) {
      return { kind: 'incomplete', reason: 'cancelled', records, chunks: persisted.length }
    }
    try {
      const ack = await requestControl(transport, encodeRingAdvance(doneSeq), 'ack')
      if (!ack.ok) throw new Error(`device rejected advance with status ${ack.status}`)
    } catch (error) {
      // A lost ACK is ambiguous. Never retry the write blindly.
      return {
        kind: 'incomplete',
        reason: `advance failed: ${error instanceof Error ? error.message : String(error)}`,
        records,
        chunks: persisted.length
      }
    }

    return { kind: 'drained', records, chunks: persisted.length, advancedTo: doneSeq }
  }

  /** Rough duration of the unread region, from its size and the codec's nominal
   *  frame length. Only used to place audio a broken device clock cannot. */
  private estimatedUnreadSeconds(unreadPackets: number): number {
    const perFrame = (this.options.frameLengthBytes ?? 80) + 1
    const frames = Math.floor((unreadPackets * PAYLOAD_BYTES) / perFrame)
    return Math.floor(frames / Math.max(1, this.options.framesPerSecond))
  }

  /**
   * Waits for the transfer, enforcing both the first-data and overall bounds.
   * Returns null on success, or the reason it gave up.
   */
  private async waitFor(
    finished: Promise<void>,
    abort: AbortController,
    sawData: () => boolean
  ): Promise<string | null> {
    const { transport } = this.options
    let settled = false
    void finished.then(() => {
      settled = true
    })

    const firstData = await Promise.race([
      finished.then(() => 'finished' as const),
      transport.sleep(FIRST_DATA_TIMEOUT_MS, abort.signal).then(() => 'timeout' as const)
    ])
    if (firstData === 'finished') return null
    if (!sawData()) return 'device sent no data'

    const overall = await Promise.race([
      finished.then(() => 'finished' as const),
      transport.sleep(DRAIN_TIMEOUT_MS, abort.signal).then(() => 'timeout' as const)
    ])
    if (overall === 'finished' || settled) return null
    return 'transfer timed out'
  }
}
