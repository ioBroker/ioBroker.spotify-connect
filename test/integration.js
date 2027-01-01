const assert = require('node:assert/strict');
const path = require('node:path');
const { tests } = require('@iobroker/testing');

// Starts the adapter in a temporary js-controller and checks that it runs. Without an API key it only logs that the
// key is missing.
//
// io-package.json allows only Linux: js-controller adds no instance on Windows and macOS ("Adapter does not support
// current os"), so the integration test runs on Linux only.
if (process.platform === 'linux') {
    tests.integration(path.join(__dirname, '..'), {
        defineAdditionalTests({ suite }) {
            suite('Objects of older versions', getHarness => {
                it('are updated: repeat as number, role button, names in all languages', async function () {
                    this.timeout(30_000);
                    const harness = getHarness();
                    const repeat = 'spotify-connect.0.control.repeat';
                    const activate = 'spotify-connect.0.control.activate';
                    const status = 'spotify-connect.0.player.status';
                    await harness.objects.setObjectAsync(repeat, {
                        type: 'state',
                        common: {
                            name: { en: 'Repeat (off, context, track)', de: 'Wiederholen', ru: 'Повтор' },
                            type: 'string',
                            role: 'media.mode.repeat',
                            read: true,
                            write: true,
                            def: 'off',
                            states: { off: 'off', context: 'context', track: 'track' },
                            custom: { 'history.0': { enabled: true } },
                        },
                        native: {},
                    });
                    await new Promise((resolve, reject) =>
                        harness.states.setState(repeat, { val: 'track', ack: true }, err =>
                            err ? reject(err) : resolve(),
                        ),
                    );
                    await harness.objects.setObjectAsync(activate, {
                        type: 'state',
                        common: { name: 'Activate', type: 'boolean', role: 'button.press', read: false, write: true },
                        native: {},
                    });
                    await harness.objects.setObjectAsync(status, {
                        type: 'state',
                        common: { name: 'Status', type: 'string', role: 'media.state', read: true, write: false },
                        native: {},
                    });
                    await harness.startAdapterAndWait();

                    const getState = id =>
                        new Promise((resolve, reject) =>
                            harness.states.getState(id, (err, st) => (err ? reject(err) : resolve(st))),
                        );
                    // the adapter writes the object first and the value afterwards
                    const end = Date.now() + 10_000;
                    let obj;
                    let state;
                    while (Date.now() < end) {
                        obj = await harness.objects.getObjectAsync(repeat);
                        state = await getState(repeat);
                        if (obj?.common.type === 'number' && state?.val === 0) {
                            break;
                        }
                        await new Promise(resolve => setTimeout(resolve, 200));
                    }
                    assert.equal(obj?.common.type, 'number', 'control.repeat is a number');
                    assert.deepEqual(Object.keys(obj.common.states), ['0', '1', '2'], 'without the old states');
                    assert.ok(obj.common.custom?.['history.0'], 'the history settings are kept');
                    assert.equal(obj.common.name['zh-cn'], '重复');
                    assert.equal(state?.val, 0, 'the old string value is replaced');
                    const button = await harness.objects.getObjectAsync(activate);
                    assert.equal(button?.common.role, 'button');
                    const text = await harness.objects.getObjectAsync(status);
                    assert.equal(text?.common.role, 'text', 'player.status is no longer the state of the player');
                    const player = await harness.objects.getObjectAsync('spotify-connect.0.player.state');
                    assert.equal(player?.common.role, 'media.state');
                    assert.equal(player.common.type, 'number');
                });
            });
        },
    });
} else {
    describe('Adapter integration tests', () => {
        it.skip(`needs Linux (common.os of io-package.json), not ${process.platform}`, () => undefined);
    });
}
