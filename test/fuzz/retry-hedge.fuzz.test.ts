import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createClient } from '../../src/client.js'
import { AbortError, TimeoutError } from '../../src/error.js'
import { hedgePlugin } from '../../src/plugins/hedge.js'

type ResponseOutcome = {
  delay: number
  status: 200 | 429 | 500 | 503
}

const compositionScenarioArbitrary = fc
  .record({
    retries: fc.integer({ min: 0, max: 2 }),
    maxHedges: fc.integer({ min: 1, max: 2 }),
  })
  .chain((config) => {
    const budget = (config.retries + 1) * (config.maxHedges + 1)
    return fc.record({
      ...Object.fromEntries(
        Object.entries(config).map(([key, value]) => [key, fc.constant(value)])
      ),
      outcomes: fc.array(
        fc.record({
          delay: fc.integer({ min: 0, max: 20 }),
          status: fc.constantFrom(200, 429, 500, 503),
        }),
        { minLength: budget, maxLength: budget }
      ),
    }) as fc.Arbitrary<{
      retries: number
      maxHedges: number
      outcomes: ResponseOutcome[]
    }>
  })

afterEach(() => {
  vi.useRealTimers()
})

describe('retry and hedge composition fuzzing', () => {
  it('does not report an internal hedge transport error when another attempt succeeds', async () => {
    vi.useFakeTimers()

    let resolveInitial!: (response: Response) => void
    let calls = 0
    const onError = vi.fn()
    const client = createClient({
      timeout: 0,
      retries: 0,
      hooks: { onError },
      plugins: [hedgePlugin({ delay: 1, maxHedges: 1 })],
      fetchHandler: async (): Promise<Response> => {
        const attempt = calls++
        if (attempt === 0) {
          return new Promise<Response>((resolve) => {
            resolveInitial = resolve
          })
        }
        throw new TypeError('failed to fetch')
      },
    })

    const resultPromise = client('https://example.com/internal-network-error')
    await vi.advanceTimersByTimeAsync(1)
    resolveInitial(new Response('ok'))

    await expect(resultPromise).resolves.toBeInstanceOf(Response)
    expect(calls).toBe(2)
    expect(onError).not.toHaveBeenCalled()
  })

  it('reports one logical timeout when all hedge attempts time out', async () => {
    vi.useFakeTimers()

    const originalTimeout = AbortSignal.timeout
    const timeoutController = new AbortController()
    AbortSignal.timeout = vi.fn(
      () => timeoutController.signal
    ) as typeof AbortSignal.timeout

    try {
      const onTimeout = vi.fn()
      let calls = 0
      const client = createClient({
        timeout: 10,
        retries: 0,
        hooks: { onTimeout },
        plugins: [hedgePlugin({ delay: 1, maxHedges: 1 })],
        fetchHandler: async (input) => {
          calls++
          const signal = (input as Request).signal
          return new Promise<Response>((_resolve, reject) => {
            const abort = () =>
              reject(new DOMException('Timed out', 'AbortError'))
            if (signal.aborted) abort()
            else signal.addEventListener('abort', abort, { once: true })
          })
        },
      })

      const resultPromise = client('https://example.com/hedge-timeout')
      await vi.advanceTimersByTimeAsync(1)
      expect(calls).toBe(2)

      const assertion =
        expect(resultPromise).rejects.toBeInstanceOf(TimeoutError)
      timeoutController.abort(new DOMException('Timed out', 'TimeoutError'))
      await vi.runAllTimersAsync()
      await assertion
      expect(onTimeout).toHaveBeenCalledOnce()
    } finally {
      AbortSignal.timeout = originalTimeout
    }
  })

  it('selects an available success without exceeding the product budget', async () => {
    await fc.assert(
      fc.asyncProperty(
        compositionScenarioArbitrary,
        async ({ retries, maxHedges, outcomes }) => {
          fc.pre(outcomes.some(({ status }) => status === 200))
          vi.useFakeTimers()

          let calls = 0
          const client = createClient({
            timeout: 0,
            retries,
            retryDelay: 1,
            plugins: [hedgePlugin({ delay: 1, maxHedges })],
            fetchHandler: async () => {
              const outcome = outcomes[calls++]
              await new Promise((resolve) => setTimeout(resolve, outcome.delay))
              return new Response(null, { status: outcome.status })
            },
          })

          const resultPromise = client('https://example.com/composed-winner')
          await vi.runAllTimersAsync()
          const response = await resultPromise

          expect(response.ok).toBe(true)
          expect(calls).toBeLessThanOrEqual((retries + 1) * (maxHedges + 1))
          expect(client.pendingRequests).toHaveLength(0)
          expect(vi.getTimerCount()).toBe(0)

          vi.useRealTimers()
        }
      ),
      { numRuns: 1_000 }
    )
  })

  it('keeps attempts and hooks within their logical budgets', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 3 }),
        fc.integer({ min: 1, max: 3 }),
        async (retries, maxHedges) => {
          vi.useFakeTimers()

          const onRetry = vi.fn()
          const onComplete = vi.fn()
          const onHedge = vi.fn()
          let calls = 0
          const client = createClient({
            timeout: 0,
            retries,
            retryDelay: 0,
            hooks: { onRetry, onComplete },
            plugins: [hedgePlugin({ delay: 1, maxHedges, onHedge })],
            fetchHandler: async () => {
              calls++
              return new Response(null, { status: 503 })
            },
          })

          const resultPromise = client('https://example.com/composed-budget')
          await vi.runAllTimersAsync()
          const response = await resultPromise
          const branches = maxHedges + 1

          expect(response.status).toBe(503)
          expect(calls).toBe((retries + 1) * branches)
          expect(onRetry).toHaveBeenCalledTimes(retries * branches)
          expect(onHedge).toHaveBeenCalledTimes(maxHedges)
          expect(onComplete).toHaveBeenCalledOnce()
          expect(client.pendingRequests).toHaveLength(0)
          expect(vi.getTimerCount()).toBe(0)

          vi.useRealTimers()
        }
      ),
      { numRuns: 500 }
    )
  })

  it('stops every branch when the user aborts', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 10 }),
        fc.integer({ min: 0, max: 2 }),
        fc.integer({ min: 1, max: 2 }),
        async (abortAt, retries, maxHedges) => {
          vi.useFakeTimers()

          const controller = new AbortController()
          const signals: AbortSignal[] = []
          let calls = 0
          const client = createClient({
            timeout: 0,
            retries,
            retryDelay: 1,
            plugins: [hedgePlugin({ delay: 1, maxHedges })],
            fetchHandler: async (input) => {
              calls++
              const signal = (input as Request).signal
              signals.push(signal)
              return new Promise<Response>((_resolve, reject) => {
                const abort = () =>
                  reject(new DOMException('Aborted', 'AbortError'))
                if (signal.aborted) abort()
                else signal.addEventListener('abort', abort, { once: true })
              })
            },
          })

          const resultPromise = client('https://example.com/composed-abort', {
            signal: controller.signal,
          })
          let error: unknown
          const observedResult = resultPromise.catch((caught) => {
            error = caught
          })
          setTimeout(() => controller.abort(), abortAt)
          await vi.runAllTimersAsync()
          await observedResult
          const callsAfterSettlement = calls
          await vi.runAllTimersAsync()

          expect(error).toBeInstanceOf(AbortError)
          expect(signals.every((signal) => signal.aborted)).toBe(true)
          expect(calls).toBe(callsAfterSettlement)
          expect(calls).toBeLessThanOrEqual((retries + 1) * (maxHedges + 1))
          expect(client.pendingRequests).toHaveLength(0)
          expect(vi.getTimerCount()).toBe(0)

          vi.useRealTimers()
        }
      ),
      { numRuns: 500 }
    )
  })

  it('launches no retry or hedge after a winner settles', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 10 }),
        fc.integer({ min: 0, max: 3 }),
        fc.integer({ min: 1, max: 3 }),
        async (winnerDelay, retries, maxHedges) => {
          vi.useFakeTimers()

          let calls = 0
          const client = createClient({
            timeout: 0,
            retries,
            retryDelay: 1,
            plugins: [hedgePlugin({ delay: 1, maxHedges })],
            fetchHandler: async (input) => {
              const attempt = calls++
              const signal = (input as Request).signal
              if (attempt === 0) {
                await new Promise((resolve) => setTimeout(resolve, winnerDelay))
                return new Response(null)
              }
              return new Promise<Response>((_resolve, reject) => {
                const abort = () =>
                  reject(new DOMException('Aborted', 'AbortError'))
                if (signal.aborted) abort()
                else signal.addEventListener('abort', abort, { once: true })
              })
            },
          })

          const resultPromise = client('https://example.com/composed-stop')
          await vi.runAllTimersAsync()
          const response = await resultPromise
          const callsAtSettlement = calls
          await vi.runAllTimersAsync()

          expect(response.ok).toBe(true)
          expect(calls).toBe(callsAtSettlement)
          expect(calls).toBeLessThanOrEqual(maxHedges + 1)
          expect(client.pendingRequests).toHaveLength(0)
          expect(vi.getTimerCount()).toBe(0)

          vi.useRealTimers()
        }
      ),
      { numRuns: 500 }
    )
  })

  it('preserves request bodies across every composed physical attempt', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ maxLength: 500 }),
        fc.integer({ min: 0, max: 2 }),
        fc.integer({ min: 1, max: 2 }),
        async (body, retries, maxHedges) => {
          vi.useFakeTimers()

          const bodies: string[] = []
          const client = createClient({
            timeout: 0,
            retries,
            retryDelay: 0,
            plugins: [hedgePlugin({ delay: 1, maxHedges })],
            fetchHandler: async (input) => {
              bodies.push(await (input as Request).text())
              return new Response(null, { status: 503 })
            },
          })

          const resultPromise = client('https://example.com/composed-body', {
            method: 'PUT',
            body,
          })
          await vi.runAllTimersAsync()
          await resultPromise

          const budget = (retries + 1) * (maxHedges + 1)
          expect(bodies).toHaveLength(budget)
          expect(bodies).toEqual(Array(budget).fill(body))
          expect(client.pendingRequests).toHaveLength(0)
          expect(vi.getTimerCount()).toBe(0)

          vi.useRealTimers()
        }
      ),
      { numRuns: 500 }
    )
  })

  it('does not report cancelled hedge losers as logical request errors', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 1, max: 10 }),
        async (maxHedges, winnerDelay) => {
          vi.useFakeTimers()

          const onAbort = vi.fn()
          const onError = vi.fn()
          const onComplete = vi.fn()
          let calls = 0
          const client = createClient({
            timeout: 0,
            retries: 0,
            hooks: { onAbort, onError, onComplete },
            plugins: [hedgePlugin({ delay: 1, maxHedges })],
            fetchHandler: async (input) => {
              const attempt = calls++
              const signal = (input as Request).signal
              if (attempt === 0) {
                await new Promise((resolve) => setTimeout(resolve, winnerDelay))
                return new Response(null)
              }
              return new Promise<Response>((_resolve, reject) => {
                const abort = () =>
                  reject(new DOMException('Aborted', 'AbortError'))
                if (signal.aborted) abort()
                else signal.addEventListener('abort', abort, { once: true })
              })
            },
          })

          const resultPromise = client('https://example.com/composed-hooks')
          await vi.runAllTimersAsync()
          const response = await resultPromise
          await Promise.resolve()

          expect(response.ok).toBe(true)
          expect(onAbort).not.toHaveBeenCalled()
          expect(onError).not.toHaveBeenCalled()
          expect(onComplete).toHaveBeenCalledOnce()
          expect(client.pendingRequests).toHaveLength(0)
          expect(vi.getTimerCount()).toBe(0)

          vi.useRealTimers()
        }
      ),
      { numRuns: 500 }
    )
  })

  it('gives each hedge branch an independent attempt timeout', async () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      const client = createClient({
        timeout: 1000,
        attemptTimeout: 10,
        retries: 0,
        retryDelay: 0,
        plugins: [hedgePlugin({ delay: 5, maxHedges: 1 })],
        fetchHandler: async () => {
          calls++
          await new Promise<Response>(() => {})
          return new Response('unreachable')
        },
      })

      const result = client('https://example.com/independent-hedge-timeouts')
      const assertion = expect(result).rejects.toSatisfy(
        (err) => err instanceof TimeoutError && err.timeoutScope === 'attempt'
      )

      await vi.advanceTimersByTimeAsync(5)
      expect(calls).toBe(2)

      await vi.advanceTimersByTimeAsync(10)
      await assertion
      expect(calls).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
