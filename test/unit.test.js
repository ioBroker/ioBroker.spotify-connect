const assert = require('node:assert/strict');
const { promises: fs } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
    parseVersion,
    soloistArch,
    soloistUrl,
    compareVersions,
    soloistCommand,
    debianPoolPath,
    runtimeArch,
    BUILD_LIFETIME_DAYS,
} = require('../build/lib/installer');
const { PlaybackClock } = require('../build/lib/playback-clock');
const { STATES } = require('../build/lib/states');

describe('initial volume', () => {
    const { initialVolume } = require('../build/lib/soloist');

    it('keeps the saved volume, also a muted one', () => {
        assert.equal(initialVolume(75), 75);
        assert.equal(initialVolume(0), 0);
        assert.equal(initialVolume(100), 100);
    });

    it('starts with full volume if there is no valid saved one', () => {
        for (const value of [null, undefined, '75', -1, 101, NaN]) {
            assert.equal(initialVolume(value), 100);
        }
    });

    it('does not start muted on a new installation', () => {
        assert.equal(STATES['control.volume'].def, 100);
    });
});

describe('PlaybackClock', () => {
    let time;
    let clock;

    beforeEach(() => {
        time = 1000;
        clock = new PlaybackClock(() => time);
    });

    it('runs only while the playback is running', () => {
        clock.setPosition(10_000);
        time += 5000;
        assert.equal(clock.seconds, 10);

        clock.setRunning(true);
        time += 5000;
        assert.equal(clock.seconds, 15);

        clock.setRunning(false);
        time += 5000;
        assert.equal(clock.seconds, 15);

        clock.setRunning(true);
        time += 1000;
        assert.equal(clock.seconds, 16);
    });

    it('does not lose time if "running" is reported twice', () => {
        clock.setRunning(true);
        time += 3000;
        clock.setRunning(true);
        time += 3000;
        assert.equal(clock.seconds, 6);
    });

    it('takes over a reported position during the playback', () => {
        clock.setRunning(true);
        time += 50_000;
        clock.setPosition(120_000);
        assert.equal(clock.seconds, 120);
        time += 2000;
        assert.equal(clock.seconds, 122);
    });

    it('does not run past the end of the track', () => {
        clock.setDuration(10_000);
        clock.setPosition(9000);
        clock.setRunning(true);
        time += 60_000;
        assert.equal(clock.seconds, 10);
    });
});

describe('installer', () => {
    it('parses the Soloist version line', () => {
        const v = parseVersion('soloist 1.3.10.51 build 1793988108 (20261106) (g19412df6ea) (linux/aarch64)');
        assert.ok(v);
        assert.equal(v.version, '1.3.10.51');
        assert.equal(v.buildTimestamp, 1793988108);
        assert.equal(v.expiresAt, 1793988108 * 1000 + BUILD_LIFETIME_DAYS * 86400 * 1000);
    });

    it('returns null for unknown output', () => {
        assert.equal(parseVersion('command not found'), null);
    });

    it('compares glibc versions', () => {
        assert.ok(compareVersions('2.36', '2.38') < 0);
        assert.equal(compareVersions('2.38', '2.38'), 0);
        assert.ok(compareVersions('2.41', '2.38') > 0);
        assert.ok(compareVersions('3.0', '2.38') > 0);
        assert.ok(compareVersions('2.38.1', '2.38') > 0);
    });

    it('builds the official download URL for this architecture', () => {
        const arch = soloistArch();
        assert.ok(['arm64', 'arm32', 'x86_64'].includes(arch));
        assert.equal(soloistUrl(), `https://soloist-builds.spotifycdn.com/soloist_release_${arch}.tar.gz`);
    });

    it('starts the binary directly without private glibc', () => {
        assert.deepEqual(soloistCommand('/data/soloist', null), { cmd: '/data/soloist', args: [] });
    });

    it('starts the binary with the loader of the private glibc', () => {
        const c = soloistCommand('/data/soloist', '/data/glibc');
        assert.equal(c.cmd, require('node:path').join('/data/glibc', runtimeArch().loader));
        assert.deepEqual(c.args, ['--library-path', '/data/glibc', '--argv0', '/data/soloist', '/data/soloist']);
    });

    it('builds Debian pool paths', () => {
        assert.equal(
            debianPoolPath('libc6', 'glibc', '2.41-12+deb13u4', 'amd64'),
            'pool/main/g/glibc/libc6_2.41-12%2Bdeb13u4_amd64.deb',
        );
        assert.equal(
            debianPoolPath('libatomic1', 'gcc-14', '14.2.0-19', 'arm64'),
            'pool/main/g/gcc-14/libatomic1_14.2.0-19_arm64.deb',
        );
        assert.equal(
            debianPoolPath('libfoo1', 'libfoo', '1:2.0-1', 'armhf'),
            'pool/main/libf/libfoo/libfoo1_2.0-1_armhf.deb',
        );
    });
});

describe('soloist log', () => {
    const { cleanLogLine, isLogProblem } = require('../build/lib/soloist');
    const color = '\u001b[1;31m';

    it('does not warn about PipeWire, Soloist always tries it first', () => {
        assert.equal(isLogProblem(`08:44:25.774 E [f:74   ] ${color}Pipewire initialization failed!!`), false);
        assert.equal(
            isLogProblem(`08:44:25.774 E [f:52   ] ${color}PipewireRenderer error isPipeWireDaemonReachable => 0`),
            false,
        );
    });

    it('does not warn about informational lines', () => {
        assert.equal(
            isLogProblem(
                '08:44:26.327 I [f:712  ] tryStartPlayback failed, not final + not enough buffered (10 tries)',
            ),
            false,
        );
    });

    it('warns about real errors in both log formats', () => {
        assert.equal(isLogProblem(`08:44:26.327 E [f:712  ] ${color}PulseAudio stream error`), true);
        assert.equal(isLogProblem('2026-11-08 08:44:26.327: Login failed'), true);
    });

    it('removes colors, time, level and position', () => {
        assert.equal(cleanLogLine(`08:44:26.327 E [f:712  ] ${color}Something failed`), 'Something failed');
        assert.equal(cleanLogLine('2026-11-08 08:44:26.327: Login failed'), 'Login failed');
    });
});

describe('states', () => {
    it('has no own state with role media.url (would be offered as target player)', () => {
        for (const [id, def] of Object.entries(STATES)) {
            assert.notEqual(def.role, 'media.url', id);
        }
    });

    it('has names in all languages for every channel and state', () => {
        const { CHANNELS } = require('../build/lib/states');
        const langs = ['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn'];
        const names = [...Object.entries(CHANNELS), ...Object.entries(STATES).map(([id, def]) => [id, def.name])];
        for (const [id, name] of names) {
            for (const lang of langs) {
                assert.ok(name[lang], `${id}: ${lang}`);
            }
        }
    });

    it('has the repeat states as numbers (role media.mode.repeat: 0 none, 1 all, 2 one)', () => {
        const { REPEAT_MODES } = require('../build/lib/states');
        assert.deepEqual(REPEAT_MODES, ['off', 'context', 'track']);
        for (const id of ['player.repeat', 'control.repeat']) {
            assert.equal(STATES[id].role, 'media.mode.repeat', id);
            assert.equal(STATES[id].type, 'number', id);
            assert.deepEqual(Object.keys(STATES[id].states), ['0', '1', '2'], id);
        }
    });

    it('has write-only buttons without the role "button.press" (that one is for buttons that report a press)', () => {
        assert.equal(STATES['control.activate'].role, 'button');
        for (const [id, def] of Object.entries(STATES)) {
            assert.notEqual(def.role, 'button.press', id);
            if (def.role.startsWith('button')) {
                assert.equal(def.write, true, id);
                assert.equal(def.read, false, id);
            }
        }
    });
});

describe('values', () => {
    const { MAX_STOP_AFTER_SEC, stopDelayMs, toNumber } = require('../build/lib/values');

    it('reads numbers, also as text', () => {
        assert.equal(toNumber(50), 50);
        assert.equal(toNumber(0), 0);
        assert.equal(toNumber(-1.5), -1.5);
        assert.equal(toNumber(' 50 '), 50);
    });

    it('refuses everything else instead of taking it as 0 or sending NaN', () => {
        for (const value of [NaN, Infinity, 'loud', '1:30', '', ' ', null, undefined, true, false, {}, []]) {
            assert.equal(toNumber(value), null, JSON.stringify(value));
        }
    });

    it('limits the delay after a pause to what a timer can do', () => {
        assert.equal(stopDelayMs(30), 30_000);
        assert.equal(stopDelayMs('30'), 30_000);
        assert.equal(stopDelayMs(0), 0);
        for (const value of [-5, NaN, null, undefined, 'x']) {
            assert.equal(stopDelayMs(value), 0, String(value));
        }
        for (const value of [MAX_STOP_AFTER_SEC, MAX_STOP_AFTER_SEC + 1, 2_147_484, 1e300, Infinity]) {
            assert.equal(stopDelayMs(value), MAX_STOP_AFTER_SEC * 1000, String(value));
        }
        assert.ok(MAX_STOP_AFTER_SEC * 1000 <= 2 ** 31 - 1);
    });

    it('has the same maximum in the settings', () => {
        const { items } = require('../admin/jsonConfig.json').items._players;
        assert.equal(items.stopAfterSec.max, MAX_STOP_AFTER_SEC);
    });
});

describe('downloads', () => {
    const { downloadSoloist, getRemoteInfo } = require('../build/lib/installer');
    const { fetch } = globalThis;
    const log = { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} };
    let requests;

    beforeEach(() => {
        requests = [];
        globalThis.fetch = (url, init) => {
            requests.push(init);
            return Promise.resolve(new Response(null, { status: 503 }));
        };
    });

    afterEach(() => {
        globalThis.fetch = fetch;
    });

    it('have a time limit', async () => {
        const dir = await fs.mkdtemp(join(tmpdir(), 'spotify-connect-'));
        try {
            await assert.rejects(getRemoteInfo(), /HTTP 503/);
            await assert.rejects(downloadSoloist(dir, null, log), /HTTP 503/);
        } finally {
            await fs.rm(dir, { recursive: true, force: true });
        }
        assert.equal(requests.length, 2);
        for (const init of requests) {
            assert.ok(init?.signal instanceof AbortSignal);
        }
    });
});

describe('used ports', () => {
    const { UsedPorts } = require('../build/lib/used-resources');

    /** @param {object} overrides functions that behave differently from js-controller 8 */
    function setup(overrides = {}) {
        const calls = [];
        const debug = [];
        const ports = new UsedPorts({
            log: { debug: msg => debug.push(msg) },
            supportsFeature: feature => feature === 'CONTROLLER_USED_RESOURCES',
            registerUsedResource: async (type, data) => void calls.push(['register', type, data]),
            freeUsedResource: async (type, data) => void calls.push(['free', type, data]),
            ...overrides,
        });
        return { ports, calls, debug };
    }

    it('registers a port once and frees it with the same data', async () => {
        const { ports, calls } = setup();
        ports.opened(9090, '127.0.0.1');
        ports.opened(9090, '127.0.0.1');
        ports.closed(9090);
        ports.closed(9090);
        await ports.settled;
        assert.deepEqual(calls, [
            ['register', 'tcpPort', { port: 9090, bind: '127.0.0.1' }],
            ['free', 'tcpPort', { port: 9090, bind: '127.0.0.1' }],
        ]);
    });

    it('frees a port that is closed while its registration is still running', async () => {
        const calls = [];
        const { ports } = setup({
            registerUsedResource: async () => {
                await new Promise(resolve => setTimeout(resolve, 20));
                calls.push('registered');
            },
            freeUsedResource: async () => void calls.push('freed'),
        });
        ports.opened(8097, '0.0.0.0');
        ports.closed(8097);
        await ports.settled;
        assert.deepEqual(calls, ['registered', 'freed']);
    });

    it('does nothing without js-controller 8', async () => {
        for (const overrides of [
            { registerUsedResource: undefined, freeUsedResource: undefined },
            { supportsFeature: undefined },
            { supportsFeature: () => false },
        ]) {
            const { ports, calls } = setup(overrides);
            ports.opened(8097, '0.0.0.0');
            ports.closed(8097);
            await ports.settled;
            assert.deepEqual(calls, []);
        }
    });

    it('only logs errors of the host and goes on', async () => {
        let refuse = true;
        const { ports, calls, debug } = setup({
            registerUsedResource: (type, data) => {
                if (refuse) {
                    return Promise.reject(new Error('refused'));
                }
                calls.push(data.port);
                return Promise.resolve();
            },
        });
        ports.opened(8097, '0.0.0.0');
        await ports.settled;
        assert.match(debug[0], /8097.*refused/);
        refuse = false;
        ports.opened(8097, '0.0.0.0');
        await ports.settled;
        assert.deepEqual(calls, [8097]);
    });

    it('is allowed to register: js-controller refuses it without the flag', () => {
        assert.equal(require('../io-package.json').common.declareUsedResources, true);
    });
});
