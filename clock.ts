import { IClock } from "./interfaces";

// clock 
export class Clock implements IClock {
    private nextId = 1;
    private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();
    now(): number {
        return Date.now();
    }
    
    setTimeout(callback: () => void, delayMs: number): number {
        const id = this.nextId++;
        const handle = setTimeout(() => {
            this.timers.delete(id);
            callback();
        }, delayMs);
        this.timers.set(id, handle);
        return id;
    }
    clearTimeout(id: number): void {
    const handle = this.timers.get(id);
    if (handle !== undefined) {
        clearTimeout(handle);
        this.timers.delete(id);
    }
  }
}

