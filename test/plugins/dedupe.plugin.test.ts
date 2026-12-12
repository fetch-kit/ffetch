import { describe, it, expect, vi, afterEach } from 'vitest'

import { createClient } from '../../src/client.js'
import { AbortError, HttpError, TimeoutError } from '../../src/error.js'
import type {
  PluginRequestContext,
  PluginSignalMetadata,
} from '../../src/plugins.js'
import { dedupePlugin } from '../../src/plugins/dedupe.js'

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function pluginContext(
  url: string,
  signal: AbortSignal,
  signals: PluginSignalMetadata = {}
): PluginRequestContext {
  return {
    request: new Request(url, { signal }),
    init: { signal },
    state: Object.create(null),
    metadata: {
      startedAt: Date.now(),
      timeoutMs: 0,
      signals,
      retry: { configuredRetries: 0, configuredDelay: 0, attempt: 0 },
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('dedupe plugin parity', () => {
  it('rejects an already-aborted waiter in a standalone plugin pipeline', async () => {
    const deferred = createDeferred<Response>()
    const plugin = dedupePlugin()
    const dispatch = plugin.wrapDispatch!(() => deferred.promise)
    const activeController = new AbortController()
    const waiterController = new AbortController()
    const active = dispatch(
      pluginContext(
        'https://example.com/standalone-abort',
        activeController.signal
      )
    )

    waiterController.abort(new Error('already aborted'))
    const waiter = dispatch(
      pluginContext(
        'https://example.com/standalone-abort',
        waiterController.signal
      )
    )

    await expect(waiter).rejects.toBeInstanceOf(AbortError)
    deferred.resolve(new Response('ok'))
    await expect(active).resolves.toBeInstanceOf(Response)
  })

  it('classifies an already-timed-out deduped waiter correctly', async () => {
    const deferred = createDeferred<Response>()
    const plugin = dedupePlugin()
    const dispatch = plugin.wrapDispatch!(() => deferred.promise)
    const activeController = new AbortController()
    const timeoutController = new AbortController()
    const active = dispatch(
      pluginContext(
        'https://example.com/standalone-timeout',
        activeController.signal
      )
    )

    timeoutController.abort(new DOMException('Timed out', 'TimeoutError'))
    const waiter = dispatch(
      pluginContext(
        'https://example.com/standalone-timeout',
        timeoutController.signal,
        {
          timeout: timeoutController.signal,
          combined: timeoutController.signal,
        }
      )
    )

    await expect(waiter).rejects.toSatisfy(
      (err) => err instanceof TimeoutError && err.timeoutScope === 'total'
    )
    deferred.resolve(new Response('ok'))
    await expect(active).resolves.toBeInstanceOf(Response)
  })

  it('dedupes concurrent requests with the same key', async () => {
    let calls = 0
    global.fetch = vi.fn().mockImplementation(async () => {
      calls++
      await new Promise((resolve) => setTimeout(resolve, 10))
      return new Response('ok', { status: 200 })
    })

    const client = createClient({
      plugins: [dedupePlugin()],
    })

    const p1 = client('https://example.com/dedupe')
    const p2 = client('https://example.com/dedupe')
    const [r1, r2] = await Promise.all([p1, p2])

    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect(calls).toBe(1)
  })

  it('does not dedupe when hashFn returns undefined', async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValue(new Response('ok', { status: 200 }))

    const client = createClient({
      plugins: [
        dedupePlugin({
          hashFn: () => undefined,
        }),
      ],
    })

    await Promise.all([
      client('https://example.com/no-dedupe'),
      client('https://example.com/no-dedupe'),
    ])

    expect(global.fetch).toHaveBeenCalledTimes(2)
  })

  it('evicts stale dedupe key after TTL while preserving in-flight promises', async () => {
    vi.useFakeTimers()

    const resolvers: Array<(value: Response) => void> = []
    global.fetch = vi.fn().mockImplementation(() => {
      return new Promise<Response>((resolve) => {
        resolvers.push(resolve)
      })
    })

    const client = createClient({
      plugins: [dedupePlugin({ ttl: 10, sweepInterval: 5 })],
    })

    const p1 = client('https://example.com/ttl')
    const fetchMock = global.fetch as ReturnType<typeof vi.fn>
    let p2 = client('https://example.com/ttl')
    for (let i = 0; i < 10 && fetchMock.mock.calls.length < 2; i++) {
      await vi.advanceTimersByTimeAsync(5)
      p2 = client('https://example.com/ttl')
    }

    expect(global.fetch).toHaveBeenCalledTimes(2)
    expect(resolvers).toHaveLength(2)

    resolvers[0](new Response('first', { status: 200 }))
    resolvers[1](new Response('second', { status: 200 }))

    await expect(p1).resolves.toBeInstanceOf(Response)
    await expect(p2).resolves.toBeInstanceOf(Response)
  })

  it('keeps dedupe key while within TTL window', async () => {
    vi.useFakeTimers()

    let resolver: ((value: Response) => void) | undefined
    global.fetch = vi.fn().mockImplementation(() => {
      return new Promise<Response>((resolve) => {
        resolver = resolve
      })
    })

    const client = createClient({
      plugins: [dedupePlugin({ ttl: 100, sweepInterval: 10 })],
    })

    const p1 = client('https://example.com/ttl-window')
    await vi.advanceTimersByTimeAsync(40)
    const p2 = client('https://example.com/ttl-window')

    expect(global.fetch).toHaveBeenCalledTimes(1)

    resolver?.(new Response('ok', { status: 200 }))
    await Promise.all([p1, p2])
  })

  it('supports custom hash function parity behavior', async () => {
    const seenMethods: string[] = []

    global.fetch = vi
      .fn()
      .mockResolvedValue(new Response('ok', { status: 200 }))

    const client = createClient({
      plugins: [
        dedupePlugin({
          hashFn: (params) => {
            seenMethods.push(params.method)
            return `${params.method}:${params.url}`
          },
        }),
      ],
    })

    await Promise.all([
      client('https://example.com/hash', { method: 'POST', body: 'a' }),
      client('https://example.com/hash', { method: 'POST', body: 'b' }),
    ])

    expect(global.fetch).toHaveBeenCalledTimes(1)
    expect(seenMethods).toEqual(['POST', 'POST'])
  })

  it('passes through a defined signal to custom hashFn', async () => {
    const controller = new AbortController()
    let seenSignal: AbortSignal | undefined

    global.fetch = vi
      .fn()
      .mockResolvedValue(new Response('ok', { status: 200 }))

    const client = createClient({
      plugins: [
        dedupePlugin({
          hashFn: (params) => {
            seenSignal = params.signal
            return undefined
          },
        }),
      ],
    })

    await client('https://example.com/with-signal', {
      signal: controller.signal,
    })

    expect(seenSignal).toBe(controller.signal)
  })

  it('allows all deduped callers to consume the response body independently', async () => {
    const deferred = createDeferred<Response>()
    global.fetch = vi.fn().mockReturnValue(deferred.promise)

    const client = createClient({ plugins: [dedupePlugin()] })

    const p1 = client('https://example.com/body')
    const p2 = client('https://example.com/body')

    deferred.resolve(
      new Response(JSON.stringify({ value: 42 }), { status: 200 })
    )

    const [r1, r2] = await Promise.all([p1, p2])
    const [d1, d2] = await Promise.all([r1.json(), r2.json()])

    expect(d1).toEqual({ value: 42 })
    expect(d2).toEqual({ value: 42 })
    expect(global.fetch).toHaveBeenCalledTimes(1)
  })

  it('allows three deduped callers to consume the response body independently', async () => {
    const deferred = createDeferred<Response>()
    global.fetch = vi.fn().mockReturnValue(deferred.promise)

    const client = createClient({ plugins: [dedupePlugin()] })

    const p1 = client('https://example.com/body3')
    const p2 = client('https://example.com/body3')
    const p3 = client('https://example.com/body3')

    deferred.resolve(
      new Response(JSON.stringify({ value: 99 }), { status: 200 })
    )

    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    const [d1, d2, d3] = await Promise.all([r1.json(), r2.json(), r3.json()])

    expect(d1).toEqual({ value: 99 })
    expect(d2).toEqual({ value: 99 })
    expect(d3).toEqual({ value: 99 })
    expect(global.fetch).toHaveBeenCalledTimes(1)
  })

  it('propagates one underlying failure to all deduped callers', async () => {
    const deferred = createDeferred<Response>()
    global.fetch = vi.fn().mockReturnValue(deferred.promise)

    const client = createClient({
      throwOnHttpError: true,
      retries: 0,
      plugins: [dedupePlugin()],
    })

    const p1 = client('https://example.com/reject')
    const p2 = client('https://example.com/reject')

    const handled1 = p1.then(
      () => ({ ok: true as const }),
      (error) => ({ ok: false as const, error })
    )
    const handled2 = p2.then(
      () => ({ ok: true as const }),
      (error) => ({ ok: false as const, error })
    )

    deferred.resolve(new Response('boom', { status: 500 }))

    const [r1, r2] = await Promise.all([handled1, handled2])
    expect(r1.ok).toBe(false)
    expect(r2.ok).toBe(false)
    if (!r1.ok) {
      expect(r1.error).toBeInstanceOf(HttpError)
    }
    if (!r2.ok) {
      expect(r2.error).toBeInstanceOf(HttpError)
    }
    expect(global.fetch).toHaveBeenCalledTimes(1)
  })
})
