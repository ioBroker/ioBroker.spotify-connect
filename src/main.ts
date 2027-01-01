import * as utils from '@iobroker/adapter-core';
import { promises as fs } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import {
    aptInstall,
    checkSystem,
    downloadSoloist,
    ensureGlibcRuntime,
    ensureOsPackages,
    findFfmpeg,
    getRemoteInfo,
    getVersion,
    glibcVersion,
    MIN_GLIBC,
    needsGlibcRuntime,
    type SoloistVersion,
} from './lib/installer';
import { PlaybackClock } from './lib/playback-clock';
import { PulseServer, SINK_CHANNELS, SINK_RATE } from './lib/pulse-server';
import { EXIT_EXPIRED, initialVolume, Soloist, type SoloistEntity } from './lib/soloist';
import { CHANNELS, REPEAT_MODES, STATES } from './lib/states';
import { StreamServer } from './lib/stream-server';
import type { Timers } from './lib/timers';
import { UsedPorts } from './lib/used-resources';
import { playerState, stopDelayMs, toNumber } from './lib/values';

const DAY = 24 * 3600 * 1000;
/** Start updating this many days before the build expires. */
const UPDATE_FROM_DAYS = 30;
/** Restart for an update even during playback when the build expires within this many days. */
const FORCE_RESTART_DAYS = 3;
/** Delay before the adapter restarts after an audio failure, doubled with every failure in a row. */
const AUDIO_RETRY_MIN_MS = 30_000;
const AUDIO_RETRY_MAX_MS = 30 * 60_000;
/** Audio running this long counts as stable and resets the failure count. */
const AUDIO_STABLE_MS = 10 * 60_000;
/** Soloist reports playback this long without sending audio: its audio output does not work. */
const NO_AUDIO_WARNING_MS = 15_000;

class SpotifyConnect extends utils.Adapter {
    private pulse?: PulseServer;
    private soloist?: Soloist;
    private stream?: StreamServer;
    private binary = '';
    private soloistDir = '';
    /** Folder of the private glibc, null if the system glibc is new enough */
    private runtime: string | null = null;
    private soloistVer: SoloistVersion | null = null;
    private updateTimer?: ioBroker.Timeout;
    private restartTimer?: ioBroker.Timeout;
    private audioOkTimer?: ioBroker.Timeout;
    private audioRestartTimer?: ioBroker.Timeout;
    private stopTimer?: ioBroker.Timeout;
    private noAudioTimer?: ioBroker.Timeout;
    private elapsedTimer: ioBroker.Interval | undefined;
    private readonly clock = new PlaybackClock();
    private readonly usedPorts = new UsedPorts(this);
    private elapsed = -1;
    private trackUri = '';
    private restartDelay = 5000;
    private pendingRestart = false;
    private unloading = false;
    private streamUrl = '';
    /**
     * The timers of the adapter for Soloist, stream and PulseAudio server. While stopping, they start no new timers:
     * e.g. the players that disconnect after "stop" would start the idle timer of the stream.
     */
    private readonly timers: Timers = {
        setTimeout: (callback, ms) => (this.unloading ? undefined : this.setTimeout(callback, ms)),
        clearTimeout: timer => this.clearTimeout(timer),
        setInterval: (callback, ms) => (this.unloading ? undefined : this.setInterval(callback, ms)),
        clearInterval: timer => this.clearInterval(timer),
    };
    private status = 'idle';
    private active = false;
    private loggedIn = false;
    private loginReported = false;
    private targetsPlaying = false;

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'spotify-connect' });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    private async onReady(): Promise<void> {
        await this.setState('info.connection', false, true);
        await this.createStates();
        this.subscribeStates('control.*');

        const c = this.config;
        if (!c.apiKey || !c.apiKey.startsWith('spak_')) {
            this.log.error('No valid Soloist API key configured. See the instance settings for how to get one.');
            return;
        }

        const dataDir = utils.getAbsoluteInstanceDataDir(this);
        this.soloistDir = join(dataDir, 'soloist');
        this.binary = join(this.soloistDir, 'soloist');
        await fs.mkdir(join(dataDir, 'data'), { recursive: true });
        await fs.mkdir(join(dataDir, 'cache'), { recursive: true });

        // 0. Can Soloist run here at all? An unsupported OS cannot be fixed by retrying.
        const systemError = await checkSystem();
        if (systemError) {
            this.log.error(systemError);
            await this.setState('info.updateError', systemError, true);
            return;
        }

        // 1. libpulse for Soloist and ffmpeg for the stream
        try {
            const missing = await ensureOsPackages(this.log);
            if (missing.length) {
                this.log.error(
                    `Missing packages that could not be installed automatically: ${missing.join(', ')}. Please run: sudo apt-get install ${missing.join(' ')}`,
                );
                return;
            }
        } catch (e) {
            this.log.error((e as Error).message);
            return;
        }

        let ffmpeg = await findFfmpeg(this.log);
        if (!ffmpeg) {
            // npm leaves out ffmpeg-static if GitHub could not deliver its binary during the installation
            await aptInstall('ffmpeg', this.log).catch(e => this.log.warn((e as Error).message));
            ffmpeg = await findFfmpeg(this.log);
        }
        if (!ffmpeg) {
            this.log.error(
                'ffmpeg is not available: the download of ffmpeg-static failed and it could not be installed with apt-get. Please run: sudo apt-get install ffmpeg. Retrying in 1 hour.',
            );
            this.restartTimer = this.setTimeout(() => this.restartAdapter(), 3600_000);
            return;
        }
        this.log.debug(`Using ffmpeg: ${ffmpeg}`);

        // 2. Soloist binary (with a private glibc from Debian 13 if the system one is too old)
        try {
            if (needsGlibcRuntime()) {
                this.runtime = await ensureGlibcRuntime(this.soloistDir, this.log);
                this.log.info(
                    `System glibc ${glibcVersion()} is older than ${MIN_GLIBC}, Soloist uses ${this.runtime}`,
                );
            }
        } catch (e) {
            this.log.error(
                `Cannot install a newer glibc for Spotify Soloist: ${(e as Error).message}. Retrying in 1 hour.`,
            );
            await this.setState('info.updateError', (e as Error).message, true);
            this.restartTimer = this.setTimeout(() => this.restartAdapter(), 3600_000);
            return;
        }
        this.soloistVer = await getVersion(this.binary, this.runtime);
        if (!this.soloistVer || this.daysLeft() <= 0) {
            try {
                await this.install();
            } catch (e) {
                this.log.error(`Cannot install Spotify Soloist: ${(e as Error).message}. Retrying in 1 hour.`);
                await this.setState('info.updateError', (e as Error).message, true);
                this.restartTimer = this.setTimeout(() => this.restartAdapter(), 3600_000);
                return;
            }
        }
        await this.updateVersionStates();

        // 3. Audio, stream, Soloist
        try {
            // folder of the PipeWire configuration of older versions
            await fs.rm(join(dataDir, 'config'), { recursive: true, force: true });
            this.pulse = new PulseServer(
                join(dataDir, 'run'),
                this.log,
                reason => this.background(this.onAudioFailure(reason)),
                this.timers,
            );
            await this.pulse.start();

            this.stream = new StreamServer(
                {
                    port: this.streamPort,
                    format: c.format || 'mp3',
                    ffmpeg,
                    source: this.pulse,
                    sampleRate: SINK_RATE,
                    channels: SINK_CHANNELS,
                },
                this.log,
                n => this.background(this.setState('stream.clients', n, true)),
                this.timers,
            );
            await this.stream.start();
            this.usedPorts.opened(this.streamPort, '0.0.0.0');
        } catch (e) {
            await this.onAudioFailure(`Cannot start audio: ${(e as Error).message}`);
            return;
        }
        // audio runs stable for a while: the next failure starts again with the short delay
        this.audioOkTimer = this.setTimeout(
            () => void fs.rm(this.audioFailureFile(), { force: true }).catch(() => undefined),
            AUDIO_STABLE_MS,
        );
        this.streamUrl = `http://${c.streamHost || this.detectHost()}:${this.streamPort}${this.stream.path}`;
        await this.setState('stream.url', this.streamUrl, true);
        this.log.info(`Players will receive ${this.streamUrl}`);

        await this.startSoloist();

        // 4. Daily update check, first one shortly after start
        this.scheduleUpdateCheck(60_000);
    }

    private get streamPort(): number {
        return this.config.streamPort || 8097;
    }

    private get apiPort(): number {
        return this.config.apiPort || 9090;
    }

    private daysLeft(): number {
        return this.soloistVer ? Math.floor((this.soloistVer.expiresAt - Date.now()) / DAY) : 0;
    }

    private async install(): Promise<void> {
        const { version, remote } = await downloadSoloist(this.soloistDir, this.runtime, this.log);
        this.soloistVer = version;
        await fs.writeFile(join(this.soloistDir, 'remote.json'), JSON.stringify(remote));
        await this.setState('info.updateError', '', true);
    }

    private async updateVersionStates(): Promise<void> {
        if (!this.soloistVer) {
            return;
        }
        await this.setState('info.soloistVersion', this.soloistVer.version, true);
        await this.setState(
            'info.buildDate',
            new Date(this.soloistVer.buildTimestamp * 1000).toISOString().slice(0, 10),
            true,
        );
        await this.setState('info.expiresInDays', this.daysLeft(), true);
    }

    private scheduleUpdateCheck(delay: number): void {
        if (this.updateTimer) {
            this.clearTimeout(this.updateTimer);
        }
        this.updateTimer = this.setTimeout(() => {
            const check = this.checkUpdate(false).finally(() => {
                if (!this.unloading) {
                    // check more often when expiry is near, the boat may be offline for a while
                    this.scheduleUpdateCheck(this.daysLeft() <= UPDATE_FROM_DAYS ? 6 * 3600_000 : DAY);
                }
            });
            this.background(check);
        }, delay);
    }

    /** Downloads a newer Soloist build if Spotify offers one. Returns true if a new binary was installed. */
    private async checkUpdate(force: boolean): Promise<boolean> {
        await this.setState('info.lastUpdateCheck', Date.now(), true);
        await this.setState('info.expiresInDays', this.daysLeft(), true);
        try {
            const remote = await getRemoteInfo();
            let known: { lastModified?: string; etag?: string } = {};
            try {
                known = JSON.parse(await fs.readFile(join(this.soloistDir, 'remote.json'), 'utf8'));
            } catch {
                // first check after a manual installation
            }
            const changed =
                (remote.etag && remote.etag !== known.etag) ||
                (remote.lastModified && remote.lastModified !== known.lastModified);
            if (!changed && !force) {
                if (this.daysLeft() <= UPDATE_FROM_DAYS) {
                    this.log.info(`Soloist build expires in ${this.daysLeft()} days, no newer build available yet`);
                }
                return false;
            }
            const before = this.soloistVer?.buildTimestamp || 0;
            await this.install();
            await this.updateVersionStates();
            if ((this.soloistVer?.buildTimestamp || 0) <= before) {
                return false;
            }
            this.log.info('New Soloist build installed, restart scheduled');
            this.pendingRestart = true;
            this.restartSoloistIfIdle();
            return true;
        } catch (e) {
            const msg = (e as Error).message;
            await this.setState('info.updateError', msg, true);
            if (this.daysLeft() <= 14) {
                this.log.warn(`Soloist update failed (${msg}). The build expires in ${this.daysLeft()} days.`);
                await this.notify(
                    `Spotify Soloist could not be updated (${msg}). The current build expires in ${this.daysLeft()} days. Please check the internet connection.`,
                );
            } else {
                this.log.debug(`Update check failed: ${msg}`);
            }
            return false;
        }
    }

    private restartSoloistIfIdle(): void {
        if (!this.pendingRestart) {
            return;
        }
        const busy = this.active && (this.status === 'playing' || this.status === 'buffering');
        if (busy && this.daysLeft() > FORCE_RESTART_DAYS) {
            return; // retried on the next status change
        }
        this.pendingRestart = false;
        if (this.soloist) {
            this.background(this.soloist.stop().then(() => this.startSoloist()));
        }
    }

    private async startSoloist(): Promise<void> {
        const volume = await this.getStateAsync('control.volume').catch(() => null);
        if (this.unloading || !this.pulse) {
            return;
        }
        // After an expired build both the installation of the new one and the timer of the exit start Soloist
        if (this.soloist?.running) {
            this.log.debug('Soloist is already running');
            return;
        }
        const dataDir = utils.getAbsoluteInstanceDataDir(this);
        const s = new Soloist(
            {
                binary: this.binary,
                runtime: this.runtime,
                deviceName: this.config.deviceName || 'ioBroker',
                apiKey: this.config.apiKey,
                dataDir: join(dataDir, 'data'),
                cacheDir: join(dataDir, 'cache'),
                wsPort: this.apiPort,
                initialVolume: initialVolume(volume?.val),
                verbose: this.log.level === 'debug' || this.log.level === 'silly',
                envArgs: this.pulse.envArgs,
            },
            this.log,
            this.timers,
        );
        this.soloist = s;
        s.on('message', msg => this.background(this.onApiMessage(msg)));
        s.on('expires', days => this.background(this.setState('info.expiresInDays', days, true)));
        s.on('api', connected => {
            if (connected) {
                this.usedPorts.opened(this.apiPort, '127.0.0.1');
            } else {
                this.loginReported = false;
                this.background(this.setState('info.connection', false, true));
            }
        });
        s.on('ended', () => {
            if (!this.unloading) {
                this.usedPorts.closed(this.apiPort);
            }
        });
        s.on('exit', (code: number) => this.background(this.onSoloistExit(code)));
        try {
            s.start();
        } catch (e) {
            // most errors of spawn are events, but some are thrown, e.g. if there is not enough memory
            this.log.error(`Cannot start Soloist: ${(e as Error).message}. Retrying in ${this.restartDelay / 1000}s`);
            this.restartSoloistLater();
        }
    }

    private async onSoloistExit(code: number): Promise<void> {
        try {
            await this.setState('info.connection', false, true);
            await this.onPlayback('idle', false);
            if (this.unloading) {
                return;
            }
            if (code === EXIT_EXPIRED) {
                this.log.warn('Soloist build expired, downloading a new one');
                await this.checkUpdate(true);
                this.restartDelay = 5000;
            } else {
                this.log.warn(`Soloist exited with code ${code}, restarting in ${this.restartDelay / 1000}s`);
            }
        } finally {
            // also if a state could not be written
            if (!this.unloading) {
                this.restartSoloistLater();
            }
        }
    }

    /** Starts Soloist after a delay that grows until it is connected again */
    private restartSoloistLater(): void {
        if (this.restartTimer) {
            this.clearTimeout(this.restartTimer);
        }
        this.restartTimer = this.setTimeout(() => this.background(this.startSoloist()), this.restartDelay);
        this.restartDelay = Math.min(this.restartDelay * 2, 300_000);
    }

    private audioFailureFile(): string {
        return join(utils.getAbsoluteInstanceDataDir(this), 'audio-failures.json');
    }

    /**
     * The audio part did not start or failed, e.g. because the stream port is used by another program: restart the
     * adapter with a growing delay, so that this does not end up in a restart loop.
     * The failure count survives the adapter restart.
     */
    private async onAudioFailure(reason: string): Promise<void> {
        if (this.unloading || this.audioRestartTimer) {
            return;
        }
        this.audioRestartTimer = this.setTimeout(() => this.restartAdapter(), AUDIO_RETRY_MAX_MS);
        let count = 0;
        try {
            count = JSON.parse(await fs.readFile(this.audioFailureFile(), 'utf8')).count || 0;
        } catch {
            // first failure
        }
        count++;
        await fs.writeFile(this.audioFailureFile(), JSON.stringify({ count, ts: Date.now() })).catch(() => undefined);
        const delay = Math.min(AUDIO_RETRY_MIN_MS * 2 ** (count - 1), AUDIO_RETRY_MAX_MS);
        this.log.error(`${reason}. Restarting adapter in ${Math.round(delay / 1000)}s (failure ${count})`);
        await this.setState('info.updateError', reason, true);
        if (this.audioOkTimer) {
            this.clearTimeout(this.audioOkTimer);
            this.audioOkTimer = undefined;
        }
        const pulse = this.pulse;
        this.pulse = undefined; // startSoloist() does nothing without audio
        await this.soloist?.stop();
        await this.stream?.stop();
        this.usedPorts.closed(this.streamPort);
        await pulse?.stop();
        this.clearTimeout(this.audioRestartTimer);
        this.audioRestartTimer = this.setTimeout(() => this.restartAdapter(), delay);
    }

    private restartAdapter(): void {
        this.unloading = true;
        this.background(this.cleanup().finally(() => this.restart()));
    }

    /**
     * For calls nobody waits for. js-controller ends the instance if a rejection is not handled, and that is possible
     * nearly everywhere: setState rejects while the database is not connected.
     */
    private background(promise: Promise<unknown>): void {
        promise.catch(e => {
            // the database is closed while stopping, that is no problem
            this.log[this.unloading ? 'debug' : 'error'](`Unexpected error: ${(e as Error).message}`);
            this.log.debug(`${(e as Error).stack}`);
        });
    }

    // ---- WebSocket API events -------------------------------------------------------------

    private async onApiMessage(msg: any): Promise<void> {
        switch (msg.type) {
            case 'auth_state': {
                const loggedIn = !!msg.logged_in;
                this.restartDelay = 5000;
                if (loggedIn !== this.loggedIn || !this.loginReported) {
                    this.loginReported = true;
                    if (loggedIn) {
                        this.log.info(`Spotify Connect device "${msg.device_name}" is ready`);
                    } else {
                        this.log.info(
                            `Waiting for login: open the Spotify app and select "${msg.device_name}" as device`,
                        );
                    }
                }
                this.loggedIn = loggedIn;
                await this.setState('info.loggedIn', loggedIn, true);
                await this.setState('info.connection', loggedIn, true);
                await this.onPlayback(this.status, !!msg.is_active);
                break;
            }
            case 'playback_state':
                await this.setItem(msg.item);
                await this.setContext(msg.context);
                await this.setPosition(msg.position);
                await this.setOptions(msg.options);
                if (typeof msg.volume === 'number') {
                    await this.setState('control.volume', msg.volume, true);
                }
                await this.onPlayback(msg.status, !!msg.is_active);
                break;
            case 'track_changed':
                await this.setItem(msg.item);
                break;
            case 'context_changed':
                await this.setContext(msg.context);
                break;
            case 'playback_changed':
                await this.onPlayback(msg.status, this.active);
                break;
            case 'device_changed':
                await this.onPlayback(this.status, !!msg.is_active);
                break;
            case 'volume_changed':
                await this.setState('control.volume', msg.volume, true);
                break;
            case 'options_changed':
                await this.setOptions(msg.options);
                break;
            case 'position_sync':
                await this.setPosition(msg.position);
                break;
            case 'error':
                this.log.warn(`Soloist: ${msg.message}`);
                break;
            default:
                break;
        }
    }

    private async setItem(item?: SoloistEntity): Promise<void> {
        const d = item?.decorations;
        const covers = d?.visual_identity?.cover || [];
        const cover =
            (covers.find(c => c.size === 'large') || covers.find(c => c.size === 'xlarge') || covers[0])?.url || '';
        await this.setState('player.title', d?.identity?.name || '', true);
        await this.setState(
            'player.artist',
            (d?.creators || [])
                .map(c => c.entity?.decorations?.identity?.name)
                .filter(Boolean)
                .join(', '),
            true,
        );
        await this.setState('player.album', d?.parent?.entity?.decorations?.identity?.name || '', true);
        await this.setState('player.cover', cover, true);
        await this.setState('player.uri', item?.uri || '', true);
        await this.setState('player.duration', Math.round((d?.playback?.duration_ms || 0) / 1000), true);

        this.clock.setDuration(d?.playback?.duration_ms || 0);
        if ((item?.uri || '') !== this.trackUri) {
            this.trackUri = item?.uri || '';
            this.clock.setPosition(0);
        }
        await this.writeElapsed();
    }

    private async setContext(ctx?: SoloistEntity): Promise<void> {
        await this.setState('player.context', ctx?.decorations?.identity?.name || ctx?.uri || '', true);
    }

    private async setPosition(pos?: { position_ms: number }): Promise<void> {
        if (pos) {
            this.clock.setPosition(pos.position_ms);
            await this.writeElapsed();
        }
    }

    private async writeElapsed(): Promise<void> {
        const seconds = this.clock.seconds;
        if (seconds !== this.elapsed) {
            this.elapsed = seconds;
            await this.setState('player.elapsed', seconds, true);
        }
    }

    private updateClock(): void {
        const running = this.active && this.status === 'playing';
        this.clock.setRunning(running);
        if (running && !this.elapsedTimer) {
            this.elapsedTimer = this.setInterval(() => this.background(this.writeElapsed()), 1000);
        } else if (!running && this.elapsedTimer) {
            this.clearInterval(this.elapsedTimer);
            this.elapsedTimer = undefined;
        }
    }

    private async setOptions(opt?: { shuffle?: boolean; repeat?: string }): Promise<void> {
        if (!opt) {
            return;
        }
        if (typeof opt.shuffle === 'boolean') {
            await this.setState('player.shuffle', opt.shuffle, true);
            await this.setState('control.shuffle', opt.shuffle, true);
        }
        const repeat = opt.repeat ? REPEAT_MODES.indexOf(opt.repeat) : -1;
        if (repeat !== -1) {
            await this.setState('player.repeat', repeat, true);
            await this.setState('control.repeat', repeat, true);
        }
    }

    /** Central place that decides whether the target players should play our stream. */
    private async onPlayback(status: string, active: boolean): Promise<void> {
        this.status = status || 'idle';
        this.active = active;
        this.updateClock();
        await this.setState('player.status', this.status, true);
        await this.setState('player.state', playerState(this.status), true);
        await this.setState('info.active', active, true);

        const shouldPlay = active && (this.status === 'playing' || this.status === 'buffering');
        if (shouldPlay) {
            if (this.stopTimer) {
                this.clearTimeout(this.stopTimer);
                this.stopTimer = undefined;
            }
            if (!this.targetsPlaying) {
                this.targetsPlaying = true;
                await this.sendToTargets(this.streamUrl);
            }
            this.watchForAudio();
        } else if (this.targetsPlaying && !this.stopTimer) {
            this.stopTimer = this.setTimeout(async () => {
                this.stopTimer = undefined;
                this.targetsPlaying = false;
                await this.sendToTargets('stop');
            }, stopDelayMs(this.config.stopAfterSec));
        }
        this.restartSoloistIfIdle();
    }

    /** Without this, a Soloist without audio output looks as if everything worked and only the players stay silent. */
    private watchForAudio(): void {
        if (this.noAudioTimer) {
            return;
        }
        const before = this.pulse?.bytesReceived ?? 0;
        this.noAudioTimer = this.setTimeout(() => {
            this.noAudioTimer = undefined;
            const playing = this.active && this.status === 'playing';
            if (playing && this.pulse?.bytesReceived === before) {
                this.log.warn(
                    'Soloist reports playback but sends no audio. Please set the log level to debug and check its output.',
                );
            }
        }, NO_AUDIO_WARNING_MS);
    }

    private async sendToTargets(value: string): Promise<void> {
        for (const t of this.config.targets || []) {
            if (!t?.id || t.enabled === false) {
                continue;
            }
            try {
                if (value === 'stop') {
                    // only stop players that still play our stream
                    const cur = await this.getForeignStateAsync(t.id);
                    if (cur && cur.val && cur.val !== this.streamUrl) {
                        continue;
                    }
                }
                this.log.debug(`${value === 'stop' ? 'Stopping' : 'Starting'} ${t.id}`);
                await this.setForeignStateAsync(t.id, value, false);
            } catch (e) {
                this.log.warn(`Cannot control ${t.id}: ${(e as Error).message}`);
            }
        }
    }

    // ---- Commands ----------------------------------------------------------------------------

    private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
        if (!state || state.ack || !this.soloist) {
            return;
        }
        const key = id.substring(this.namespace.length + 1);
        const s = this.soloist;
        let ok = true;
        switch (key) {
            case 'control.play':
                ok = s.command('play');
                break;
            case 'control.pause':
                ok = s.command('pause');
                break;
            case 'control.next':
                ok = s.command('skip_next');
                break;
            case 'control.previous':
                ok = s.command('skip_prev');
                break;
            case 'control.activate':
                ok = s.command('activate');
                break;
            case 'control.volume': {
                const volume = toNumber(state.val);
                if (volume === null) {
                    this.log.warn(`Invalid volume ${JSON.stringify(state.val)}: a number from 0 to 100 is expected`);
                    return;
                }
                ok = s.command('set_volume', { volume: Math.max(0, Math.min(100, Math.round(volume))) });
                break;
            }
            case 'control.seek': {
                const seconds = toNumber(state.val);
                if (seconds === null) {
                    this.log.warn(`Invalid position ${JSON.stringify(state.val)}: a number of seconds is expected`);
                    return;
                }
                ok = s.command('seek', { position_ms: Math.round(seconds * 1000) });
                break;
            }
            case 'control.shuffle':
                ok = s.command('set_shuffle', { enabled: !!state.val });
                break;
            case 'control.repeat': {
                // 0 off, 1 playlist or album, 2 track; the names of Spotify work too (scripts of older versions)
                const mode = REPEAT_MODES.includes(String(state.val))
                    ? String(state.val)
                    : REPEAT_MODES[Number(state.val)];
                if (!mode) {
                    this.log.warn(`Invalid repeat mode ${JSON.stringify(state.val)}: 0 (off), 1 (all) or 2 (one)`);
                    return;
                }
                if (mode === 'track') {
                    s.command('set_repeat_context', { enabled: false });
                    ok = s.command('set_repeat_track', { enabled: true });
                } else {
                    s.command('set_repeat_track', { enabled: false });
                    ok = s.command('set_repeat_context', { enabled: mode === 'context' });
                }
                break;
            }
            case 'control.playUri':
                if (state.val) {
                    ok = s.command('play', { uri: String(state.val) });
                }
                break;
            default:
                return;
        }
        if (!ok) {
            this.log.warn(`Command ${key} not sent: Soloist is not ready`);
        } else if (key.startsWith('control.') && STATES[key]?.role.startsWith('button')) {
            this.background(this.setState(key, false, true));
        } else if (key === 'control.seek' || key === 'control.playUri') {
            // Soloist reports no result for these, the other values are confirmed by its events
            this.background(this.setState(key, state.val, true));
        }
    }

    // ---- Helpers -----------------------------------------------------------------------------

    private async createStates(): Promise<void> {
        for (const [ch, name] of Object.entries(CHANNELS)) {
            await this.extendObjectAsync(ch, { type: 'channel', common: { name }, native: {} });
        }
        for (const [id, d] of Object.entries(STATES)) {
            const common: ioBroker.StateCommon = {
                name: d.name,
                type: d.type,
                role: d.role,
                read: d.read !== false,
                write: !!d.write,
            };
            if (d.unit) {
                common.unit = d.unit;
            }
            if (d.states) {
                common.states = d.states;
            }
            if (d.min !== undefined) {
                common.min = d.min;
            }
            if (d.max !== undefined) {
                common.max = d.max;
            }
            if (d.def !== undefined) {
                common.def = d.def;
            }
            const existing = await this.getObjectAsync(id);
            if (existing?.type === 'state' && existing.common.type !== common.type) {
                // The type changed (the repeat states were strings up to 0.1.6): extendObject would merge the old
                // common.states into the new ones. Replace them and the value; the rest (e.g. common.custom) stays.
                existing.common = { ...existing.common, ...common };
                if (!d.states) {
                    delete existing.common.states;
                }
                await this.setObjectAsync(id, existing);
                await this.setStateAsync(id, common.def ?? null, true);
                continue;
            }
            await this.extendObjectAsync(id, { type: 'state', common, native: {} });
        }
    }

    /** First IPv4 address of a real network interface (skips docker, bridges, VPN). */
    private detectHost(): string {
        const skip = /^(lo|docker|br-|veth|virbr|tailscale|zt|wg|tun|tap)/;
        const ifs = networkInterfaces();
        for (const [name, addrs] of Object.entries(ifs)) {
            if (skip.test(name)) {
                continue;
            }
            const a = addrs?.find(x => x.family === 'IPv4' && !x.internal);
            if (a) {
                return a.address;
            }
        }
        return '127.0.0.1';
    }

    private async notify(message: string): Promise<void> {
        try {
            await (this as any).registerNotification('spotify-connect', 'soloistUpdate', message);
        } catch {
            this.log.warn(message);
        }
    }

    private async cleanup(): Promise<void> {
        this.clearInterval(this.elapsedTimer);
        this.elapsedTimer = undefined;
        for (const t of [
            this.updateTimer,
            this.restartTimer,
            this.stopTimer,
            this.noAudioTimer,
            this.audioOkTimer,
            this.audioRestartTimer,
        ]) {
            if (t) {
                this.clearTimeout(t);
            }
        }
        if (this.targetsPlaying) {
            this.targetsPlaying = false;
            await this.sendToTargets('stop');
        }
        await this.soloist?.stop();
        await this.stream?.stop();
        await this.pulse?.stop();
    }

    /** js-controller ends the instance after common.stopTimeout, also if the cleanup hangs */
    private onUnload(callback: () => void): void {
        this.unloading = true;
        void this.cleanup()
            .catch(() => undefined)
            .finally(callback);
    }
}

if (require.main !== module) {
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new SpotifyConnect(options);
} else {
    (() => new SpotifyConnect())();
}
