/** Longest delay of the setting "Stop players after pause". The same value is the maximum in admin/jsonConfig.json. */
export const MAX_STOP_AFTER_SEC = 24 * 3600;

/**
 * The number in the value of a control state, null if there is none. Numbers as text are fine, scripts and
 * visualizations write them; Number() alone would turn null, "" and false into 0.
 */
export function toNumber(value: unknown): number | null {
    if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) {
        return null;
    }
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

/** Delay in ms for the setting "Stop players after pause". setTimeout of the adapter throws if a delay is too long. */
export function stopDelayMs(seconds: unknown): number {
    return Math.min(Math.max(Number(seconds) || 0, 0), MAX_STOP_AFTER_SEC) * 1000;
}

/**
 * The value of `player.state` (role media.state) for a status of Soloist: 0 pause, 1 play, 2 stop.
 *
 * @param status idle, playing, paused or buffering
 */
export function playerState(status: string): number {
    if (status === 'playing' || status === 'buffering') {
        return 1;
    }
    return status === 'paused' ? 0 : 2;
}
