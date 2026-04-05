import { Campaign } from "./campaign";
import { IClock, CampaignConfig } from "./interfaces";

// FAKE CLOCK for testing — manual control over time and timers

class FakeClock implements IClock {
    private _now: number;
    private timers: { id: number; at: number; cb: () => void }[] = [];
    private nextId = 1;

    constructor(startMs = 0) {
        this._now = startMs;
    }

    now() { return this._now; }

    setTimeout(cb: () => void, delay: number): number {
        const id = this.nextId++;
        this.timers.push({ id, at: this._now + delay, cb });
        return id;
    }

    clearTimeout(id: number): void {
        this.timers = this.timers.filter(t => t.id !== id);
    }

    // advance time and fire any due timers in order
    advance(ms: number): void {
        this._now += ms;
        const due = this.timers.filter(t => t.at <= this._now);
        this.timers = this.timers.filter(t => t.at > this._now);
        due.sort((a, b) => a.at - b.at).forEach(t => t.cb());
    }
}

// HELPERS

const flushPromises = async () => {
    await Promise.resolve();
    await Promise.resolve();
};

const ONE_MIN_MS  = 60 * 1000;
const ONE_HOUR_MS = 60 * ONE_MIN_MS;

// 10:00 AM UTC on 1970-01-01 — conveniently within a 09:00-17:00 window
const TEN_AM_UTC = 10 * ONE_HOUR_MS;

const makeConfig = (overrides: Partial<CampaignConfig> = {}): CampaignConfig => ({
    customerList: ["111", "222", "333"],
    startTime: "09:00",
    endTime: "17:00",
    maxConcurrentCalls: 2,
    maxDailyMinutes: 120,
    maxRetries: 1,
    retryDelayMs: ONE_HOUR_MS,
    ...overrides,
});

// LIFECYCLE

describe("Lifecycle", () => {
    test("starts in idle state before start() is called", () => {
        const clock = new FakeClock(TEN_AM_UTC);
        const handler = jest.fn().mockResolvedValue({ answered: true, durationMs: 1000 });
        const campaign = new Campaign(makeConfig(), handler, clock);
        expect(campaign.getStatus().state).toBe("idle");
    });

    test("transitions to running after start()", () => {
        const clock = new FakeClock(TEN_AM_UTC);
        const handler = jest.fn().mockResolvedValue({ answered: true, durationMs: 1000 });
        const campaign = new Campaign(makeConfig(), handler, clock);
        campaign.start();
        expect(campaign.getStatus().state).toBe("running");
    });

    test("throws if start() is called more than once", () => {
        const clock = new FakeClock(TEN_AM_UTC);
        const handler = jest.fn().mockResolvedValue({ answered: true, durationMs: 1000 });
        const campaign = new Campaign(makeConfig(), handler, clock);
        campaign.start();
        expect(() => campaign.start()).toThrow();
    });

    test("pause() sets state to paused", () => {
        const clock = new FakeClock(TEN_AM_UTC);
        const handler = jest.fn().mockResolvedValue({ answered: true, durationMs: 1000 });
        const campaign = new Campaign(makeConfig(), handler, clock);
        campaign.start();
        campaign.pause();
        expect(campaign.getStatus().state).toBe("paused");
    });

    test("resume() sets state back to running", () => {
        const clock = new FakeClock(TEN_AM_UTC);
        const handler = jest.fn().mockResolvedValue({ answered: true, durationMs: 1000 });
        const campaign = new Campaign(makeConfig(), handler, clock);
        campaign.start();
        campaign.pause();
        campaign.resume();
        expect(campaign.getStatus().state).toBe("running");
    });

    test("reaches completed when all customers are settled", async () => {
        const clock = new FakeClock(TEN_AM_UTC);
        const handler = jest.fn().mockResolvedValue({ answered: true, durationMs: 1000 });
        const campaign = new Campaign(
            makeConfig({ customerList: ["111"], maxConcurrentCalls: 1 }),
            handler,
            clock
        );
        campaign.start();
        await flushPromises();
        expect(campaign.getStatus().state).toBe("completed");
    });
});

// WORKING HOURS

describe("Working hours", () => {
    test("no calls initiated before startTime", async () => {
        // 08:00 — one hour before the 09:00 window
        const clock = new FakeClock(8 * ONE_HOUR_MS);
        const handler = jest.fn().mockResolvedValue({ answered: true, durationMs: 1000 });
        const campaign = new Campaign(makeConfig(), handler, clock);
        campaign.start();
        await flushPromises();
        expect(handler).not.toHaveBeenCalled();
    });

    test("no calls initiated after endTime", async () => {
        // 18:00 — one hour after the 17:00 window closes
        const clock = new FakeClock(18 * ONE_HOUR_MS);
        const handler = jest.fn().mockResolvedValue({ answered: true, durationMs: 1000 });
        const campaign = new Campaign(makeConfig(), handler, clock);
        campaign.start();
        await flushPromises();
        expect(handler).not.toHaveBeenCalled();
    });

    test("calls are made when within working hours", async () => {
        const clock = new FakeClock(TEN_AM_UTC);
        const handler = jest.fn().mockResolvedValue({ answered: true, durationMs: 1000 });
        const campaign = new Campaign(makeConfig(), handler, clock);
        campaign.start();
        await flushPromises();
        expect(handler).toHaveBeenCalled();
    });

    test("resumes automatically when the working window opens", async () => {
        // start at 08:00, before the 09:00 window
        const clock = new FakeClock(8 * ONE_HOUR_MS);
        const handler = jest.fn().mockResolvedValue({ answered: true, durationMs: 1000 });
        const campaign = new Campaign(makeConfig(), handler, clock);
        campaign.start();
        await flushPromises();
        expect(handler).not.toHaveBeenCalled();

        // advance 1 hour to 09:00 — window opens
        clock.advance(ONE_HOUR_MS);
        await flushPromises();
        expect(handler).toHaveBeenCalled();
    });

    test("startTime >= endTime blocks all calls (edge case)", async () => {
        const clock = new FakeClock(TEN_AM_UTC);
        const handler = jest.fn().mockResolvedValue({ answered: true, durationMs: 1000 });
        const campaign = new Campaign(
            makeConfig({ startTime: "17:00", endTime: "09:00" }),
            handler,
            clock
        );
        campaign.start();
        await flushPromises();
        expect(handler).not.toHaveBeenCalled();
    });
});

// CONCURRENCY

describe("Concurrency", () => {
    test("does not exceed maxConcurrentCalls", async () => {
        const clock = new FakeClock(TEN_AM_UTC);
        // calls never resolve — keeps active slots occupied
        const handler = jest.fn().mockImplementation(
            () => new Promise(() => {})
        );
        const campaign = new Campaign(
            makeConfig({ customerList: ["111", "222", "333"], maxConcurrentCalls: 2 }),
            handler,
            clock
        );
        campaign.start();
        await flushPromises();
        expect(campaign.getStatus().activeCalls).toBe(2);
        expect(handler).toHaveBeenCalledTimes(2);
    });

    test("starts the next call as soon as a slot frees", async () => {
        const clock = new FakeClock(TEN_AM_UTC);
        const resolvers: (() => void)[] = [];
        const handler = jest.fn().mockImplementation(
            () => new Promise<{ answered: boolean; durationMs: number }>(resolve => {
                resolvers.push(() => resolve({ answered: true, durationMs: 1000 }));
            })
        );
        const campaign = new Campaign(
            makeConfig({ customerList: ["111", "222"], maxConcurrentCalls: 1 }),
            handler,
            clock
        );
        campaign.start();
        await flushPromises();
        expect(handler).toHaveBeenCalledTimes(1);

        // complete the first call — slot opens
        resolvers[0]();
        await flushPromises();
        expect(handler).toHaveBeenCalledTimes(2);
    });
});

// RETRIES

describe("Retries", () => {
    test("failed call is retried after retryDelayMs", async () => {
        const clock = new FakeClock(TEN_AM_UTC);
        const handler = jest.fn()
            .mockResolvedValueOnce({ answered: false, durationMs: 1000 })
            .mockResolvedValue({ answered: true, durationMs: 1000 });
        const campaign = new Campaign(
            makeConfig({ customerList: ["111"], maxRetries: 1 }),
            handler,
            clock
        );
        campaign.start();
        await flushPromises();
        expect(handler).toHaveBeenCalledTimes(1);
        expect(campaign.getStatus().pendingRetries).toBe(1);

        // advance past retry delay
        clock.advance(ONE_HOUR_MS);
        await flushPromises();
        expect(handler).toHaveBeenCalledTimes(2);
        expect(campaign.getStatus().pendingRetries).toBe(0);
    });

    test("permanently fails after maxRetries exhausted", async () => {
        const clock = new FakeClock(TEN_AM_UTC);
        // always fails
        const handler = jest.fn().mockResolvedValue({ answered: false, durationMs: 1000 });
        const campaign = new Campaign(
            makeConfig({ customerList: ["111"], maxRetries: 1 }),
            handler,
            clock
        );
        campaign.start();
        await flushPromises();

        // trigger the one allowed retry
        clock.advance(ONE_HOUR_MS);
        await flushPromises();

        expect(campaign.getStatus().totalFailed).toBe(1);
        expect(campaign.getStatus().state).toBe("completed");
    });

    test("pendingRetries count is reflected in status", async () => {
        const clock = new FakeClock(TEN_AM_UTC);
        const handler = jest.fn().mockResolvedValue({ answered: false, durationMs: 1000 });
        const campaign = new Campaign(
            makeConfig({ customerList: ["111", "222"], maxConcurrentCalls: 2, maxRetries: 1 }),
            handler,
            clock
        );
        campaign.start();
        await flushPromises();
        expect(campaign.getStatus().pendingRetries).toBe(2);
    });
});

// DAILY CAP

describe("Daily cap", () => {
    test("no new calls started when cap is exhausted", async () => {
        const clock = new FakeClock(TEN_AM_UTC);
        // cap = 1 min, each call = 1 min → exhausted after 1 call
        const handler = jest.fn().mockResolvedValue({ answered: true, durationMs: ONE_MIN_MS });
        const campaign = new Campaign(
            makeConfig({ customerList: ["111", "222"], maxDailyMinutes: 1, maxConcurrentCalls: 1 }),
            handler,
            clock
        );
        campaign.start();
        await flushPromises();
        expect(handler).toHaveBeenCalledTimes(1);
    });

    test("dailyMinutesUsed is tracked correctly", async () => {
        const clock = new FakeClock(TEN_AM_UTC);
        const handler = jest.fn().mockResolvedValue({ answered: true, durationMs: 2 * ONE_MIN_MS });
        const campaign = new Campaign(
            makeConfig({ customerList: ["111"], maxConcurrentCalls: 1 }),
            handler,
            clock
        );
        campaign.start();
        await flushPromises();
        expect(campaign.getStatus().dailyMinutesUsed).toBe(2);
    });

    test("daily cap resets at midnight and calls resume", async () => {
        const clock = new FakeClock(TEN_AM_UTC);
        const handler = jest.fn().mockResolvedValue({ answered: true, durationMs: ONE_MIN_MS });
        const campaign = new Campaign(
            makeConfig({ customerList: ["111", "222"], maxDailyMinutes: 1, maxConcurrentCalls: 1 }),
            handler,
            clock
        );
        campaign.start();
        await flushPromises();
        expect(handler).toHaveBeenCalledTimes(1); // cap hit after first call

        // advance 14h to midnight (00:00 next day) — cap resets
        clock.advance(14 * ONE_HOUR_MS);
        await flushPromises();

        // advance 9h to 09:00 — working window opens
        clock.advance(9 * ONE_HOUR_MS);
        await flushPromises();
        expect(handler).toHaveBeenCalledTimes(2);
    });
});

// PAUSE / RESUME

describe("Pause / Resume", () => {
    test("no new calls initiated while paused", async () => {
        const clock = new FakeClock(TEN_AM_UTC);
        const resolvers: (() => void)[] = [];
        const handler = jest.fn().mockImplementation(
            () => new Promise<{ answered: boolean; durationMs: number }>(resolve => {
                resolvers.push(() => resolve({ answered: true, durationMs: 1000 }));
            })
        );
        const campaign = new Campaign(
            makeConfig({ customerList: ["111", "222"], maxConcurrentCalls: 1 }),
            handler,
            clock
        );
        campaign.start();
        await flushPromises();
        campaign.pause();

        // complete the active call while paused
        resolvers[0]();
        await flushPromises();

        // second call must not have started
        expect(handler).toHaveBeenCalledTimes(1);
    });

    test("resumes and starts new calls after resume()", async () => {
        const clock = new FakeClock(TEN_AM_UTC);
        const resolvers: (() => void)[] = [];
        const handler = jest.fn().mockImplementation(
            () => new Promise<{ answered: boolean; durationMs: number }>(resolve => {
                resolvers.push(() => resolve({ answered: true, durationMs: 1000 }));
            })
        );
        const campaign = new Campaign(
            makeConfig({ customerList: ["111", "222"], maxConcurrentCalls: 1 }),
            handler,
            clock
        );
        campaign.start();
        await flushPromises();
        campaign.pause();
        resolvers[0]();
        await flushPromises();
        expect(handler).toHaveBeenCalledTimes(1);

        campaign.resume();
        await flushPromises();
        expect(handler).toHaveBeenCalledTimes(2);
    });
});
