# Design Document — Call Campaign Simulator

## Architecture

The `Campaign` class is a **single-threaded event-driven scheduler**. It does not use polling loops or `setInterval`; instead it responds to discrete events:

| Event                          | Handler                                                             |
| ------------------------------ | ------------------------------------------------------------------- |
| `start()` / `resume()`         | calls `tick()`                                                      |
| A call completes               | `onCallComplete()` → `tick()`                                       |
| A retry timer fires            | directly calls `startCall()` or re-splices the entry, then `tick()` |
| The window-open timer fires    | `tick()`                                                            |
| The midnight-reset timer fires | `resetDayTracking()` → `tick()`                                     |

`tick()` is the central decision loop. It asks two questions:

1. **Can I start a call right now?** (state running, slots free, in window, cap not exhausted)
2. **Is there a callable entry?** (unprocessed number not awaiting a retry)

It starts calls in a tight `while` loop until one of those conditions fails, then arms a wake-up timer if applicable.

---

## Key design decisions

### 1. Retry re-insertion vs. separate queue

**Decision:** When a retry timer fires and the campaign cannot immediately place the call (out of hours, cap exhausted, paused), the entry is `splice`d back into the `customers` array at `nextIndex`.

**Why:** Keeping a single canonical list eliminates a separate "retry-ready queue" and the reconciliation logic that would require. When `tick()` resumes, it naturally encounters the re-inserted entry.

**Trade-off:** Multiple retries from different numbers could be spliced in simultaneously, changing relative order. This is intentional — retried numbers are given priority over new numbers that have never been tried. If strict FIFO across retries were required, a priority queue keyed on "retry fire time" would be the right structure.

### 2. `nextIndex` pointer

**Decision:** `nextIndex` walks forward through `customers` once per new call. Entries that have been retried are spliced back before `nextIndex`, so they're picked up before new numbers.

**Alternative considered:** A separate "ready" set. Rejected because it would need to be kept in sync with `customers`, increasing complexity with no benefit for the given constraints.

### 3. Call duration accounting

**Decision:** Call duration is recorded at `onCallComplete` time using `result.durationMs` (as reported by the handler), not by diffing `clock.now()`.

**Why:** The `CallHandler` contract says `durationMs` is the authoritative duration. Using the clock diff would work for real calls but would produce incorrect results with a simulated clock that advances time inside the handler's promise resolution.

### 4. Daily cap — "no new calls if doing so would risk exceeding"

The spec says no new calls if starting one _would risk_ exceeding the cap. Since we don't know call duration up front, we interpret this conservatively as: **no new calls once `dailyMsUsed >= maxDailyMinutes * 60_000`**. A call already in progress when the cap is hit is allowed to finish.

### 5. Working-window edge: `endTime <= startTime`

If `startTime >= endTime` (e.g., `"17:00"` / `"09:00"`), the window is treated as zero-width for that day and no calls are placed. An overnight window (e.g., `"22:00"` / `"06:00"`) is **not** supported — this is flagged in the warning and documented here. Supporting overnight windows would require treating midnight as a mid-window event, which significantly complicates the boundary math. The spec describes a normal business-hours pattern so this was deemed out of scope.

### 6. Pause behaviour

`pause()` cancels the window-wake timer so the campaign does not attempt to restart itself while paused. Active calls are allowed to finish (per spec). Their completion callbacks check `state !== "running"` before calling `tick()`, so they do not inadvertently resume processing.

### 7. Completion detection

Completion is checked after every call completion. The predicate is:

```
all customers are (succeeded || permanentlyFailed) AND pendingRetries is empty
```

We cancel the midnight and window timers on completion to avoid spurious `tick()` calls against a finished campaign.

---

## Timezone support (Plus Task)

### Approach

All time-boundary computations go through [Luxon](https://moment.github.io/luxon/), which ships with full IANA timezone data. The campaign stores a resolved timezone string (`this.tz`) computed once at construction time.

Three helpers centralise the TZ-aware logic:

- `toZonedDT(utcMs, tz)` — convert a UTC ms to a Luxon DateTime in the campaign TZ.
- `boundaryMs(utcMs, tz, hhmm)` — returns the UTC ms for a given `HH:mm` on the same calendar day as `utcMs`, in the campaign TZ.
- `nextMidnightMs(utcMs, tz)` — returns the UTC ms of the next midnight in the campaign TZ.

The `IClock` itself remains timezone-agnostic: it always deals in UTC ms. Timezone conversion is entirely a campaign concern.

### DST transitions

Luxon handles DST automatically. When `boundaryMs` is called near a DST gap (e.g., clocks spring forward), Luxon resolves the resulting ambiguous or non-existent local time using its default strategy (the "later" interpretation for gaps). This means:

- **Spring forward (gap):** The working window may be slightly shorter by up to 1 hour on that day. No calls will be made during the gap period.
- **Fall back (overlap):** The working window may appear longer by 1 hour on that day.

Both are acceptable real-world behaviours.

### Invalid timezone handling

If an unsupported or misspelled timezone string is provided, `resolveTimezone()` emits a `console.warn` and falls back to `"UTC"` rather than crashing. This is appropriate for a background service: crashing during a live campaign due to a config typo is worse than running in UTC with a warning.

---

## Edge cases identified

| Edge case                                  | Handling                                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------------------------ |
| Campaign started outside working hours     | `tick()` finds `isWithinWorkingHours() = false`, arms a window-open timer, waits.          |
| Daily cap already at limit at start of day | Same — `isDailyCapExhausted()` short-circuits `canStartCall()`, waits for midnight.        |
| All customers fail all retries             | `isComplete()` returns true immediately after the last call; state → `"completed"`.        |
| `maxConcurrentCalls = 1`                   | Works correctly; the `while` loop in `tick()` exits after one iteration.                   |
| `maxRetries = 0`                           | Failed calls are permanently failed immediately, no retries scheduled.                     |
| `customerList` is empty                    | `isComplete()` is true before the first `tick()` returns; state → `"completed"` instantly. |
| `resume()` called when not paused          | No-op; guarded by state check.                                                             |
| `start()` called twice                     | Throws — prevents duplicate processing.                                                    |
| Retry fires while paused                   | Entry is spliced back into the list; when `resume()` is called, `tick()` picks it up.      |
| Call handler throws (rejects)              | Caught in `.catch()`, treated as unanswered call with elapsed duration.                    |
| `endTime` equals `startTime`               | Treated as zero-width window; no calls made; wake-up fires for tomorrow's start.           |
| DST spring-forward on window boundary      | Luxon resolves to post-gap time; window is slightly shorter, no crash.                     |
| Invalid timezone string                    | Falls back to UTC with a console warning.                                                  |
