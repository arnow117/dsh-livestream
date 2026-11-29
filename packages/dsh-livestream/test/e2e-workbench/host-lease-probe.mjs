// Actual built Host route and installer; only a caller-provided isolated installation is used.
import { strict as assert } from 'node:assert';
import { fork, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readlinkSync, renameSync, symlinkSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const harness = process.env.DSH_LEASE_HARNESS;
const installer = process.env.DSH_LEASE_INSTALLER;
const cache = process.env.DSH_LEASE_CACHE;
const assets = process.env.DSH_LEASE_ASSETS;
if (!harness || !installer || !cache || !assets || process.env.DSH_HOME !== join(harness, '.dsh')) throw new Error('isolated installation is required');
const base = join(harness, 'workbench');
const current = join(base, 'current');
const plugin = join(base, 'current', 'plugin');
const lock = join(harness, '.dsh', 'workbench-locks', 'installation.lock');
const journal = join(harness, '.dsh', 'dsh-livestream', 'workbench-journal.json');
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

if (process.argv[2] === 'worker') {
  const lib = join(plugin, 'lib');
  const index = readFileSync(join(lib, 'index.js'), 'utf8');
  const imports = [...index.matchAll(/import\s*\{([^}]+)\}\s*from\s*["'](\.\/chunks\/chunk-[^"']+)["']/g)].filter(m => /\bworkbench\b/.test(m[1]));
  assert.equal(imports.length, 1);
  const runtime = await import(pathToFileURL(join(lib, imports[0][2])).href);
  runtime.settings.livePlatform = 'douyin';
  const routes = new Map();
  const host = await import(pathToFileURL(join(lib, 'index.js')).href);
  host.apply({ effect(fn, label) { if (label === 'workbench' || label === 'offair') return fn(); }, provide() {}, connection: { fetch: { register(route) { routes.set(route.path, route.fetch); return () => {}; } } } });
  const post = async action => {
    const response = await routes.get('/api/dsh-livestream/workbench')(new Request('http://127.0.0.1/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) }));
    const body = await response.json();
    return { status: response.status, services: body.workbench?.services };
  };
  process.on('message', async command => {
    try {
      if (command === 'start') {
        // T004：语音与采集分步准备；两项各走自己的启动入口。
        const result = await post('prepare-voice');
        await runtime.workbench.ensureCollector();
        const slots = ['collector', 'voice'].map(id => runtime.workbench.services[id]);
        process.send({ command, result, pids: slots.map(slot => ({ service: slot.process.livePid, launcher: slot.process.launcher?.pid, port: slot.endpoint ? Number(new URL(slot.endpoint).port) : null })) });
      } else if (command === 'offair') {
        const response = await routes.get('/api/dsh-livestream/offair')(new Request('http://127.0.0.1/', { method: 'POST' }));
        process.send({ command, result: { status: response.status, services: runtime.workbench.view().services } });
      } else if (command === 'stop') {
        process.send({ command, result: await post('stop-services') });
      } else if (command === 'exit') process.exit(0);
    } catch (error) { process.send({ command, error: error instanceof Error ? error.message : 'operation failed' }); }
  });
} else {
  const installed = JSON.parse(readFileSync(join(base, 'current', 'workbench.json'), 'utf8'));
  const protectedFiles = [join(plugin, 'package.json'), join(plugin, 'lib', 'index.js'), join(base, 'current', 'workbench.json'), join(harness, '.dsh', 'profiles', 'web', 'package.json'), join(harness, '.dsh', 'profiles', 'web', 'pnpm-lock.yaml'), join(harness, '.dsh', 'dsh-livestream', 'settings.json'), join(resolve(installed.root, installed.voice.dataDir), 'yovoice.db')];
  const snapshots = () => protectedFiles.map(digest);
  const compete = () => { const fd = openSync(lock, 'r+'); try { return spawnSync('/usr/bin/lockf', ['-st', '0', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }).status; } finally { closeSync(fd); } };
  const installerRun = rollback => {
    const result = spawnSync(process.execPath, [installer, '--harness-root', harness, '--profile', 'web', '--cache-dir', cache, '--assets-dir', assets, ...(rollback ? ['--rollback'] : [])], { cwd: harness, env: process.env, encoding: 'utf8', timeout: 120000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /工作台安装忙/);
    return result.status;
  };
  const worker = fork(fileURLToPath(import.meta.url), ['worker'], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: process.env });
  let exited = false;
  worker.once('exit', () => { exited = true; });
  const request = command => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { worker.off('message', receive); reject(new Error(`${command} timed out`)); }, 90000);
    function receive(message) { if (message.command !== command) return; clearTimeout(timer); worker.off('message', receive); resolve(message); }
    worker.on('message', receive); worker.send(command);
  });
  let started;
  let reloaded;
  const initialTarget = readlinkSync(current);
  let changed = false;
  try {
    started = await request('start');
    assert.equal(started.result.status, 200);
    assert.equal(started.result.services.collector.state, 'running');
    assert.equal(started.result.services.voice.state, 'running');
    assert.ok(started.pids.every(p => Number.isInteger(p.port) && p.port > 0 && ![3080, 3081, 7390, 8757].includes(p.port)));
    assert.equal(compete(), 75);
    const protectedBefore = snapshots();
    const journalBefore = digest(journal);
    const installCode = installerRun(false);
    const rollbackCode = installerRun(true);
    assert.notEqual(installCode, 0); assert.notEqual(rollbackCode, 0);
    assert.deepEqual(snapshots(), protectedBefore); assert.equal(digest(journal), journalBefore); assert.equal(readlinkSync(current), initialTarget);
    const stopped = await request('offair');
    assert.equal(stopped.result.status, 200);
    assert.equal(stopped.result.services.collector.state, 'stopped'); assert.equal(stopped.result.services.voice.state, 'stopped');
    assert.equal((await request('stop')).result.status, 200);
    for (let i = 0; i < 100 && compete() !== 0; i++) await pause(50);
    assert.equal(compete(), 0);
    const stoppedJournal = digest(journal);
    symlinkSync(`versions/${'f'.repeat(64)}`, `${current}.probe`); renameSync(`${current}.probe`, current); changed = true;
    const stale = await request('start');
    assert.match(stale.error, /版本已变更/); assert.equal(digest(journal), stoppedJournal); assert.equal(compete(), 0);
    symlinkSync(initialTarget, `${current}.probe`); renameSync(`${current}.probe`, current); changed = false;
    const restarted = await request('start');
    assert.equal(restarted.result.services.collector.state, 'running'); assert.equal(restarted.result.services.voice.state, 'running');
    assert.equal(compete(), 75);
    worker.kill('SIGKILL');
    for (let i = 0; i < 100 && !exited; i++) await pause(20);
    assert.equal(exited, true);
    const afterDeath = compete();
    assert.equal(afterDeath, 75);
    for (let i = 0; i < 400 && compete() !== 0; i++) await pause(50);
    assert.equal(compete(), 0);
    const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
    for (let i = 0; i < 100 && restarted.pids.some(p => alive(p.service) || alive(p.launcher)); i++) await pause(50);
    assert.equal(restarted.pids.some(p => alive(p.service) || alive(p.launcher)), false);
    for (const { port } of [...started.pids, ...restarted.pids]) {
      assert.equal(spawnSync('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], { stdio: 'ignore' }).status, 1);
    }
    const records = JSON.parse(readFileSync(journal, 'utf8')).records;
    assert.equal(records.filter(record => record.kind === 'service-start' && record.state === 'running').length, 2);
    const journalAfterCrash = digest(journal);
    const lib = join(plugin, 'lib');
    const source = readFileSync(join(lib, 'index.js'), 'utf8');
    const imports = [...source.matchAll(/import\s*\{([^}]+)\}\s*from\s*["'](\.\/chunks\/chunk-[^"']+)["']/g)].filter(m => /\bworkbench\b/.test(m[1]));
    assert.equal(imports.length, 1);
    reloaded = await import(pathToFileURL(join(lib, imports[0][2])).href);
    assert.equal(reloaded.workbench.journal.unresolved().filter(record => record.kind === 'service-start').length, 2);
    const resumedVoice = await reloaded.workbench.prepareVoice();
    await reloaded.workbench.ensureCollector();
    const resumed = reloaded.workbench.view();
    void resumedVoice;
    assert.equal(resumed.services.collector.state, 'running'); assert.equal(resumed.services.voice.state, 'running');
    assert.notEqual(digest(journal), journalAfterCrash);
    const oldIds = new Set(records.filter(record => record.kind === 'service-start' && record.state === 'running').map(record => record.opId));
    assert.ok(reloaded.workbench.journal.list().filter(record => oldIds.has(record.opId)).every(record => record.state === 'settled'));
    const recoveredPids = ['collector', 'voice'].map(id => {
      const slot = reloaded.workbench.services[id];
      return { service: slot.process.livePid, launcher: slot.process.launcher?.pid, port: Number(new URL(slot.endpoint).port) };
    });
    const final = await reloaded.workbench.stopServices();
    assert.equal(final.services.collector.state, 'stopped'); assert.equal(final.services.voice.state, 'stopped');
    assert.equal(final.operations.length, 0); assert.equal(compete(), 0);
    for (let i = 0; i < 100 && recoveredPids.some(item => alive(item.service) || alive(item.launcher)); i++) await pause(50);
    for (const item of recoveredPids) {
      assert.equal(alive(item.service) || alive(item.launcher), false);
      assert.equal(spawnSync('/usr/sbin/lsof', ['-nP', `-iTCP:${item.port}`, '-sTCP:LISTEN'], { stdio: 'ignore' }).status, 1);
    }
    console.log(JSON.stringify({ route: 'built Host', offairAndRepeatedStop: 200, firstPids: started.pids, crashPids: restarted.pids, recoveredPids, installCode, rollbackCode, installerReportedBusy: true, busy: 75, afterDeath, released: 0, staleRejected: true, protectedUnchanged: true, crashJournalRunning: 2, originalReceiptsReconciled: true, allObservedPidsExited: true, allObservedPortsClosed: true }));
  } finally {
    if (changed) { symlinkSync(initialTarget, `${current}.restore`); renameSync(`${current}.restore`, current); }
    try { unlinkSync(`${current}.probe`); } catch {}
    if (reloaded) { try { await reloaded.workbench.stopServices(); } catch {} }
    if (!exited) { try { await request('stop'); } catch {} worker.kill('SIGTERM'); }
  }
}
