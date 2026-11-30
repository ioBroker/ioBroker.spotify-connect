/**
 * The timer functions of the adapter (this.setTimeout, this.setInterval, ...). js-controller clears their timers
 * when the instance stops. The tests pass the timers of Node.js.
 */
export interface Timers {
    setTimeout: (callback: () => void, ms: number) => ioBroker.Timeout | undefined;
    clearTimeout: (timer: ioBroker.Timeout | undefined) => void;
    setInterval: (callback: () => void, ms: number) => ioBroker.Interval | undefined;
    clearInterval: (timer: ioBroker.Interval | undefined) => void;
}
