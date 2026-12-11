'use strict';

const assert = require('node:assert/strict');
const net = require('node:net');
const dns = require('node:dns');

let originalConnectCalls = 0;
let originalListenCalls = 0;
let originalFetchCalls = 0;
net.Socket.prototype.connect = function () { originalConnectCalls++; return this; };
net.Server.prototype.listen = function () { originalListenCalls++; return this; };
globalThis.fetch = async () => { originalFetchCalls++; return 'loopback'; };

async function main() {
  const kind = process.argv[2];
  if (kind === 'node') {
    require('./node-loopback-guard.cjs');
    const socket = new net.Socket();
    const server = new net.Server();
    for (const options of [{ host: '203.0.113.1', port: 1234 }, { host: '127.0.0.1', port: 3080 },
      { host: '127.0.0.1', port: 0 }, { host: '127.0.0.1', port: 65536 }, { host: '127.0.0.1', port: 'invalid' }]) {
      assert.throws(() => socket.connect(options));
    }
    for (const options of [{ host: '0.0.0.0', port: 1234 }, { host: '127.0.0.1', port: 7390 },
      { host: '127.0.0.1', port: -1 }, { host: '127.0.0.1', port: 65536 }]) {
      assert.throws(() => server.listen(options));
    }
    assert.throws(() => dns.lookup('outside.invalid', () => {}));
    await assert.rejects(dns.promises.lookup('outside.invalid'));
    for (const key of ['resolve', 'resolve4', 'resolve6', 'reverse']) {
      assert.throws(() => dns[key]('localhost', () => {}));
      await assert.rejects(dns.promises[key]('localhost'));
    }
    for (const input of ['http://203.0.113.1:1234/', 'https://127.0.0.1:1234/',
      'http://127.0.0.1/', 'http://127.0.0.1:3080/']) {
      await assert.rejects(globalThis.fetch(input));
    }
    assert.throws(() => globalThis.fetch('invalid-url'));
    const expected = { connect: 5, listen: 4, dns: 10, fetch: 5 };
    assert.deepEqual(globalThis.__DSH_TEST_DENIED_COUNTS__(), expected);
    assert.equal(originalConnectCalls + originalListenCalls + originalFetchCalls, 0);
    socket.connect({ host: '127.0.0.1', port: 1234 });
    server.listen({ host: '127.0.0.1', port: 1234 });
    assert.equal(await globalThis.fetch('http://127.0.0.1:1234/'), 'loopback');
    assert.equal((await dns.promises.lookup('localhost')).address, '127.0.0.1');
    await new Promise((resolve, reject) => dns.lookup('localhost', (error, address) => {
      if (error) return reject(error);
      assert.equal(address, '127.0.0.1');
      resolve();
    }));
    assert.equal(originalConnectCalls, 1);
    assert.equal(originalListenCalls, 1);
    assert.equal(originalFetchCalls, 1);
    assert.deepEqual(globalThis.__DSH_TEST_DENIED_COUNTS__(), expected);
  } else if (kind === 'e2e') {
    require('./e2e/network-guard.cjs');
    const socket = new net.Socket();
    const server = new net.Server();
    for (const options of [{ host: '203.0.113.1', port: 1234 }, { host: '127.0.0.1', port: 3080 },
      { host: '127.0.0.1', port: 0 }, { host: '127.0.0.1', port: 'invalid' }]) {
      assert.throws(() => socket.connect(options));
    }
    for (const options of [{ host: '0.0.0.0', port: 0 }, { host: '127.0.0.1', port: 7390 },
      { host: '127.0.0.1', port: 1234 }]) {
      assert.throws(() => server.listen(options));
    }
    for (const input of ['http://203.0.113.1:1234/', 'http://127.0.0.1/', 'http://127.0.0.1:3080/']) {
      assert.throws(() => globalThis.fetch(input));
    }
    assert.throws(() => globalThis.fetch('invalid-url'));
    const expected = { listen: 3, connect: 4, fetch: 4 };
    assert.deepEqual(globalThis.__DSH_E2E_DENIED_COUNTS__(), expected);
    assert.equal(originalConnectCalls + originalListenCalls + originalFetchCalls, 0);
    socket.connect({ host: '127.0.0.1', port: 1234 });
    server.listen({ host: '127.0.0.1', port: 0 });
    assert.equal(await globalThis.fetch('http://127.0.0.1:1234/'), 'loopback');
    assert.equal(originalConnectCalls, 1);
    assert.equal(originalListenCalls, 1);
    assert.equal(originalFetchCalls, 1);
    assert.deepEqual(globalThis.__DSH_E2E_DENIED_COUNTS__(), expected);
  } else {
    throw new Error('unknown guard');
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
