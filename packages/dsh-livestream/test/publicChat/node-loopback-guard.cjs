'use strict';
const net = require('node:net');
const dns = require('node:dns');
const childProcess = require('node:child_process');
const path = require('node:path');
const originalConnect = net.Socket.prototype.connect;
const originalListen = net.Server.prototype.listen;
const originalFetch = globalThis.fetch;
const sharedPorts = new Set([3080, 3081, 7390, 8757]);
const counts = { connect: 0, listen: 0, dns: 0, fetch: 0 };
const count = (kind) => { counts[kind] = Math.min(Number.MAX_SAFE_INTEGER, counts[kind] + 1); };
const reject = (kind) => { count(kind); throw new Error('DSH_TEST_NETWORK_DENIED'); };
function endpoint(args, listening) {
  let first = args[0];
  if (Array.isArray(first)) first = first[0];
  let host, port;
  if (first && typeof first === 'object') { host = first.host ?? first.hostname; port = first.port; }
  else if (typeof first === 'number') { port = first; host = args[1]; }
  const kind = listening ? 'listen' : 'connect';
  if (host !== '127.0.0.1' && host !== '::1') return reject(kind);
  const value = Number(port);
  if (!Number.isInteger(value) || value < (listening ? 0 : 1) || value > 65535 || sharedPorts.has(value)) return reject(kind);
}
net.Socket.prototype.connect = function (...args) { endpoint(args, false); return originalConnect.apply(this, args); };
net.Server.prototype.listen = function (...args) { endpoint(args, true); return originalListen.apply(this, args); };
const local = (name, options) => {
  if (name !== 'localhost' && name !== '127.0.0.1' && name !== '::1') return reject('dns');
  const address = name === '::1' ? '::1' : '127.0.0.1';
  const family = name === '::1' ? 6 : 4;
  return options && options.all ? [{ address, family }] : { address, family };
};
dns.lookup = (name, options, callback) => {
  if (typeof options === 'function') { callback = options; options = {}; }
  const value = local(name, options);
  queueMicrotask(() => options && options.all ? callback(null, value) : callback(null, value.address, value.family));
};
dns.promises.lookup = async (name, options) => local(name, options);
for (const key of ['resolve', 'resolve4', 'resolve6', 'reverse']) {
  dns[key] = () => reject('dns');
  if (dns.promises) dns.promises[key] = async () => reject('dns');
}
globalThis.fetch = (input, options) => {
  let target;
  try {
    target = new URL(input instanceof Request ? input.url : String(input));
  } catch (error) {
    count('fetch');
    throw error;
  }
  if (target.protocol !== 'http:' || (target.hostname !== '127.0.0.1' && target.hostname !== '[::1]') ||
    !target.port || sharedPorts.has(Number(target.port))) {
    count('fetch');
    return Promise.reject(new Error('DSH_TEST_NETWORK_DENIED'));
  }
  return originalFetch(input, options);
};
globalThis.__DSH_TEST_DENIED_COUNT__ = () => Object.values(counts).reduce((sum, value) => sum + value, 0);
globalThis.__DSH_TEST_DENIED_COUNTS__ = () => ({ ...counts });
process.on('exit', () => {
  process.stderr.write(`DSH_NODE_GUARD pid=${process.pid} connect=${counts.connect} listen=${counts.listen} dns=${counts.dns} fetch=${counts.fetch}\n`);
});

// The production launcher deliberately consumes helper stderr. Observe only the
// fixed numeric test-only record; never copy arbitrary stderr into evidence.
const originalSpawn = childProcess.spawn;
const activeFixtures = new Set();
childProcess.spawn = function (...args) {
  const child = originalSpawn.apply(this, args);
  const executable = String(args[0]);
  const fixture = executable === process.env.DSH_SESSION_FIXTURE_BINARY || path.basename(executable) === 'synthetic-helper';
  if (!fixture || !child.pid) return child;
  const pid = child.pid;
  activeFixtures.add(pid);
  process.stderr.write(`DSH_CHILD_GUARD pid=${pid} phase=start\n`);
  let pending = '';
  let record;
  child.stderr?.on('data', (chunk) => {
    pending = (pending + chunk.toString('utf8')).slice(-2048);
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const line of lines) {
      const match = /^DSH_FIXTURE_GUARD pid=(\d+) malformed=(\d+) target=(\d+) canary=(\d+)$/.exec(line);
      if (match && Number(match[1]) === pid && match.slice(2).every((item) => Number.isSafeInteger(Number(item)))) {
        record = `malformed=${Number(match[2])} target=${Number(match[3])} canary=${Number(match[4])}`;
      }
    }
  });
  child.once('close', (code, signal) => {
    activeFixtures.delete(pid);
    const outcome = Number.isInteger(code) ? `code=${code}` : `signal=${signal === 'SIGTERM' || signal === 'SIGKILL' ? signal : 'other'}`;
    process.stderr.write(`DSH_CHILD_GUARD pid=${pid} phase=joined ${outcome} ${record || 'counts=unknown'}\n`);
  });
  return child;
};
process.on('exit', () => {
  for (const pid of activeFixtures) process.stderr.write(`DSH_CHILD_GUARD pid=${pid} phase=unjoined counts=unknown\n`);
});
require('node:module').syncBuiltinESMExports();
