# Advanced Features

For deployment readiness, alerting, and incident response, use the canonical runbook in [production-operations.md](./production-operations.md).

## Per-request Overrides

You can override any client option on a per-request basis by passing it in the `init` parameter:

```typescript
const client = createClient({ timeout: 5000, retries: 2 })

// Override timeout and retries for this request only
await client('https://api.example.com/v1/users', {
  timeout: 1000, // 1s timeout for this request
  retries: 5, // up to 5 retries for this request
})

// Disable timeout entirely for long-running operations
await client('https://api.example.com/v1/long-process', {
  timeout: 0, // No timeout - request can run indefinitely
})
```

> **Note**: Setting `timeout: 0` disables the timeout entirely, allowing requests to run indefinitely. This is useful for streaming operations, large file uploads, or long-running processes.

```typescript
await client('https://api.example.com/v1/data', {
  retryDelay: ({ attempt }) => 100 * attempt, // linear backoff for this request
})

// Override hooks for a single request
await client('https://api.example.com/v1/metrics', {
  hooks: {
    before: (req) => console.log('Single request:', req.url),
  },
})
```

## Custom Fetch Compatibility

ffetch can wrap any fetch-compatible implementation using the `fetchHandler` option. This includes native fetch, node-fetch, undici, or framework-provided fetch (SvelteKit, Next.js, Nuxt, etc.), as well as polyfills and test runners. All advanced features (timeouts, retries, circuit breaker, hooks, pending requests) work identically regardless of the underlying fetch implementation, making ffetch highly flexible for SSR, edge, and custom environments.

## Pending Requests Monitoring

Pending requests and abort logic work identically whether you use the default global fetch or a custom fetch implementation via `fetchHandler`. All requests are tracked, and you can abort them programmatically using the controller in each `PendingRequest`.

Every `PendingRequest` always has a `controller` property, even if you did not supply an AbortController. This allows you to abort any pending request programmatically, regardless of how it was created.

Signal combination (user, timeout, transformRequest) requires `AbortSignal.any`. If your environment does not support it, you must install a polyfill before using ffetch.

You can access and monitor all active requests through the `pendingRequests` property on the client instance:

```typescript
const client = createClient()

// Start some requests
const promise1 = client('https://api.example.com/users')
const promise2 = client('https://api.example.com/posts')

// Monitor active requests
console.log(`${client.pendingRequests.length} requests in flight`)

client.pendingRequests.forEach((pending) => {
  console.log({
    url: pending.request.url,
    method: pending.request.method,
    isAborted: pending.controller.signal.aborted,
  })
})
```

### Use Cases for Pending Requests

#### Signal Combination Logic

ffetch automatically combines user, timeout, and transformRequest signals. If your environment does not support `AbortSignal.any`, install a polyfill before using ffetch (there is no fallback for signal combination).

#### 1. Abort All Pending Requests

```typescript
// Example: Abort all pending requests on page unload
window.addEventListener('beforeunload', () => {
  client.abortAll() // Instantly aborts all active requests
})
```

#### 2. Wait for All Requests to Complete

```typescript
// Example: Wait for all pending requests to complete
await Promise.allSettled(
  client.pendingRequests.map((pending) => pending.promise)
)
```

#### 3. Request Monitoring Dashboard

```typescript
// Example: Real-time monitoring
setInterval(() => {
  console.log(
    'Active requests:',
    client.pendingRequests.map((p) => ({
      url: p.request.url,
      method: p.request.method,
      aborted: p.controller.signal.aborted,
    }))
  )
}, 1000)
```

### Important Notes

- Each pending request object contains:
  - `promise` - The Promise<Response> for the request
  - `request` - The Request object with URL, headers, method, etc.
  - `controller` - The AbortController for the request (use `.abort()` to cancel)
  - Requests are automatically added when they start - preparation included, so `abortAll()` settles one that has not been dispatched yet, even while a preparation hook is still running - and removed when they complete (success or failure), even when a plugin hook throws
  - Each client instance maintains its own separate `pendingRequests` array
  - You can abort all requests at once using `client.abortAll()`

`abortAll()` and the request's own `signal` also settle a request whose preparation hook has not returned yet. `timeout` still bounds the dispatch, not the hooks, so a preparation hook that never settles is released by cancellation.

## Retry Strategies and Backoff

If a request is aborted while waiting between retries, ffetch stops waiting immediately and does not start another retry attempt.

### How a Retry Runs

Every attempt is numbered from 1, and the same sequence runs one after another:

1. **The attempt runs.** It is only offered for a retry while the budget allows it: with `retries: 2` at most three attempts run, and the retry policy is consulted after the first and the second - never after the last one the budget allows.
2. **The attempt is recorded.** `ctx.metadata.retry` describes it as `attempt`, and as `lastError` or `lastResponse` - never both, because an attempt either fails or produces a response. Every attempt is recorded, the last one the budget allows included, so a plugin that reads the metadata while the request settles sees the attempt that actually ran.
3. **`shouldRetry` decides.** It reads `attempt` (the attempt that just finished), and sees either `error` for a rejection or `response` for a resolved response - so a policy can re-send a resolved 503 as well as a failed attempt. The answer is kept as `ctx.metadata.retry.shouldRetryResult`, which stays unset for an attempt that was never offered for a retry.
4. **`onRetry` runs**, when the attempt is being re-sent. Its `attempt` argument is zero-based (`0` is the first retry), and it is told the request and the error or the response of the attempt that finished - that attempt's own outcome, never the one before it.
5. **A discarded response is released.** The body of a response that is being re-sent is cancelled, so a rejected response is not left streaming.
6. **`retryDelay` computes the wait, and the wait runs.** Aborting the request during the wait ends the wait immediately, and the retry that follows is refused before it is dispatched, so the request ends as aborted.

A retry policy or an `onRetry` hook that throws is local code failing, not the dependency: the error reaches the caller as it was raised instead of being reported as a `RetryLimitError`.

### Custom Retry Delay

You can provide a function for `retryDelay` that receives a context object:

```typescript
const client = createClient({
  retryDelay: ({ attempt, request, response, error }) => {
    // attempt: number (starts at 1 for first retry decision)
    // request: Request
    // response: Response | undefined
    // error: unknown

    // Exponential backoff with cap
    return Math.min(2 ** attempt * 1000, 30000)

    // Custom logic based on response
    if (response?.status === 429) {
      // Longer delay for rate limiting
      return 5000
    }
    return 1000
  },
})
```

### Custom Retry Logic

```typescript
const client = createClient({
  shouldRetry: ({ attempt, request, response, error }) => {
    // Don't retry more than 3 times
    if (attempt > 3) return false

    // Custom logic based on error type
    if (error instanceof NetworkError) return true

    // TimeoutScope distinguishes an attempt deadline from a whole-request deadline.
    // A legacy, manually constructed TimeoutError has no automatic scope.
    if (error instanceof TimeoutError) {
      return (
        error.timeoutScope === 'attempt' || error.timeoutScope === undefined
      )
    }

    // Retry only on 503 Service Unavailable
    return response?.status === 503
  },
})
```

### Per-Attempt Timeout Retries

```typescript
const client = createClient({
  timeout: 30_000,
  attemptTimeout: 5_000,
  retries: 2,
  retryOnTimeout: true,
})
```

`attemptTimeout` applies independently to each physical fetch attempt. `timeout` remains the whole-request cap and also covers retry delays. The attempt timer starts immediately before the fetch handler and is cleared when the attempt settles; it does not apply to response-body consumption.

`retryOnTimeout` controls the built-in policy. A custom `shouldRetry` takes precedence for timeout decisions: it can allow an attempt timeout while the flag is false, or veto it while the flag is true. It cannot override caller cancellation or an expired whole-request deadline. A manually constructed `new TimeoutError(...)` remains a normal timeout error for custom policy compatibility.

```typescript
const client = createClient({
  attemptTimeout: 5_000,
  retries: 2,
  shouldRetry: ({ error }) =>
    error instanceof TimeoutError &&
    (error.timeoutScope === 'attempt' || error.timeoutScope === undefined),
})
```

### Retry-After Header Support

By default, if the server responds with a `Retry-After` header (either in seconds or as a date), `ffetch` will honor it and use it as the delay before the next retry.

Important distinction:

- `shouldRetry` decides **whether** a retry should happen.
- `retryDelay` decides **when** that retry runs.

`Retry-After` is applied in delay timing (via retry delay behavior), not as a separate retry decision trigger.

If you override retry behavior, make sure your custom logic still handles `Retry-After` semantics if you want that behavior.

```typescript
// The server sends: Retry-After: 30
// ffetch will wait 30 seconds before retrying

// The server sends: Retry-After: Wed, 21 Oct 2015 07:28:00 GMT
// ffetch will wait until that date/time before retrying
```

> **Note**: The `timeout` option acts as a total duration cap across the entire request lifecycle, including retry wait periods. If a server responds with a large `Retry-After` value and the combined wait would exceed the configured `timeout`, the timeout fires and the request throws a `TimeoutError` — the retry wait is interrupted immediately. To allow indefinite waits, set `timeout: 0`.

## Circuit Breaker Pattern

The circuit breaker pattern protects your service from repeated failures by temporarily blocking requests after a threshold of consecutive errors. This helps prevent cascading failures and allows your system to recover gracefully.

### Monitoring Circuit State at Runtime

You can inspect the circuit breaker state at runtime using the `client.circuitOpen` property:

```typescript
if (client.circuitOpen) {
  console.warn('Circuit is open! Requests will fail fast.')
  // Optionally log, alert, or trigger fallback logic
}
```

This is useful for:

- Monitoring service health
- Logging or alerting when the circuit opens/closes
- Implementing custom fallback or degraded mode logic
- Integrating with dashboards or metrics

> **Note:** `client.circuitOpen` is provided by `circuitPlugin`. If that plugin is not installed, this extension is not available on the client.

### How it Works

- A **failure** is counted when the attempt failed against the dependency: a response with a 5xx or 429 status, or a `NetworkError`, `TimeoutError` or `RetryLimitError` thrown for the attempt. This is the same set of signals retries use, and the status is read even when `throwOnHttpError` surfaces the response as an `HttpError`. Only an error the attempt itself raised counts, which the core reports to plugins as `ctx.metadata.provenance`.
- Other 4xx responses (400, 401, 403, 404, etc.) are **not** counted as failures — they reset the consecutive failure count as if the request succeeded, with or without `throwOnHttpError`.
- Failures that are not the dependency's are never counted: a request rejected by the bulkhead, a request the caller aborted, an error thrown by a hook or plugin, and a request the circuit itself refused. That holds even when the error a hook throws is one of the core error types above, because the type describes the failure rather than who raised it. Being refused locally is not evidence that the dependency is down.
- When the number of consecutive failures reaches the `threshold`, the circuit "opens" and all further requests fail fast with a `CircuitOpenError`
- After the `reset` period (in milliseconds), the circuit "closes" and requests are allowed again
- If a request succeeds or returns a non-failure 4xx, the failure count resets
- Admission is checked when a request is prepared **and again immediately before every attempt**, so a request that was admitted while the circuit was closed and then waited — during a retry delay, for example — is refused with a `CircuitOpenError` instead of being sent into an open circuit
- If `onCircuitOpen` is configured, it runs both when the circuit opens and when requests are blocked while it is already open

### Configuration

```typescript
import { createClient } from '@fetchkit/ffetch'
import { circuitPlugin } from '@fetchkit/ffetch/plugins/circuit'

const client = createClient({
  retries: 0, // let circuit breaker handle failures
  plugins: [
    circuitPlugin({
      threshold: 5, // Open after 5 consecutive failures
      reset: 30_000, // Close after 30 seconds
      onCircuitOpen: ({ request, reason }) => {
        console.warn('Circuit open:', request.url, reason.type)
      },
      onCircuitClose: ({ request, response }) => {
        console.info('Circuit closed:', request.url, response.status)
      },
    }),
  ],
})
```

### Parameters

- `threshold`: _(number)_ — How many consecutive failures will "trip" (open) the circuit. Example: `5` means after 5 failures, the circuit opens.
- `reset`: _(number, ms)_ — How long (in milliseconds) to wait before closing the circuit and allowing requests again. Example: `30_000` is 30 seconds.
- `onCircuitOpen`: _(function)_ — Receives `{ request, reason }`. `reason.type` is `'threshold-reached'` or `'already-open'`.
- `onCircuitClose`: _(function)_ — Receives `{ request, response }` when the circuit closes on a successful recovery probe.

### Advanced Circuit Breaker Patterns

```typescript
// Different thresholds for different endpoints
import { createClient } from '@fetchkit/ffetch'
import { circuitPlugin } from '@fetchkit/ffetch/plugins/circuit'

const apiClient = createClient({
  plugins: [circuitPlugin({ threshold: 10, reset: 60_000 })], // More tolerant for API
})

const healthClient = createClient({
  plugins: [circuitPlugin({ threshold: 3, reset: 10_000 })], // Less tolerant for health checks
})
```

## Custom Error Handling

`ffetch` throws custom error classes for robust error handling. All custom errors have a `.cause` property:

- If the error is mapped from a native error (e.g., a DOMException or TypeError from fetch), `.cause` will reference the original error
- If the error is user-initiated (e.g., user aborts a request), `.cause` will be `undefined`

### Error Types

- `TimeoutError`: The request timed out
- `AbortError`: The request was aborted by the user
- `CircuitOpenError`: The circuit breaker is open and requests are blocked
- `RetryLimitError`: The retry limit was reached and the request failed
- `NetworkError`: A network error occurred (e.g., DNS failure, offline)

**Important**: `ffetch` follows the same behavior as native `fetch()` for HTTP status codes. **HTTP errors (4xx, 5xx) do not throw exceptions** - they return Response objects normally. You must check `response.ok` or `response.status` to handle HTTP errors.

### Error Handling Example

```typescript
import {
  createClient,
  TimeoutError,
  AbortError,
  CircuitOpenError,
  RetryLimitError,
  NetworkError,
} from '@fetchkit/ffetch'

const client = createClient({ timeout: 1000, retries: 2 })

try {
  const response = await client('https://example.com')

  // Check for HTTP errors manually (like native fetch)
  if (!response.ok) {
    console.log('HTTP error:', response.status, response.statusText)
    // Handle HTTP errors based on status code
    if (response.status === 404) {
      // Handle not found
    } else if (response.status >= 500) {
      // Handle server errors
    }
    return
  }

  // Handle successful response
  const data = await response.json()
} catch (err) {
  if (err instanceof TimeoutError) {
    console.log('Request timed out')
    // Maybe show a user-friendly timeout message
  } else if (err instanceof AbortError) {
    console.log('Request was cancelled')
    // User cancelled, no action needed
  } else if (err instanceof CircuitOpenError) {
    console.log('Service is currently unavailable')
    // Show maintenance message
  } else if (err instanceof RetryLimitError) {
    console.log('Request failed after retries')
    // Log the underlying error: err.cause
  } else if (err instanceof NetworkError) {
    console.log('Network connectivity issue')
    // Show offline message
  } else {
    console.log('Unknown error:', err)
    // Fallback error handling
  }
}
```

### Error Context and Debugging

```typescript
// All errors provide context for debugging
catch (err) {
  if (err instanceof RetryLimitError) {
    console.log('Request failed after all retries')
    console.log('Last error was:', err.cause)
  }

  if (err instanceof TimeoutError) {
    console.log('Request timed out')
    console.log('Original cause:', err.cause)
  }

  // For HTTP errors, check the response object:
  const response = await client('https://example.com')
  if (!response.ok) {
    console.log('HTTP error:', response.status, response.statusText)
    const errorBody = await response.text()
    console.log('Error response body:', errorBody)
  }
}
```
