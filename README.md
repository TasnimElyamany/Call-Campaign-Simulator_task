# Call Campaign Simulator

A TypeScript simulation of an outbound call campaign engine. No real calls are made — all calls are simulated via an injected `CallHandler`. Time is fully controlled via an injected `IClock`, making the system deterministic and testable.

---

## Requirements

- Node.js 18+
- npm

---

## Setup

```bash
npm install
```

---

## Build

```bash
npx tsc
```

Compiled output goes to `dist/`.

---

## Running Tests

```bash
npm test
```

Uses [Jest](https://jestjs.io/) with [ts-jest](https://kulshekhar.github.io/ts-jest/) — no compile step needed before running tests.

To run a specific test file:

```bash
npx jest compain.test.ts
```

To run tests matching a name pattern:

```bash
npx jest --testNamePattern="Working hours"
```

---

## Test Structure

Tests are in `compain.test.ts` and organised into six `describe` blocks:

### Lifecycle
Covers the campaign state machine:
- Starts in `idle` state
- Transitions to `running` after `start()`
- Throws if `start()` is called more than once
- `pause()` → `paused`, `resume()` → `running`
- Reaches `completed` when all customers are settled

### Working Hours
Covers the `startTime` / `endTime` calling window:
- No calls before `startTime`
- No calls after `endTime`
- Calls are made when within the window
- Campaign resumes automatically when the window opens
- `startTime >= endTime` blocks all calls (edge case)

### Concurrency
Covers the `maxConcurrentCalls` limit:
- Never exceeds the configured concurrent call limit
- Starts the next call as soon as a slot frees

### Retries
Covers retry scheduling:
- Failed call is retried after `retryDelayMs`
- Number is permanently failed after `maxRetries` exhausted
- `pendingRetries` count is reflected in `getStatus()`

### Daily Cap
Covers the `maxDailyMinutes` limit:
- No new calls started when the cap is exhausted
- `dailyMinutesUsed` is tracked correctly
- Cap resets at midnight and calls resume the next working day

### Pause / Resume
Covers the pause/resume flow:
- No new calls initiated while paused (active calls may finish)
- New calls start immediately after `resume()`

---

## How Tests Control Time

All tests use a `FakeClock` instead of the real system clock. This lets tests:

- **Set a starting time** — e.g. `new FakeClock(10 * 60 * 60 * 1000)` starts at 10:00 AM UTC
- **Advance time manually** — e.g. `clock.advance(ONE_HOUR_MS)` jumps forward 1 hour and fires any timers that fall within that window

This makes timezone boundaries, midnight resets, and retry delays testable without any real waiting.

---

## Assumptions

See `technical_documentation-Design.md` for a full list of design decisions and edge case handling.
