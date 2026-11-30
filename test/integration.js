const path = require('node:path');
const { tests } = require('@iobroker/testing');

// Starts the adapter in a temporary js-controller and checks that it runs. Without an API key it only logs that the
// key is missing.
//
// io-package.json allows only Linux: js-controller adds no instance on Windows and macOS ("Adapter does not support
// current os"), so the integration test runs on Linux only.
if (process.platform === 'linux') {
    tests.integration(path.join(__dirname, '..'));
} else {
    describe('Adapter integration tests', () => {
        it.skip(`needs Linux (common.os of io-package.json), not ${process.platform}`, () => undefined);
    });
}
