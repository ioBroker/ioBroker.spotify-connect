import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { stripVTControlCharacters } from 'node:util';
import WebSocket from 'ws';
import { soloistCommand } from './installer';
import type { Timers } from './timers';

/** Spotify Soloist exits with this code when its build has expired. */
export const EXIT_EXPIRED = 10;

export interface SoloistOptions {
    binary: string;
    /** Folder of the private glibc, null to start the binary directly */
    runtime: string | null;
    deviceName: string;
    apiKey: string;
    dataDir: string;
    cacheDir: string;
    wsPort: number;
    initialVolume: number;
    /** Soloist logs everything, for debug log level */
    verbose: boolean;
    /** Arguments for `env` that connect Soloist to the PulseAudio server of the adapter */
    envArgs: string[];
}

interface SoloistLog {
    info(msg: string): void;
    warn(msg: string): void;
    debug(msg: string): void;
    error(msg: string): void;
}

export interface SoloistEntity {
    uri?: string;
    entity_type?: string;
    decorations?: {
        identity?: { name?: string };
        visual_identity?: { cover?: { url: string; size: string }[] };
        parent?: { entity?: SoloistEntity };
        creators?: { entity?: SoloistEntity }[];
        playback?: { duration_ms?: number };
    };
}

/** The volume to start with: the saved one, so that a restart does not make the music louder. */
export function initialVolume(saved: unknown): number {
    return typeof saved === 'number' && saved >= 0 && saved <= 100 ? Math.round(saved) : 100;
}

/** Removes colors, time, level and source position from a line of the Soloist log. */
export function cleanLogLine(line: string): string {
    return stripVTControlCharacters(line)
        .replace(/^[\d-]+ [\d:.]+:\s*/, '')
        .replace(/^[\d:.]+ [A-Z] \[[^\]]*\]\s*/, '')
        .trim();
}

/**
 * True if a line of the Soloist log is a problem worth a warning. Soloist tries PipeWire before PulseAudio, so its
 * complaints about PipeWire are expected on every playback: the adapter offers PulseAudio only.
 */
export function isLogProblem(line: string): boolean {
    if (/^[\d:.]+ [DIV] \[/.test(stripVTControlCharacters(line))) {
        return false; // only informational, even if it contains "failed"
    }
    return /\b(error|failed)\b/i.test(line) && !/websocket|pipewire/i.test(line);
}

/**
 * Runs the Soloist daemon and talks to its local WebSocket API.
 *
 * Events: "message" (API event object), "exit" (code), "expires" (days), "api" (connected: boolean),
 * "ended" (the process is gone; unlike "exit" also after stop())
 */
export class Soloist extends EventEmitter {
    private proc?: ChildProcess;
    private ws?: WebSocket;
    private stopping = false;
    private wsTimer?: ioBroker.Timeout;

    public constructor(
        private readonly opts: SoloistOptions,
        private readonly log: SoloistLog,
        private readonly timers: Timers,
    ) {
        super();
    }

    public get running(): boolean {
        return !!this.proc && this.proc.exitCode === null;
    }

    public start(): void {
        this.stopping = false;
        const o = this.opts;
        const args = [
            '-n',
            o.deviceName,
            '-k',
            o.apiKey,
            '-D',
            o.dataDir,
            '-C',
            o.cacheDir,
            '-z',
            '200',
            '-i',
            String(o.initialVolume),
            '-w',
            `127.0.0.1:${o.wsPort}`,
        ];
        if (o.verbose) {
            args.push('--verbose');
        }
        this.log.info(`Starting Spotify Soloist as "${o.deviceName}"`);
        const c = soloistCommand(o.binary, o.runtime);
        // env execs Soloist, so the process is Soloist itself and gets the signals of stop()
        const p = spawn('env', [...o.envArgs, c.cmd, ...c.args, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
        this.proc = p;

        const onLine = (data: Buffer): void => {
            for (const line of data.toString().split('\n')) {
                const l = line.trim();
                if (!l) {
                    continue;
                }
                this.log.debug(`soloist: ${l}`);
                const exp = l.match(/expires in (\d+) days?/i);
                if (exp) {
                    this.emit('expires', parseInt(exp[1], 10));
                }
                if (isLogProblem(l)) {
                    this.log.warn(`soloist: ${cleanLogLine(l)}`);
                }
                // libpulse could not be loaded or connected: everything seems to work, but there is no sound
                if (/using dummy/i.test(l)) {
                    this.log.error(`Soloist has no audio output (${cleanLogLine(l)}). Is libpulse0 installed?`);
                }
                if (/websocket server listening/i.test(l)) {
                    this.connectApi();
                }
            }
        };
        p.stdout?.on('data', onLine);
        p.stderr?.on('data', onLine);
        p.on('exit', code => {
            this.proc = undefined;
            this.closeApi();
            this.emit('ended');
            if (!this.stopping) {
                this.emit('exit', code ?? -1);
            }
        });
    }

    public async stop(): Promise<void> {
        this.stopping = true;
        this.closeApi();
        const p = this.proc;
        if (!p) {
            return;
        }
        if (p.exitCode === null && p.signalCode === null) {
            const exited = once(p, 'exit', { signal: AbortSignal.timeout(3000) });
            p.kill('SIGTERM');
            await exited.catch(() => p.kill('SIGKILL'));
        }
        this.proc = undefined;
    }

    /** Sends a command to the WebSocket API, e.g. ("set_volume", { volume: 50 }). */
    public command(command: string, fields: Record<string, unknown> = {}): boolean {
        if (this.ws?.readyState !== WebSocket.OPEN) {
            return false;
        }
        this.ws.send(JSON.stringify({ type: 'command', command, ...fields }));
        return true;
    }

    private connectApi(): void {
        this.closeApi();
        if (this.stopping) {
            return;
        }
        const ws = new WebSocket(`ws://127.0.0.1:${this.opts.wsPort}`);
        this.ws = ws;
        ws.on('open', () => {
            this.emit('api', true);
            this.command('get_auth_state');
        });
        ws.on('message', (data: WebSocket.RawData) => {
            const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
            const text = buf.toString('utf8');
            try {
                this.emit('message', JSON.parse(text));
            } catch {
                this.log.debug(`Invalid API message: ${text}`);
            }
        });
        ws.on('error', err => this.log.debug(`API error: ${err.message}`));
        ws.on('close', () => {
            this.emit('api', false);
            if (this.ws === ws && !this.stopping && this.running) {
                this.wsTimer = this.timers.setTimeout(() => this.connectApi(), 2000);
            }
        });
    }

    private closeApi(): void {
        if (this.wsTimer) {
            this.timers.clearTimeout(this.wsTimer);
            this.wsTimer = undefined;
        }
        const ws = this.ws;
        this.ws = undefined;
        if (ws) {
            ws.removeAllListeners('close');
            ws.on('error', () => undefined);
            ws.close();
            this.emit('api', false);
        }
    }
}
