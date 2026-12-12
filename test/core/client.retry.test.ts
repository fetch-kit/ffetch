import { describe, it, expect, vi } from 'vitest'
import { createClient } from '../../src/client.js'
import { AbortError, RetryLimitError, TimeoutError } from '../../src/error.js'
import {
  cancelledSignalError,
  classifyAttemptFailure,
  createAttemptState,
  runAttempt,
} from '../../src/internals/attempts.js'
import { createManagedTimeoutSignal } from '../../src/internals/signals.js'
import type { PluginRequestContext } from '../../src/plugins.js'

/**
 * The retry sequence the pipeline runs: which attempt is re-sent, in which
 * order the policy, the `onRetry` hook and the delay see it, and what the
 * attempt numbers and the retry metadata say while it runs.
 */
describe('Retry sequence', () => {
  it('numbers attempts from one and stops at the attempt that succeeds', async () => {
    const numbers: number[] = []
    let calls = 0
    global.fetch = vi.fn().mockImplementation(async () => {
      calls++
      if (calls < 3) throw new Error(`fail ${calls}`)
      return new Response('ok')
    })
    const f = createClient({
      retries: 2,
      retryDelay: 0,
      plugins: [
        {
          name: 'attempt-numbers',
          beforeAttempt: (_ctx, attempt) => {
            numbers.push(attempt)
          },
        },
      ],
    })

    const response = await f('https://example.com/attempt-numbers')

    expect(response.status).toBe(200)
    expect(calls).toBe(3)
    expect(numbers).toEqual([1, 2, 3])
  })

  // `attempt` is zero-based in `onRetry` (0 = the first retry), which is the
  // documented contract in docs/hooks.md.
  it('tells onRetry which retry it is, and which attempt failed, before it runs', async () => {
    const failures = [new Error('fail 1'), new Error('fail 2')]
    const retries: unknown[] = []
    let calls = 0
    global.fetch = vi.fn().mockImplementation(async () => {
      const failure = failures[calls]
      calls++
      if (failure) throw failure
      return new Response('ok')
    })
    const f = createClient({
      retries: 2,
      retryDelay: 0,
      hooks: {
        onRetry: (request, attempt, error, response) => {
          retries.push({ attempt, error, response, url: request.url })
        },
      },
    })

    await f('https://example.com/on-retry')

    expect(calls).toBe(3)
    expect(retries).toEqual([
      {
        attempt: 0,
        error: failures[0],
        response: undefined,
        url: 'https://example.com/on-retry',
      },
      {
        attempt: 1,
        error: failures[1],
        response: undefined,
        url: 'https://example.com/on-retry',
      },
    ])
  })

  it('tells onRetry about the response that is re-sent instead of an error', async () => {
    let calls = 0
    global.fetch = vi.fn().mockImplementation(async () => {
      calls++
      return new Response(calls === 1 ? 'busy' : 'ok', {
        status: calls === 1 ? 503 : 200,
      })
    })
    const onRetry = vi.fn()
    const f = createClient({
      retries: 1,
      retryDelay: 0,
      shouldRetry: (ctx) => ctx.response?.status === 503,
      hooks: { onRetry },
    })

    const response = await f('https://example.com/re-send')

    expect(response.status).toBe(200)
    expect(calls).toBe(2)
    expect(onRetry).toHaveBeenCalledTimes(1)
    const [, attempt, error, reSent] = onRetry.mock.calls[0]
    expect(attempt).toBe(0)
    expect(error).toBeUndefined()
    expect(reSent).toBeInstanceOf(Response)
    expect((reSent as Response).status).toBe(503)
  })

  it('consults the retry policy only for the attempts that can be re-sent', async () => {
    const failed = [
      new Error('fail 1'),
      new Error('fail 2'),
      new Error('fail 3'),
    ]
    const decisions: unknown[] = []
    let calls = 0
    global.fetch = vi.fn().mockImplementation(async () => {
      throw failed[calls++]
    })
    const f = createClient({
      retries: 2,
      retryDelay: 0,
      shouldRetry: (ctx) => {
        decisions.push({
          attempt: ctx.attempt,
          error: ctx.error,
          status: ctx.response?.status,
        })
        return true
      },
    })

    await expect(f('https://example.com/policy')).rejects.toBeInstanceOf(
      RetryLimitError
    )

    expect(calls).toBe(3)
    expect(decisions).toEqual([
      { attempt: 1, error: failed[0], status: undefined },
      { attempt: 2, error: failed[1], status: undefined },
    ])
  })

  it('does not consult the retry policy when the attempt cannot be re-sent', async () => {
    const policy = vi.fn(() => true)
    global.fetch = vi.fn().mockRejectedValue(new Error('fail'))
    const f = createClient({ retries: 0, shouldRetry: policy })

    await expect(f('https://example.com/no-budget')).rejects.toBeInstanceOf(
      RetryLimitError
    )

    expect(policy).not.toHaveBeenCalled()
    expect(global.fetch).toHaveBeenCalledTimes(1)
  })

  it('returns the attempt the policy refuses to re-send', async () => {
    const policy = vi.fn(() => false)
    global.fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 503 }))
    const f = createClient({ retries: 3, retryDelay: 0, shouldRetry: policy })

    const response = await f('https://example.com/refused')

    expect(response.status).toBe(503)
    expect(policy).toHaveBeenCalledTimes(1)
    expect(global.fetch).toHaveBeenCalledTimes(1)
  })

  it('records the attempt that finished in the retry metadata', async () => {
    const failures = [new Error('fail 1'), new Error('fail 2')]
    const seen: unknown[] = []
    let calls = 0
    global.fetch = vi.fn().mockImplementation(async () => {
      const failure = failures[calls]
      calls++
      if (failure) throw failure
      return new Response('ok')
    })
    const f = createClient({
      retries: 2,
      retryDelay: 0,
      plugins: [
        {
          name: 'retry-metadata',
          beforeAttempt: (ctx, attempt) => {
            seen.push({ attempt, retry: { ...ctx.metadata.retry } })
          },
        },
      ],
    })

    await f('https://example.com/retry-metadata')

    expect(seen).toEqual([
      {
        attempt: 1,
        retry: { configuredRetries: 2, configuredDelay: 0, attempt: 0 },
      },
      {
        attempt: 2,
        retry: {
          configuredRetries: 2,
          configuredDelay: 0,
          attempt: 1,
          lastError: failures[0],
          lastResponse: undefined,
          shouldRetryResult: true,
        },
      },
      {
        attempt: 3,
        retry: {
          configuredRetries: 2,
          configuredDelay: 0,
          attempt: 2,
          lastError: failures[1],
          lastResponse: undefined,
          shouldRetryResult: true,
        },
      },
    ])
  })

  it('cancels the response it discards, after onRetry and before the delay', async () => {
    const events: string[] = []
    let calls = 0
    global.fetch = vi.fn().mockImplementation(async () => {
      calls++
      if (calls > 1) return new Response('ok')
      return new Response(
        new ReadableStream({
          cancel: () => {
            events.push('cancel')
          },
        }),
        { status: 503 }
      )
    })
    const f = createClient({
      retries: 1,
      shouldRetry: (ctx) => {
        events.push('decide')
        return ctx.response?.status === 503
      },
      retryDelay: () => {
        events.push('delay')
        return 0
      },
      hooks: {
        onRetry: () => {
          events.push('onRetry')
        },
      },
    })

    const response = await f('https://example.com/discarded-body')

    expect(response.status).toBe(200)
    expect(calls).toBe(2)
    expect(events).toEqual(['decide', 'onRetry', 'cancel', 'delay'])
  })

  it('keeps the request alive when the discarded body cannot be released', async () => {
    let calls = 0
    global.fetch = vi.fn().mockImplementation(async () => {
      calls++
      if (calls > 1) return new Response('ok')
      return new Response(
        new ReadableStream({
          cancel: () => Promise.reject(new Error('cancel failed')),
        }),
        { status: 503 }
      )
    })
    const f = createClient({
      retries: 1,
      shouldRetry: (ctx) => ctx.response?.status === 503,
    })

    const response = await f('https://example.com/unreleasable-body')

    expect(response.status).toBe(200)
    expect(calls).toBe(2)
  })

  it('fails the retry when the request is aborted during the wait', async () => {
    const controller = new AbortController()
    let calls = 0
    global.fetch = vi.fn().mockImplementation(async () => {
      calls++
      return new Response(null, { status: 503 })
    })
    const f = createClient({
      retries: 1,
      retryDelay: 60_000,
      hooks: {
        onRetry: () => controller.abort(),
      },
    })

    const started = Date.now()
    const aborted = f('https://example.com/abort-during-wait', {
      signal: controller.signal,
    })

    await expect(aborted).rejects.toBeInstanceOf(AbortError)
    expect(calls).toBe(1)
    expect(Date.now() - started).toBeLessThan(1_000)
  })
  it('reports a rejection with its own error and not the response before it', async () => {
    const released = vi.fn()
    const failure = new Error('fail 2')
    let calls = 0
    global.fetch = vi.fn().mockImplementation(async () => {
      calls++
      if (calls === 1) {
        return new Response(
          new ReadableStream({
            cancel: () => {
              released()
            },
          }),
          { status: 503 }
        )
      }
      if (calls === 2) throw failure
      return new Response('ok')
    })
    const decisions: unknown[] = []
    const retries: unknown[] = []
    const f = createClient({
      retries: 2,
      retryDelay: 0,
      shouldRetry: (ctx) => {
        decisions.push({
          attempt: ctx.attempt,
          error: ctx.error,
          status: ctx.response?.status,
        })
        return true
      },
      hooks: {
        onRetry: (_request, attempt, error, response) => {
          retries.push({ attempt, error, status: response?.status })
        },
      },
    })

    const response = await f('https://example.com/own-outcome')

    expect(response.status).toBe(200)
    expect(calls).toBe(3)
    // The attempt that failed after a response is only reported with its own
    // error: the policy and the hook are not told about a response that is no
    // longer the answer, and a body that was already released once is not
    // released again for it.
    expect(decisions).toEqual([
      { attempt: 1, error: undefined, status: 503 },
      { attempt: 2, error: failure, status: undefined },
    ])
    expect(retries).toEqual([
      { attempt: 0, error: undefined, status: 503 },
      { attempt: 1, error: failure, status: undefined },
    ])
    expect(released).toHaveBeenCalledTimes(1)
  })

  it('records the attempt a request ends on, not the one before it', async () => {
    let calls = 0
    global.fetch = vi.fn().mockImplementation(async () => {
      calls++
      return new Response(null, { status: calls === 1 ? 503 : 200 })
    })
    const settled: unknown[] = []
    const f = createClient({
      retries: 1,
      retryDelay: 0,
      plugins: [
        {
          name: 'settled-metadata',
          onSuccess: (ctx) => {
            settled.push({ ...ctx.metadata.retry })
          },
          onFinally: (ctx) => {
            settled.push({ ...ctx.metadata.retry })
          },
        },
      ],
    })

    const response = await f('https://example.com/settled-metadata')

    expect(response.status).toBe(200)
    expect(calls).toBe(2)
    // The attempt that uses up the budget is never offered for a retry, so it is
    // recorded without a decision - and recorded all the same.
    const recorded = {
      configuredRetries: 1,
      configuredDelay: 0,
      attempt: 2,
      lastError: undefined,
      lastResponse: response,
      shouldRetryResult: undefined,
    }
    expect(settled).toEqual([recorded, recorded])
  })

  it('records the attempt a request with no retry budget ran', async () => {
    const failure = new Error('fail 1')
    global.fetch = vi.fn().mockRejectedValue(failure)
    const seen: unknown[] = []
    const f = createClient({
      retries: 0,
      retryDelay: 0,
      plugins: [
        {
          name: 'no-budget-metadata',
          onError: (ctx) => {
            seen.push({ ...ctx.metadata.retry })
          },
        },
      ],
    })

    await expect(
      f('https://example.com/no-budget-metadata')
    ).rejects.toBeInstanceOf(RetryLimitError)

    expect(global.fetch).toHaveBeenCalledTimes(1)
    expect(seen).toEqual([
      {
        configuredRetries: 0,
        configuredDelay: 0,
        attempt: 1,
        lastError: failure,
        shouldRetryResult: undefined,
      },
    ])
  })

  it('retries an attempt timeout only when retryOnTimeout is enabled', async () => {
    let calls = 0
    global.fetch = vi.fn().mockImplementation(async (_input, _init) => {
      calls++
      if (calls === 1) {
        await new Promise(() => {})
      }
      return new Response('ok')
    })

    const f = createClient({
      attemptTimeout: 10,
      retryOnTimeout: true,
      retries: 1,
      retryDelay: 0,
      timeout: 1000,
    })

    const response = await f('https://example.com/attempt-retry')
    expect(response.status).toBe(200)
    expect(calls).toBe(2)
  })

  it('lets a custom policy allow timeout retries when retryOnTimeout is false', async () => {
    let calls = 0
    global.fetch = vi.fn().mockImplementation(async () => {
      calls++
      if (calls === 1) throw new TimeoutError('legacy handler timeout')
      return new Response('ok')
    })

    const f = createClient({
      retryOnTimeout: false,
      retries: 1,
      retryDelay: 0,
      shouldRetry: (ctx) => ctx.error instanceof TimeoutError,
    })

    const response = await f('https://example.com/custom-legacy-timeout')
    expect(response.status).toBe(200)
    expect(calls).toBe(2)
  })

  it('lets a custom policy veto an attempt timeout even with retryOnTimeout enabled', async () => {
    let calls = 0
    global.fetch = vi.fn().mockImplementation(async () => {
      calls++
      await new Promise(() => {})
    })

    const f = createClient({
      attemptTimeout: 10,
      retryOnTimeout: true,
      retries: 2,
      retryDelay: 0,
      timeout: 1000,
      shouldRetry: () => false,
    })

    await expect(
      f('https://example.com/custom-veto-attempt')
    ).rejects.toSatisfy(
      (err) => err instanceof TimeoutError && err.timeoutScope === 'attempt'
    )
    expect(calls).toBe(1)
  })

  it('does not retry when the total deadline expires during retry backoff', async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValue(new Response('busy', { status: 503 }))

    const f = createClient({
      timeout: 20,
      retries: 1,
      retryDelay: 100,
      shouldRetry: (ctx) => ctx.response?.status === 503,
      retryOnTimeout: true,
    })

    await expect(
      f('https://example.com/total-during-backoff')
    ).rejects.toBeInstanceOf(TimeoutError)
    expect(global.fetch).toHaveBeenCalledTimes(1)
  })

  it('never lets a custom policy retry an explicitly total-scoped TimeoutError', async () => {
    const policy = vi.fn(() => true)
    global.fetch = vi
      .fn()
      .mockRejectedValue(
        new TimeoutError('custom total deadline', undefined, 'total')
      )

    const f = createClient({ retries: 2, retryDelay: 0, shouldRetry: policy })

    await expect(f('https://example.com/custom-total')).rejects.toSatisfy(
      (err) => err instanceof TimeoutError && err.timeoutScope === 'total'
    )
    expect(policy).not.toHaveBeenCalled()
    expect(global.fetch).toHaveBeenCalledTimes(1)
  })

  it('settles immediately from the total deadline when the handler ignores its signal', async () => {
    global.fetch = vi.fn().mockImplementation(async () => {
      await new Promise(() => {})
    })

    const f = createClient({
      timeout: 10,
      attemptTimeout: 1000,
      retries: 0,
    })

    const result = f('https://example.com/ignoring-handler-total')
    const outcome = await Promise.race([
      result.then(
        () => 'resolved',
        (error) => error
      ),
      new Promise<'slow'>((resolve) => setTimeout(() => resolve('slow'), 100)),
    ])

    expect(outcome).not.toBe('slow')
    expect(outcome).toSatisfy(
      (err) => err instanceof TimeoutError && err.timeoutScope === 'total'
    )
  })

  it('settles caller cancellation when the handler ignores its signal', async () => {
    let started!: () => void
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve
    })
    global.fetch = vi.fn().mockImplementation(async () => {
      started()
      await new Promise(() => {})
    })

    const controller = new AbortController()
    const f = createClient({ attemptTimeout: 1000, timeout: 1000 })
    const promise = f('https://example.com/ignoring-handler-abort', {
      signal: controller.signal,
    })

    await startedPromise
    controller.abort(new Error('caller cancelled'))

    await expect(promise).rejects.toBeInstanceOf(AbortError)
  })

  it('cancels a late response when cancellation wins in the same turn', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined)
    let resolveHandler!: (response: Response) => void

    global.fetch = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveHandler = resolve
        })
    )

    const controller = new AbortController()
    const f = createClient({ attemptTimeout: 100, timeout: 1000 })
    const promise = f('https://example.com/same-turn', {
      signal: controller.signal,
    })

    await vi.waitFor(() => expect(resolveHandler).toBeTypeOf('function'))

    resolveHandler(
      new Response(new ReadableStream({ cancel }), { status: 200 })
    )
    controller.abort(new Error('cancelled after resolution'))

    await expect(promise).rejects.toBeInstanceOf(AbortError)
    await Promise.resolve()
    await Promise.resolve()
    expect(cancel).toHaveBeenCalled()
  })

  it('lets a custom policy retry a real attempt timeout with retryOnTimeout false', async () => {
    let calls = 0
    global.fetch = vi.fn().mockImplementation(async () => {
      calls++
      if (calls === 1) await new Promise(() => {})
      return new Response('ok')
    })

    const f = createClient({
      attemptTimeout: 10,
      retryOnTimeout: false,
      retries: 1,
      retryDelay: 0,
      timeout: 1000,
      shouldRetry: (ctx) =>
        ctx.error instanceof TimeoutError &&
        ctx.error.timeoutScope === 'attempt',
    })

    await expect(
      f('https://example.com/real-custom-attempt')
    ).resolves.toBeInstanceOf(Response)
    expect(calls).toBe(2)
  })

  it('exhausts real attempt timeout retries with a scoped TimeoutError', async () => {
    let calls = 0
    global.fetch = vi.fn().mockImplementation(async () => {
      calls++
      await new Promise(() => {})
    })

    const f = createClient({
      attemptTimeout: 10,
      retryOnTimeout: true,
      retries: 2,
      retryDelay: 0,
      timeout: 1000,
    })

    await expect(f('https://example.com/attempt-exhaustion')).rejects.toSatisfy(
      (err) => err instanceof TimeoutError && err.timeoutScope === 'attempt'
    )
    expect(calls).toBe(3)
  })

  it('uses caller, controller, total, and attempt precedence in cancelledSignalError', () => {
    const controller = new AbortController()
    controller.abort()
    const userController = new AbortController()
    userController.abort()
    const totalController = new AbortController()
    totalController.abort()
    const attemptController = new AbortController()
    attemptController.abort()

    expect(
      cancelledSignalError({
        controller,
        userSignal: userController.signal,
        timeoutSignal: totalController.signal,
        attemptTimeoutSignal: attemptController.signal,
      })
    ).toBeInstanceOf(AbortError)

    expect(
      cancelledSignalError({
        controller: new AbortController(),
        timeoutSignal: totalController.signal,
        attemptTimeoutSignal: attemptController.signal,
      })
    ).toMatchObject({ timeoutScope: 'total' })

    expect(
      cancelledSignalError({
        controller: new AbortController(),
        attemptTimeoutSignal: attemptController.signal,
      })
    ).toMatchObject({ timeoutScope: 'attempt' })

    const dispatchController = new AbortController()
    dispatchController.abort()

    const controllerWithDispatch = new AbortController()
    controllerWithDispatch.abort()
    expect(
      cancelledSignalError({
        controller: controllerWithDispatch,
        dispatchSignal: dispatchController.signal,
      })
    ).toBeInstanceOf(AbortError)

    expect(
      cancelledSignalError({
        controller: new AbortController(),
        attemptTimeoutSignal: attemptController.signal,
        dispatchSignal: dispatchController.signal,
      })
    ).toMatchObject({ timeoutScope: 'attempt' })

    expect(
      cancelledSignalError({
        controller: new AbortController(),
        dispatchSignal: dispatchController.signal,
      })
    ).toBeInstanceOf(AbortError)
  })

  it('covers a dispatch signal that aborts between dispatch checks', async () => {
    let abortedReads = 0
    const dispatchSignal = {
      get aborted() {
        abortedReads++
        return abortedReads > 1
      },
      reason: new Error('dispatch cancelled'),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as AbortSignal

    const context = {
      request: new Request('https://example.com'),
      init: {},
      state: Object.create(null),
      metadata: {
        startedAt: Date.now(),
        timeoutMs: 0,
        signals: {},
        retry: { configuredRetries: 0, configuredDelay: 0, attempt: 0 },
      },
    } as PluginRequestContext

    await expect(
      runAttempt(
        {
          request: context.request,
          body: null,
          context,
          signals: {
            controller: new AbortController(),
            dispatchSignal,
          },
          attemptTimeout: 0,
          plugins: [],
          handler: async () => new Response('ok'),
          state: createAttemptState(),
        },
        1
      )
    ).rejects.toBeInstanceOf(AbortError)
  })

  it('does not cancel a response that wins resolution before a later abort', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined)
    let resolveHandler!: (response: Response) => void
    global.fetch = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveHandler = resolve
        })
    )

    const controller = new AbortController()
    const f = createClient({ attemptTimeout: 100, timeout: 1000 })
    const promise = f('https://example.com/response-wins', {
      signal: controller.signal,
    })

    await vi.waitFor(() => expect(resolveHandler).toBeTypeOf('function'))
    resolveHandler(
      new Response(new ReadableStream({ cancel }), { status: 200 })
    )
    await Promise.resolve()
    controller.abort(new Error('cancelled after response won'))

    await expect(promise).resolves.toBeInstanceOf(Response)
    await Promise.resolve()
    expect(cancel).not.toHaveBeenCalled()
  })

  it('clears a managed timeout when DOMException construction is unavailable', () => {
    vi.stubGlobal(
      'DOMException',
      class {
        constructor() {
          throw new Error('DOMException unavailable')
        }
      }
    )

    try {
      const managed = createManagedTimeoutSignal(100)
      expect(managed.signal.aborted).toBe(false)
      managed.clear()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('clears the attempt timer after a successful attempt', async () => {
    global.fetch = vi.fn().mockResolvedValue(new Response('ok'))
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')

    const f = createClient({ attemptTimeout: 100, timeout: 1000 })
    await f('https://example.com/timer-cleanup')

    expect(clearTimeoutSpy).toHaveBeenCalled()
    clearTimeoutSpy.mockRestore()
  })

  it('reports a direct response outcome with an active dispatch signal', async () => {
    const dispatchController = new AbortController()
    const context = {
      request: new Request('https://example.com'),
      init: {},
      state: Object.create(null),
      metadata: {
        startedAt: Date.now(),
        timeoutMs: 0,
        signals: {},
        retry: { configuredRetries: 0, configuredDelay: 0, attempt: 0 },
      },
    } as PluginRequestContext

    await expect(
      runAttempt(
        {
          request: context.request,
          body: null,
          context,
          signals: {
            controller: new AbortController(),
            dispatchSignal: dispatchController.signal,
          },
          attemptTimeout: 0,
          plugins: [],
          handler: async () => new Response('ok'),
          state: createAttemptState(),
        },
        1
      )
    ).resolves.toBeInstanceOf(Response)
  })

  it('covers controller and attempt fallback branches when dispatch abort is observed late', () => {
    const controller = new AbortController()
    const controllerDispatch = {
      get aborted() {
        controller.abort()
        return true
      },
      reason: undefined,
    } as unknown as AbortSignal

    expect(
      cancelledSignalError({
        controller,
        dispatchSignal: controllerDispatch,
      })
    ).toBeInstanceOf(AbortError)

    const attemptController = new AbortController()
    const attemptDispatch = {
      get aborted() {
        attemptController.abort()
        return true
      },
      reason: undefined,
    } as unknown as AbortSignal

    expect(
      cancelledSignalError({
        controller: new AbortController(),
        attemptTimeoutSignal: attemptController.signal,
        dispatchSignal: attemptDispatch,
      })
    ).toMatchObject({ timeoutScope: 'attempt' })
  })

  it('preserves TimeoutError causes and plain rejections for attempt deadlines', () => {
    const attemptController = new AbortController()
    attemptController.abort()
    const signals = {
      controller: new AbortController(),
      attemptTimeoutSignal: attemptController.signal,
    }

    const original = new DOMException('Timed out', 'TimeoutError')
    const withCause = classifyAttemptFailure(
      new TimeoutError('attempt timed out', original),
      signals
    )
    expect(withCause).toMatchObject({
      timeoutScope: 'attempt',
      cause: original,
    })

    const withoutCause = classifyAttemptFailure(
      new TimeoutError('attempt timed out'),
      signals
    )
    expect(withoutCause).toMatchObject({ timeoutScope: 'attempt' })

    const plain = new Error('handler rejection')
    expect(classifyAttemptFailure(plain, signals)).toMatchObject({
      timeoutScope: 'attempt',
      cause: plain,
    })
  })

  it('runs the no-dispatch-signal outcome path directly', async () => {
    const context = {
      request: new Request('https://example.com'),
      init: {},
      state: Object.create(null),
      metadata: {
        startedAt: Date.now(),
        timeoutMs: 0,
        signals: {},
        retry: { configuredRetries: 0, configuredDelay: 0, attempt: 0 },
      },
    } as PluginRequestContext

    await expect(
      runAttempt(
        {
          request: context.request,
          body: null,
          context,
          signals: { controller: new AbortController() },
          attemptTimeout: 0,
          plugins: [],
          handler: async () => new Response('direct'),
          state: createAttemptState(),
        },
        1
      )
    ).resolves.toBeInstanceOf(Response)
  })
})
