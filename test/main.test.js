const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { join } = require('node:path');

const MAX_TIMER_MS = 2 ** 31 - 1;

/** As much of the adapter class of js-controller as main.ts needs without onReady() */
class FakeAdapter extends EventEmitter {
    namespace = 'spotify-connect.0';
    config = { targets: [] };
    messages = [];
    written = [];
    timeouts = [];
    databaseClosed = false;
    log = Object.fromEntries(
        ['debug', 'info', 'warn', 'error'].map(level => [level, text => this.messages.push({ level, text })]),
    );

    async setState(id, val, ack) {
        if (this.databaseClosed) {
            throw new Error('DB closed');
        }
        this.written.push({ id, val, ack });
    }

    async getStateAsync() {
        return null;
    }

    /** js-controller throws too if the delay is too long for a timer */
    setTimeout(callback, ms) {
        if (!(ms >= 0 && ms <= MAX_TIMER_MS)) {
            throw new Error(`Timeout (${ms}) is larger than a 32-bit signed integer`);
        }
        const timer = { callback, ms };
        this.timeouts.push(timer);
        return timer;
    }

    clearTimeout(timer) {
        this.timeouts = this.timeouts.filter(t => t !== timer);
    }

    setInterval() {
        return {};
    }

    clearInterval() {}
}

describe('adapter', () => {
    let adapter;
    let commands;
    let unhandled;
    const onUnhandled = e => unhandled.push(e);
    const errors = level => adapter.messages.filter(m => m.level === level).map(m => m.text);
    const settle = () => new Promise(resolve => setImmediate(() => setImmediate(resolve)));
    const write = (id, val) => adapter.emit('stateChange', `spotify-connect.0.${id}`, { val, ack: false });

    before(() => {
        // adapter-core cannot be loaded without an installed js-controller
        const load = Module._load;
        Module._load = function (request, ...rest) {
            return request === '@iobroker/adapter-core'
                ? { Adapter: FakeAdapter, getAbsoluteInstanceDataDir: () => join(__dirname, 'no-such-folder') }
                : load.call(this, request, ...rest);
        };
        try {
            adapter = require('../build/main')({});
        } finally {
            Module._load = load;
        }
    });

    beforeEach(() => {
        // mocha reports them too, but not always in the test that caused them
        unhandled = [];
        process.on('unhandledRejection', onUnhandled);
        commands = [];
        adapter.messages = [];
        adapter.written = [];
        adapter.timeouts = [];
        adapter.databaseClosed = false;
        adapter.soloist = {
            command: (name, fields) => {
                commands.push([name, fields]);
                return true;
            },
        };
    });

    afterEach(() => {
        process.off('unhandledRejection', onUnhandled);
    });

    it('sends volume and position', () => {
        write('control.volume', 42.4);
        write('control.volume', '130');
        write('control.seek', 90.5);
        assert.deepEqual(commands, [
            ['set_volume', { volume: 42 }],
            ['set_volume', { volume: 100 }],
            ['seek', { position_ms: 90_500 }],
        ]);
    });

    it('does not send a volume or position that is not a number', async () => {
        for (const id of ['control.volume', 'control.seek']) {
            for (const value of ['loud', '', null, NaN]) {
                write(id, value);
            }
        }
        await settle();
        assert.deepEqual(commands, []);
        assert.deepEqual(adapter.written, [], 'and does not confirm it');
        assert.equal(errors('warn').length, 8);
    });

    it('confirms the button with the role "button"', async () => {
        write('control.activate', true);
        await settle();
        assert.deepEqual(commands, [['activate', undefined]]);
        assert.deepEqual(adapter.written, [{ id: 'control.activate', val: false, ack: true }]);
    });

    it('writes the status as text and as value of the role media.state', async () => {
        for (const [status, state] of [
            ['playing', 1],
            ['buffering', 1],
            ['paused', 0],
            ['idle', 2],
            ['', 2],
        ]) {
            adapter.written = [];
            await adapter.onPlayback(status, false);
            const value = id => adapter.written.find(w => w.id === id)?.val;
            assert.equal(value('player.status'), status || 'idle');
            assert.equal(value('player.state'), state, `state of "${status}"`);
        }
    });

    it('survives a delay after the pause that is too long for a timer', async () => {
        adapter.config.stopAfterSec = 3_000_000;
        adapter.targetsPlaying = true;
        await adapter.onPlayback('paused', true);
        assert.deepEqual(
            adapter.timeouts.map(t => t.ms),
            [24 * 3600 * 1000],
        );
        adapter.targetsPlaying = false;
        adapter.stopTimer = undefined;
    });

    it('logs an error of a call nobody waits for, js-controller would end the instance', async () => {
        adapter.databaseClosed = true;
        write('control.next', true);
        await settle();
        assert.deepEqual(errors('error'), ['Unexpected error: DB closed']);
        assert.deepEqual(unhandled, []);
    });

    it('starts Soloist again also if the states cannot be written', async () => {
        adapter.databaseClosed = true;
        adapter.background(adapter.onSoloistExit(1));
        await settle();
        assert.equal(adapter.timeouts.length, 1);
        assert.deepEqual(errors('error'), ['Unexpected error: DB closed']);
        assert.deepEqual(unhandled, []);
    });

    describe('with a Soloist process', () => {
        const { Soloist } = require('../build/lib/soloist');
        const { start } = Soloist.prototype;
        let ports;

        beforeEach(() => {
            Soloist.prototype.start = () => undefined;
            ports = [];
            adapter.pulse = { envArgs: [] };
            adapter.supportsFeature = () => true;
            adapter.registerUsedResource = async (_type, data) => void ports.push(['used', data]);
            adapter.freeUsedResource = async (_type, data) => void ports.push(['free', data]);
        });

        afterEach(() => {
            Soloist.prototype.start = start;
            adapter.unloading = false;
        });

        it('registers the API port as soon as the API answers and frees it when the process ends', async () => {
            await adapter.startSoloist();
            await adapter.usedPorts.settled;
            assert.deepEqual(ports, [], 'not before the port is open');
            adapter.soloist.emit('api', true);
            adapter.soloist.emit('api', false);
            adapter.soloist.emit('api', true);
            await adapter.usedPorts.settled;
            assert.deepEqual(ports, [['used', { port: 9090, bind: '127.0.0.1' }]]);
            adapter.soloist.emit('ended');
            await adapter.usedPorts.settled;
            assert.deepEqual(ports[1], ['free', { port: 9090, bind: '127.0.0.1' }]);
        });

        it('keeps the port reserved when the instance stops', async () => {
            await adapter.startSoloist();
            adapter.soloist.emit('api', true);
            adapter.unloading = true;
            adapter.soloist.emit('ended');
            await adapter.usedPorts.settled;
            assert.equal(ports.length, 1);
        });

        describe('that has expired', () => {
            const { fetch } = globalThis;
            let started;

            beforeEach(() => {
                started = 0;
                Soloist.prototype.start = function () {
                    started++;
                    this.proc = { exitCode: null };
                };
                globalThis.fetch = async () => new Response(null, { headers: { etag: 'new' } });
                adapter.soloistVer = { buildTimestamp: 1 };
                adapter.install = async () => void (adapter.soloistVer = { buildTimestamp: 2 });
                adapter.updateVersionStates = async () => undefined;
                adapter.soloistDir = join(__dirname, 'no-such-folder');
                adapter.restartTimer = undefined;
            });

            afterEach(() => {
                globalThis.fetch = fetch;
                delete adapter.install;
                delete adapter.updateVersionStates;
                adapter.soloistVer = undefined;
            });

            const expire = async () => {
                await adapter.startSoloist();
                assert.equal(started, 1);
                adapter.soloist.proc = undefined;
                await adapter.onSoloistExit(10);
                await settle();
            };

            it('is started once with the new build', async () => {
                await expire();
                for (const timer of adapter.timeouts) {
                    timer.callback();
                }
                await settle();
                assert.equal(started, 2, 'the expired one and the new one');
                assert.ok(adapter.soloist.running);
            });

            it('is started again later if there is no new build', async () => {
                adapter.install = async () => {
                    throw new Error('offline');
                };
                await expire();
                assert.equal(started, 1);
                assert.equal(adapter.timeouts.length, 1);
                adapter.timeouts[0].callback();
                await settle();
                assert.equal(started, 2);
            });
        });

        it('tries again if the process cannot be started', async () => {
            Soloist.prototype.start = () => {
                throw new Error('spawn ENOMEM');
            };
            await adapter.startSoloist();
            assert.equal(adapter.timeouts.length, 1);
            assert.match(errors('error')[0], /Cannot start Soloist: spawn ENOMEM/);
        });
    });

    it('checks for updates again also if a check failed', async () => {
        adapter.databaseClosed = true;
        adapter.scheduleUpdateCheck(60_000);
        const [check] = adapter.timeouts;
        adapter.timeouts = [];
        check.callback();
        await settle();
        assert.equal(adapter.timeouts.length, 1);
        assert.deepEqual(unhandled, []);
    });
});
