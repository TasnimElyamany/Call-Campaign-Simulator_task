import {DateTime} from 'luxon';
import { IClock , ICampaign , CallHandler, CallResult, CampaignConfig, CampaignState, CampaignStatus } from './interfaces';


interface CustomerEntry{
    phoneNumber: string;
    retries: number;
    issuccessful: boolean;
    permanentlyFailed: boolean;
}

interface ScheduledRetry{
    customerEntry: CustomerEntry;
    timerId: number;
}

// ------------- helper methods--------------//

// parsing time from "HH:mm" format
function parseHHmm(hhmm: string):{hours: number, minutes: number}{
    const [hoursStr, minutesStr] = hhmm.split(':').map(Number);
    if (isNaN(hoursStr) || isNaN(minutesStr) || hoursStr < 0 || hoursStr > 23 || minutesStr < 0 || minutesStr > 59) {
        throw new Error(`Invalid time format: ${hhmm}. Expected "HH:mm" with valid hours and minutes.`);
    }
    return { hours: hoursStr, minutes: minutesStr };
}

// resolving timezone from IANA format
function resolveTimezone(tz?: string): string{
    if(!tz) return "UTC";
    const validtz= DateTime.now().setZone(tz);
    if(!validtz.isValid){
        throw new Error(`Invalid timezone: ${tz}. Please provide a valid IANA timezone string.`);
        // or we could fall back to UTC instead of throwing an error and just throw a warning
        // console.warn(`Warning: Invalid timezone "${tz}". Defaulting to UTC.`);
        // return "UTC";
    }
    return tz;
}

// converts a UTC ms timestamp to a Luxon DateTime in the campaign timezone
function toZonedDateTime(utcMs: number, tz: string): DateTime{
    return DateTime.fromMillis(utcMs, { zone: tz });
}

// next midnight
function nextmidnightMs(utcMs: number, tz: string): number{
    const zoned = toZonedDateTime(utcMs, tz);
    const nextMidnight = zoned.plus({ days: 1 }).startOf("day");
    return nextMidnight.toMillis();
}

/**
 * Given a UTC timestamp, a timezone, and an "HH:mm" time string,
 * returns the UTC ms for that time on the same calendar day (in the campaign timezone).
 * Used to compute the start and end of the daily calling window.
 */
function boundaryMs(utcMs: number, tz: string, hhmm: string): number {
  const { hours, minutes } = parseHHmm(hhmm);
  const zoned = toZonedDateTime(utcMs, tz);
  return zoned.set({ hour: hours, minute: minutes, second: 0, millisecond: 0 }).toMillis();
}


// Campaign class
export class Campaign implements ICampaign {

    private readonly config: CampaignConfig;
    private readonly callHandler: CallHandler;
    private readonly clock: IClock;
    private readonly timezone: string;  // readonly to guarantee immutability after initialization
    private state: CampaignState = "idle";

    // customers tracking
    private readonly customers: CustomerEntry[] = [];
    private nextIndex = 0;

    private activeCalls = 0;
    private readonly pendingRetries : Map<CustomerEntry, ScheduledRetry> = new Map();

    // daily cap
    private dailyMsUsed = 0;
    private currentDayStartMs = 0;
    private midnightTimerId: number | null = null;

    // Id for the wake up at next window open timer.
    private windowTimerId: number | null = null;

    constructor(config: CampaignConfig, callHandler: CallHandler, clock: IClock) {
        this.config = config;
        this.callHandler = callHandler;
        this.clock = clock;
        this.timezone = resolveTimezone(config.timezone);
        
        parseHHmm(config.startTime);
        parseHHmm(config.endTime);

        this.customers = config.customerList.map(phoneNumber => ({
            phoneNumber: phoneNumber,
            retries: 0,
            issuccessful: false,
            permanentlyFailed: false
        }));
    }

    // public API methods
    start(): void{
        if(this.state !== "idle"){
            throw new Error(`Cannot start campaign from state ${this.state}. Campaign can only be started from "idle" state.`);
        }
        this.state = "running";
        this.initDailyTracking();
        this.tick();
    }
    pause(): void{
        if(this.state !== "running") return;
        this.state = "paused";
        this.cancelWindowTimers();
    }

    resume(): void{
        if(this.state !== "paused") return;
        this.state = "running";
        this.tick();
    }

    getStatus(): CampaignStatus{
        return {
            state: this.state,
            totalProcessed: this.customers.filter(c => c.issuccessful).length,
            totalFailed: this.customers.filter(c => c.permanentlyFailed).length,
            activeCalls: this.activeCalls,
            pendingRetries: this.pendingRetries.size,
            dailyMinutesUsed: Math.floor(this.dailyMsUsed / 60000)
        };
    }


    // --- scheduling and call logic methods --- //
    // to make calls again
    private tick(): void{
        if(this.state !== "running") return;
        while(this.canStartCall()){
            const entry = this.nextCollableEntry();
            if(!entry) break; // no more customers to call
            this.startCall(entry);
        }
        if(!this.isCompleted()){
            this.scheduleWakeUpIfNeeded();
        }
    }

    private canStartCall(): boolean {
        if (this.state !== "running") return false;
        if (this.activeCalls >= this.config.maxConcurrentCalls) return false;
        if (!this.isWithinWorkingHours()) return false;
        if (this.isDailyCapExhausted()) return false;
        return true;
    }

    private nextCollableEntry(): CustomerEntry | null {
        while(this.nextIndex < this.customers.length){
            const entry = this.customers[this.nextIndex];
            if(!entry.issuccessful &&
               !entry.permanentlyFailed &&
               !this.pendingRetries.has(entry)
            ){
                this.nextIndex++;
                return entry;
            } 
            this.nextIndex++;
        }
        return null;
    }

    //--------------- call handling logic-------------------//

    private startCall(entry: CustomerEntry): void {
        this.activeCalls++;
        const startMs = this.clock.now();
    
        this.callHandler(entry.phoneNumber)
          .then((result: CallResult) => {
            this.onCallComplete(entry, result, startMs);
          })
          .catch(() => {
            // treat the thrown error the same as an unanswered call. as they both consumed the same.
            const durationMs = this.clock.now() - startMs;
            this.onCallComplete(entry, { answered: false, durationMs }, startMs);
          });
      }
    
    private onCallComplete(
        entry: CustomerEntry,
        result: CallResult,
        _startMs: number
      ): void {
        this.activeCalls--;
    
        // Accumulate duration against today's daily cap.
        this.accumulateDuration(result.durationMs);
    
        if (result.answered) {
          entry.issuccessful = true;
        } else {
          this.handleFailure(entry);
        }
    
        if (this.isCompleted()) {
          this.finalize();
          return;
        }
    
        this.tick();
      }
    
    private handleFailure(entry: CustomerEntry): void {
        if (entry.retries < this.config.maxRetries) {
          this.scheduleRetry(entry);
        } else {
          entry.permanentlyFailed = true;
        }
    }

      // ------------- daily tracking and window scheduling methods --------------//

    private scheduleRetry(entry: CustomerEntry): void {
        const timerId = this.clock.setTimeout(() => {
            this.pendingRetries.delete(entry);
            entry.retries++;

            if(this.state === "running" && this.canStartCall()){
                this.startCall(entry);
            }else if(this.state === "running"){
                this.customers.splice(this.nextIndex, 0, entry);
                this.tick();
            }else{
                this.customers.splice(this.nextIndex, 0, entry);
            }
        }, this.config.retryDelayMs);

        this.pendingRetries.set(entry, { customerEntry: entry, timerId });
    }

    // working hours 
    private isWithinWorkingHours(): boolean {
        const nowMs = this.clock.now();
        const start = boundaryMs(nowMs, this.timezone, this.config.startTime);
        const end = boundaryMs(nowMs, this.timezone, this.config.endTime);

        if (start >= end) {
            // edge case: startTime >= endTime
            return false;
        }

        return nowMs >= start && nowMs < end;
    }
    // returns UTC ms for the next working window start
    private nextWindowOpenMs(): number {
        const nowMs = this.clock.now();
        const todayStart = boundaryMs(nowMs, this.timezone, this.config.startTime);

        if (nowMs < todayStart) {
        return todayStart;
        }

        // already past today's start — next open is tomorrow.
        const tomorrowMs = nextmidnightMs(nowMs, this.timezone);
        return boundaryMs(tomorrowMs, this.timezone, this.config.startTime);
    }
    // daily cap
    private isDailyCapExhausted(): boolean {
        const maxMs = this.config.maxDailyMinutes * 60000;
        return this.dailyMsUsed >= maxMs;
    }
    private accumulateDuration(durationMs: number): void {
        this.rollOverDailyCapIfNeeded();  
        this.dailyMsUsed += durationMs;
    }
    private rollOverDailyCapIfNeeded(): void {
        const nowMs = this.clock.now();
        if(nowMs >= nextmidnightMs(this.currentDayStartMs, this.timezone)){
            this.resetDailyTracking(nowMs);
        }
    }
    private initDailyTracking(): void {
        const nowMs = this.clock.now();
        const zoned = toZonedDateTime(nowMs, this.timezone);
        this.currentDayStartMs = zoned.toMillis();
        this.armMidnightTimer();
    }
    private resetDailyTracking(nowMs: number): void {
        this.dailyMsUsed = 0;
        const zoned = toZonedDateTime(nowMs, this.timezone).startOf("day");  // snap to midnight in the campaign timezone
        this.currentDayStartMs = zoned.toMillis();
        this.armMidnightTimer();
    }
    private armMidnightTimer(): void {
        if(this.midnightTimerId !== null){
            this.clock.clearTimeout(this.midnightTimerId);
        }
        const nowMs = this.clock.now();
        const MidnightMs = nextmidnightMs(nowMs, this.timezone);
        const delay = MidnightMs - nowMs;
        this.midnightTimerId = this.clock.setTimeout(() => {
            this.midnightTimerId = null;
            this.resetDailyTracking(this.clock.now());
            // new day the cap has been reset
            this.tick();
        }, delay);

    }

    // wake-up timer (out of hours or waiting for retry)
    private scheduleWakeUpIfNeeded(): void {

        if (this.windowTimerId !== null) return; // guard against double-scheduling

        let wakeMs: number | null = null;

        if (!this.isWithinWorkingHours()) {
            wakeMs = this.nextWindowOpenMs();
        } else if (this.isDailyCapExhausted()) {
            wakeMs = nextmidnightMs(this.clock.now(), this.timezone); // exhausted —> wake at midnight when it resets.
        }

        if (wakeMs === null) return;

        const delay = wakeMs - this.clock.now();
        if (delay <= 0) {
            // already there — just tick again
            this.tick();
            return;
        }

        this.windowTimerId = this.clock.setTimeout(() => {
        this.windowTimerId = null;
        this.tick();
        }, delay);
    }

    private cancelWindowTimers(): void {
        if(this.windowTimerId !== null){
            this.clock.clearTimeout(this.windowTimerId);
            this.windowTimerId = null;
        }
    }

    // ------------- completion logic --------------//
    private isCompleted(): boolean {
        const allSettled = this.customers.every(c => c.issuccessful || c.permanentlyFailed);
        return allSettled && this.pendingRetries.size === 0;
    }

    private finalize(): void {
        this.state = "completed";
        this.cancelWindowTimers();
        if(this.midnightTimerId !== null){
            this.clock.clearTimeout(this.midnightTimerId);
            this.midnightTimerId = null;
        }
    }
}