import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from 'vitest';
import { build } from 'esbuild';
import { mkdtempSync, mkdirSync, renameSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync, chmodSync, openSync, closeSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkbenchJournal } from '../src/dsh/workbenchJournal';
import { PersonalVoiceLibrary } from '../src/dsh/personalVoices';
import { OwnedServiceProcess, listenerGone, scopedMembers } from '../src/dsh/workbenchServiceProcess';
import { WorkbenchServices, ownedListener, readInstallManifest, type WorkbenchInstallManifest } from '../src/dsh/workbenchServices';
import { createServer } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { Workbench, type WorkbenchHost } from '../src/dsh/workbench';
import { setYovoiceEndpoint, YovoiceClient } from '../src/body/yovoiceTts';
import { DouyinLiveSource } from '../src/core/platforms/douyin/douyinSource';
import { LiveShow } from '../src/body/show';

const temp = () => mkdtempSync(join(tmpdir(), 'wb-diagnostic-'));
let launcherDir: string;
let launcherEntry: string;
beforeAll(async () => {
  launcherDir = temp();
  launcherEntry = join(launcherDir, 'launcher.mjs');
  await build({ entryPoints: ['src/dsh/workbenchServiceProcess.ts'], outfile: launcherEntry, bundle: true, platform: 'node', format: 'esm', target: 'node22' });
});
afterAll(() => rmSync(launcherDir, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
describe('T001 candidate safety diagnostics', () => {
  it.skipIf(process.platform !== 'darwin')('keeps a changing process scan and listener probe errors inconclusive', async () => {
    const list = { code: 0, output: '42 1 42 Thu Nov 19 11:00:00 2026 /owned/service\n', stderr: '' };
    const gone = vi.fn().mockResolvedValueOnce(list).mockResolvedValueOnce({ code: 1, output: '', stderr: '' });
    expect(await scopedMembers(['/owned'], 'scope', gone)).toBeNull();
    const stable = vi.fn().mockResolvedValueOnce(list).mockResolvedValueOnce({ code: 0, output: '42 Thu Nov 19 11:00:00 2026 /owned/service DSH_WORKBENCH_SCOPE=scope', stderr: '' });
    expect(await scopedMembers(['/owned'], 'scope', stable)).toBe(1);
    const changed = vi.fn().mockResolvedValueOnce(list).mockResolvedValueOnce({ code: 0, output: '42 Thu Nov 19 11:00:01 2026 /owned/service DSH_WORKBENCH_SCOPE=scope', stderr: '' });
    expect(await scopedMembers(['/owned'], 'scope', changed)).toBeNull();
    const group = vi.fn().mockResolvedValueOnce({ ...list, output: '42 1 42 Thu Nov 19 11:00:00 2026 /other/helper\n' }).mockResolvedValueOnce({ code: 0, output: '42 Thu Nov 19 11:00:00 2026 /other/helper PATH=/bin', stderr: '' });
    expect(await scopedMembers(['/owned'], 'scope', group, 42)).toBe(1);
    expect(await listenerGone(1234, async () => ({ code: 1, output: '', stderr: 'probe failed' }))).toBe(false);
    expect(await listenerGone(1234, async () => ({ code: 1, output: '', stderr: '' }))).toBe(true);
  });
  it.skipIf(process.platform !== 'darwin')('shares the installation lease across both real supervisors and rejects busy and stale starts', async () => {
    const dir = temp();
    const home = join(dir, '.dsh');
    const base = join(dir, 'workbench');
    const pluginPackage = JSON.stringify({ name: 'dsh-livestream', version: '1' });
    const index = 'fixture host';
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const contents = JSON.stringify({ files: { 'plugin/package.json': hash(pluginPackage), 'plugin/lib/index.js': hash(index) } });
    const identity = hash(contents);
    const root = join(base, 'versions', identity);
    const data = join(home, 'dsh-livestream');
    const manifest: WorkbenchInstallManifest = {
      schemaVersion: 1, candidateId: 'fixture', candidateVersion: '1', installedAt: '2026-01-01T00:00:00Z', root, contract: '1',
      collector: { entry: 'collector.cjs', dataDir: 'collector-data', version: '1' },
      voice: { cli: 'voice.cjs', dataDir: 'voice-data', version: '1' },
      browser: { executable: 'browser.app/Contents/browser', version: '1' }, media: { ffmpeg: '/ffmpeg', ffprobe: '/ffprobe' },
    };
    mkdirSync(join(root, 'plugin', 'lib'), { recursive: true });
    mkdirSync(join(root, 'browser.app', 'Contents'), { recursive: true });
    mkdirSync(join(root, 'collector-data'), { recursive: true });
    mkdirSync(join(root, 'voice-data'), { recursive: true });
    mkdirSync(data, { recursive: true });
    writeFileSync(join(root, 'plugin', 'package.json'), pluginPackage);
    writeFileSync(join(root, 'plugin', 'lib', 'index.js'), index);
    writeFileSync(join(root, 'browser.app', 'Contents', 'browser'), 'fixture');
    const runtime = JSON.stringify(manifest);
    writeFileSync(join(root, 'workbench.json'), runtime);
    writeFileSync(join(root, '.contents-manifest.json'), contents);
    writeFileSync(join(root, '.publication-ready.json'), JSON.stringify({ identity, runtimeSha256: hash(runtime) }));
    symlinkSync(`versions/${identity}`, join(base, 'current'));
    const server = "const h=require('http');const s=h.createServer((q,r)=>{r.setHeader('content-type','application/json');r.end(JSON.stringify({ready:true,runtimeVersion:'fixture',engineVersion:'fixture'}))});const a=process.argv.indexOf('--listen');const port=a<0?Number(process.env.DYHUB_PORT):Number(process.argv[a+1].split(':')[1]);s.listen(port,'127.0.0.1');process.on('SIGTERM',()=>s.close(()=>process.exit(0)))";
    writeFileSync(join(root, 'collector.cjs'), server);
    writeFileSync(join(root, 'voice.cjs'), `#!${process.execPath}\n${server}`);
    chmodSync(join(root, 'voice.cjs'), 0o755);
    const journal = new WorkbenchJournal(data);
    const services = new WorkbenchServices({ journal, manifest, installation: { packageDir: join(root, 'plugin'), home } });
    for (const id of ['collector', 'voice']) Reflect.get(services, id).process = new OwnedServiceProcess(launcherEntry);
    const lock = join(home, 'workbench-locks', 'installation.lock');
    const compete = () => {
      const fd = openSync(lock, 'r+');
      try { return spawnSync('/usr/bin/lockf', ['-st', '0', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }).status; }
      finally { closeSync(fd); }
    };
    try {
      await services.start();
      expect(services.view('collector').state).toBe('running');
      expect(services.view('voice').state).toBe('running');
      expect(compete()).toBe(75);
      const before = readFileSync(join(data, 'workbench-journal.json'));
      const contender = new WorkbenchServices({ journal: new WorkbenchJournal(data), manifest, installation: { packageDir: join(root, 'plugin'), home } });
      await expect(contender.start()).rejects.toThrow('正在使用');
      expect(readFileSync(join(data, 'workbench-journal.json'))).toEqual(before);
      const failedWrite = vi.spyOn(journal, 'settleServiceGroup').mockImplementationOnce(() => { throw new Error('synthetic journal failure'); });
      await expect(services.stop()).rejects.toThrow('synthetic journal failure');
      expect(services.view('voice').state).toBe('unknown');
      expect(compete()).toBe(75);
      failedWrite.mockRestore();
      await services.stop();
      expect(journal.list().every((record) => record.state === 'settled')).toBe(true);
      await vi.waitFor(() => expect(compete()).toBe(0), { timeout: 5000 });
      const competingFd = openSync(lock, 'r+');
      try {
        expect(spawnSync('/usr/bin/lockf', ['-st', '0', '3'], { stdio: ['ignore', 'ignore', 'ignore', competingFd] }).status).toBe(0);
        const beforeBlockedWrite = readFileSync(join(data, 'workbench-journal.json'));
        expect(() => journal.begin('voice-job', 'external', 'fixture-job')).toThrow('正在使用');
        expect(readFileSync(join(data, 'workbench-journal.json'))).toEqual(beforeBlockedWrite);
      } finally { closeSync(competingFd); }
      const externalJob = journal.begin('voice-job', 'external', 'fixture-job');
      journal.settle(externalJob.opId, 'fixture terminal');
      const pendingBusiness = journal.begin('voice-job', 'external', 'pending-job');
      journal.markUnknown(pendingBusiness.opId, 'synthetic unknown');
      const original = journal.begin('service-start', 'a'.repeat(24), 'fixture endpoint', { serviceId: 'voice', installationId: identity });
      journal.markUnknown(original.opId, 'synthetic interrupted host');
      const originalStop = journal.begin('service-stop', original.instanceId, 'fixture endpoint', { serviceId: 'voice', installationId: identity, startOpId: original.opId });
      journal.markUnknown(originalStop.opId, 'synthetic interrupted host');
      const receiptDir = join(home, 'workbench-receipts');
      const lockInfo = statSync(lock, { bigint: true });
      const receipt = { schemaVersion: 1, directory: receiptDir, lockPath: lock, installationId: identity,
        serviceId: 'voice', startOpId: original.opId, instanceId: original.instanceId, lockDev: lockInfo.dev.toString(), lockIno: lockInfo.ino.toString() };
      const receiptPath = join(receiptDir, `${original.opId}.json`);
      writeFileSync(receiptPath, JSON.stringify({ ...receipt, instanceId: 'b'.repeat(24) }), { mode: 0o600 });
      await expect(services.start()).rejects.toThrow('回执绑定不匹配');
      expect(journal.list().find((entry) => entry.opId === original.opId)?.state).toBe('unknown');
      expect(existsSync(receiptPath)).toBe(true);
      writeFileSync(receiptPath, JSON.stringify(receipt));
      await expect(services.start()).rejects.toThrow('未确认');
      expect(journal.list().filter((entry) => [original.opId, originalStop.opId].includes(entry.opId)).every((entry) => entry.state === 'settled')).toBe(true);
      expect(journal.list().find((entry) => entry.opId === pendingBusiness.opId)?.state).toBe('unknown');
      expect(existsSync(receiptPath)).toBe(false);
      journal.settle(pendingBusiness.opId, 'synthetic terminal');
      const hook = join(dir, 'drop-stopped.cjs');
      const dropped = join(dir, 'dropped-ack');
      writeFileSync(hook, `if(process.argv.includes('--workbench-launcher')){const fs=require('node:fs');const send=process.send.bind(process);process.send=function(message,...args){if(message?.type==='stopped'&&!fs.existsSync(process.env.DSH_DROP_ACK_MARKER)){fs.writeFileSync(process.env.DSH_DROP_ACK_MARKER,'dropped',{flag:'wx'});const callback=args.findLast(x=>typeof x==='function');if(callback)callback(null);return true}return send(message,...args)}}`);
      const oldOptions = process.env.NODE_OPTIONS;
      const oldMarker = process.env.DSH_DROP_ACK_MARKER;
      process.env.NODE_OPTIONS = `--require=${hook}`;
      process.env.DSH_DROP_ACK_MARKER = dropped;
      try {
        await services.start();
        const launchers = ['collector', 'voice'].map((id) => Reflect.get(Reflect.get(services, id).process, 'launcher').pid as number);
        const voiceProcess = Reflect.get(services, 'voice').process as OwnedServiceProcess;
        const retire = voiceProcess.retireProvedLauncher.bind(voiceProcess);
        let entered = false;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const paused = vi.spyOn(voiceProcess, 'retireProvedLauncher').mockImplementationOnce(async () => {
          entered = true;
          await gate;
          await retire();
        });
        try {
          const firstStop = services.stop();
          await vi.waitFor(() => expect(entered).toBe(true), { timeout: 25_000 });
          const concurrentStop = services.stop();
          expect(compete()).toBe(75);
          release();
          await Promise.all([firstStop, concurrentStop]);
        } finally { release(); paused.mockRestore(); }
        expect(existsSync(dropped)).toBe(true);
        expect(services.view('collector').state).toBe('stopped');
        expect(services.view('voice').state).toBe('stopped');
        expect(journal.unresolved()).toHaveLength(0);
        expect(launchers.every((pid) => { try { process.kill(pid, 0); return false; } catch { return true; } })).toBe(true);
        expect(compete()).toBe(0);
      } finally {
        if (oldOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = oldOptions;
        if (oldMarker === undefined) delete process.env.DSH_DROP_ACK_MARKER; else process.env.DSH_DROP_ACK_MARKER = oldMarker;
      }
      const stopped = readFileSync(join(data, 'workbench-journal.json'));
      rmSync(join(base, 'current'));
      symlinkSync(`versions/${'b'.repeat(64)}`, join(base, 'current'));
      await expect(services.start()).rejects.toThrow('版本已变更');
      expect(readFileSync(join(data, 'workbench-journal.json'))).toEqual(stopped);
      expect(compete()).toBe(0);
      rmSync(join(base, 'current'));
      symlinkSync(`versions/${identity}`, join(base, 'current'));
      writeFileSync(join(root, 'workbench.json'), `${runtime} `);
      await expect(services.start()).rejects.toThrow('无法验证');
      expect(readFileSync(join(data, 'workbench-journal.json'))).toEqual(stopped);
      expect(compete()).toBe(0);
    } finally {
      await services.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);
  it('treats a damaged or missing installed manifest as blocked instead of legacy', async () => {
    const dir = temp();
    const host: WorkbenchHost = {
      target: () => ({ platform: 'douyin', roomId: '123' }), roomOperation: () => ({ state: 'idle' }),
      liveState: () => 'connected', subscriptionMatches: () => true, roomRevision: () => 'r1',
      voiceSnapshot: () => ({ backend: 'yovoice', model: 'voxcpm2-q8', voice: '', referenceId: null, appliedVoiceId: '' }),
      probeVoice: async () => {}, applyVoice: () => {}, cancelSpeech: () => {}, endShow: () => {}, disconnectRoom: () => {},
      detachRoom: () => {},
    };
    try {
      const plugin = join(dir, 'workbench', 'plugin');
      mkdirSync(plugin, { recursive: true });
      const missing = new Workbench({ dataDir: dir, packageDir: plugin, host });
      expect(missing.installed).toBe(true);
      expect(missing.view().services.collector.reason).toContain('清单');
      expect(missing.verifyStart()).toMatchObject({ ok: false, code: 'install_invalid' });
      const manifest = join(dir, 'workbench', 'workbench.json');
      writeFileSync(manifest, '{broken');
      const damaged = new Workbench({ dataDir: dir, packageDir: plugin, host });
      expect(damaged.installed).toBe(true);
      expect((await damaged.prepareVoice()).services.voice.reason).toContain('清单');
      expect(readFileSync(manifest, 'utf8')).toBe('{broken');
      const legacy = new Workbench({ dataDir: dir, packageDir: join(dir, 'source'), host });
      expect(legacy.installed).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('recognizes versioned install paths and rejects incomplete or linked manifests', () => {
    const dir = temp();
    try {
      const version = join(dir, 'workbench', 'versions', 'a'.repeat(64));
      const plugin = join(version, 'plugin');
      mkdirSync(plugin, { recursive: true });
      expect(readInstallManifest(plugin).state).toBe('invalid');
      const file = join(version, 'workbench.json');
      writeFileSync(file, JSON.stringify({ schemaVersion: 1, root: version, collector: { entry: 'collector' }, voice: { cli: 'voice' } }));
      expect(readInstallManifest(plugin).state).toBe('invalid');
      rmSync(file);
      symlinkSync(join(dir, 'missing'), file);
      expect(readInstallManifest(plugin).state).toBe('invalid');
      rmSync(file);
      const manifest: WorkbenchInstallManifest = {
        schemaVersion: 1, candidateId: 'candidate', candidateVersion: '1', installedAt: '2026-01-01T00:00:00Z',
        root: version, contract: '1', collector: { entry: 'collector', dataDir: 'data', version: '1' },
        voice: { cli: 'voice', dataDir: 'voice-data', version: '1' },
        browser: { executable: 'browser', version: '1' }, media: { ffmpeg: '/ffmpeg', ffprobe: '/ffprobe' },
      };
      writeFileSync(file, JSON.stringify(manifest));
      expect(readInstallManifest(plugin)).toEqual({ state: 'installed', manifest });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it.skipIf(process.platform !== 'darwin')('accepts only a listener owned by the live service handle', async () => {
    const dir = temp();
    const other = createServer();
    const service = new OwnedServiceProcess(launcherEntry);
    try {
      await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
      const otherAddress = other.address();
      if (!otherAddress || typeof otherAddress === 'string') throw new Error('no listener');
      let port = 0;
      service.start({ command: process.execPath, args: ['-e', "require('net').createServer().listen(0,'127.0.0.1',function(){console.log(this.address().port)})"], cwd: dir, env: {}, observedRoots: [process.execPath], onLog: (text) => { port = Number(text.trim()); } });
      await vi.waitFor(() => expect(port).toBeGreaterThan(0));
      expect(await ownedListener(service, port)).toBe(true);
      expect(await ownedListener(service, otherAddress.port)).toBe(false);
      await service.stop();
      expect(await ownedListener(service, port)).toBe(false);
    } finally {
      await service.stop();
      await new Promise<void>((resolve) => other.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10_000);
  it.skipIf(process.platform !== 'darwin')('settles a proved stop and permits a new generation', async () => {
    const dir = temp();
    const journal = new WorkbenchJournal(dir);
    const services = new WorkbenchServices({ manifest: {} as WorkbenchInstallManifest, journal });
    const slot = Reflect.get(services, 'voice');
    const processHandle = new OwnedServiceProcess(launcherEntry);
    slot.process = processHandle;
    try {
      for (let generation = 0; generation < 2; generation++) {
        let ready = false;
        expect(processHandle.start({ command: process.execPath, args: ['-e', "process.on('SIGTERM',()=>process.exit(0)); console.log('ready'); setInterval(()=>{},1000)"], cwd: dir, env: {}, observedRoots: [process.execPath], onLog: () => { ready = true; } })).toBe(true);
        await vi.waitFor(() => expect(ready && processHandle.livePid).toBeTruthy());
        slot.state = 'running';
        await services.stop();
        expect(services.view('voice').state).toBe('stopped');
        expect(journal.unresolved()).toHaveLength(0);
      }
      expect(journal.list().filter((record) => record.kind === 'service-stop' && record.state === 'settled')).toHaveLength(2);
    } finally { await processHandle.stop(); rmSync(dir, { recursive: true, force: true }); }
  }, 15000);
  it.skipIf(process.platform !== 'darwin')('cleans its service after the parent IPC peer disappears', async () => {
    const dir = temp();
    const script = join(dir, 'parent.mjs');
    const pidFile = join(dir, 'service.pid');
    writeFileSync(script, `import { OwnedServiceProcess } from ${JSON.stringify(launcherEntry)}; import { writeFileSync } from 'node:fs'; const p=new OwnedServiceProcess(${JSON.stringify(launcherEntry)}); p.start({command:process.execPath,args:['-e',"process.on('SIGTERM',()=>process.exit(0));console.log('ready');setInterval(()=>{},1000)"],cwd:${JSON.stringify(dir)},env:{},observedRoots:[process.execPath],onLog:()=>{if(p.livePid)writeFileSync(${JSON.stringify(pidFile)},String(p.livePid))}});setInterval(()=>{},1000);`);
    const parent = spawn(process.execPath, [script], { stdio: 'ignore' });
    let pid: number | null = null;
    try {
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5000 });
      pid = Number(readFileSync(pidFile, 'utf8'));
      parent.kill('SIGKILL');
      await vi.waitFor(() => expect(() => process.kill(pid!, 0)).toThrow(), { timeout: 10000 });
    } finally {
      if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
  it.skipIf(process.platform !== 'darwin')('publishes the original receipt before releasing the inherited lock after host death', async () => {
    const dir = temp();
    const receiptDir = join(dir, 'receipts');
    const lock = join(dir, 'installation.lock');
    const script = join(dir, 'receipt-parent.mjs');
    const handles = join(dir, 'handles.json');
    const startOpId = 'c'.repeat(24); const instanceId = 'd'.repeat(24);
    mkdirSync(receiptDir, { mode: 0o700 });
    writeFileSync(lock, '', { mode: 0o600 });
    const lockInfo = statSync(lock, { bigint: true });
    const binding = { directory: receiptDir, lockPath: lock, installationId: 'e'.repeat(64), serviceId: 'voice', startOpId, instanceId, lockDev: lockInfo.dev.toString(), lockIno: lockInfo.ino.toString() };
    writeFileSync(script, `import { OwnedServiceProcess } from ${JSON.stringify(launcherEntry)}; import { openSync, writeFileSync } from 'node:fs'; import { spawnSync } from 'node:child_process'; const fd=openSync(${JSON.stringify(lock)},'r+'); if(spawnSync('/usr/bin/lockf',['-st','0','3'],{stdio:['ignore','ignore','ignore',fd]}).status!==0)process.exit(2); const p=new OwnedServiceProcess(${JSON.stringify(launcherEntry)}); p.start({instanceId:${JSON.stringify(instanceId)},leaseFd:fd,receipt:${JSON.stringify(binding)},command:process.execPath,args:['-e',"process.on('SIGTERM',()=>process.exit(0));console.log('ready');setInterval(()=>{},1000)"],cwd:${JSON.stringify(dir)},env:{},observedRoots:[process.execPath],onLog:()=>{if(p.livePid)writeFileSync(${JSON.stringify(handles)},JSON.stringify({service:p.livePid,launcher:Reflect.get(p,'launcher').pid}))}});setInterval(()=>{},1000);`);
    const parent = spawn(process.execPath, [script], { stdio: 'ignore' });
    let owned: { service: number; launcher: number } | null = null;
    const isGone = (pid: number) => { try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; } };
    try {
      await vi.waitFor(() => expect(existsSync(handles)).toBe(true), { timeout: 5000 });
      owned = JSON.parse(readFileSync(handles, 'utf8'));
      parent.kill('SIGKILL');
      const receiptFile = join(receiptDir, `${startOpId}.json`);
      await vi.waitFor(() => expect(existsSync(receiptFile)).toBe(true), { timeout: 12000 });
      expect(JSON.parse(readFileSync(receiptFile, 'utf8'))).toEqual({ schemaVersion: 1, ...binding });
      expect(isGone(owned!.service)).toBe(true);
      await vi.waitFor(() => expect(isGone(owned!.launcher)).toBe(true), { timeout: 5000 });
      const fd = openSync(lock, 'r+');
      try { expect(spawnSync('/usr/bin/lockf', ['-st', '0', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }).status).toBe(0); }
      finally { closeSync(fd); }
    } finally {
      if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
      if (owned && !isGone(owned.service)) { try { process.kill(owned.service, 'SIGTERM'); } catch { /* exited */ } }
      if (owned && !isGone(owned.launcher)) { try { process.kill(owned.launcher, 'SIGTERM'); } catch { /* exited */ } }
      if (owned) await vi.waitFor(() => { expect(isGone(owned!.service)).toBe(true); expect(isGone(owned!.launcher)).toBe(true); }, { timeout: 5000 });
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
  it.skipIf(process.platform !== 'darwin')('leaves a similar process outside this scope untouched', async () => {
    const dir = temp();
    const shared = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)"], { stdio: 'ignore' });
    const owned = new OwnedServiceProcess(launcherEntry);
    try {
      let ready = false;
      owned.start({ command: process.execPath, args: ['-e', "process.on('SIGTERM',()=>process.exit(0));console.log('ready');setInterval(()=>{},1000)"], cwd: dir, env: {}, observedRoots: [process.execPath], onLog: () => { ready = true; } });
      await vi.waitFor(() => expect(ready && owned.livePid).toBeTruthy());
      expect(await owned.stop()).not.toBeNull();
      expect(shared.exitCode).toBeNull();
      expect(shared.signalCode).toBeNull();
      expect(() => process.kill(shared.pid!, 0)).not.toThrow();
    } finally {
      await owned.stop();
      if (shared.exitCode === null && shared.signalCode === null) {
        shared.kill('SIGTERM');
        await new Promise<void>((resolve) => shared.once('exit', () => resolve()));
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
  it('joins repeated stops and preserves the original unresolved stop record', async () => {
    const dir = temp();
    try {
      const journal = new WorkbenchJournal(dir);
      const services = new WorkbenchServices({ manifest: {} as WorkbenchInstallManifest, journal });
      const slot = Reflect.get(services, 'voice');
      slot.state = 'running';
      slot.endpoint = 'http://127.0.0.1:12345';
      let finish!: (value: null) => void;
      const stop = vi.spyOn(slot.process, 'stop').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
      const first = services.stop();
      const second = services.stop();
      expect(stop).toHaveBeenCalledTimes(1);
      expect(journal.list().filter((record) => record.kind === 'service-stop')).toHaveLength(1);
      finish(null);
      await Promise.all([first, second]);
      const original = journal.list()[0];
      expect(original.state).toBe('unknown');
      stop.mockResolvedValue(null);
      await services.stop();
      expect(journal.list().filter((record) => record.kind === 'service-stop')).toHaveLength(1);
      expect(journal.list()[0].opId).toBe(original.opId);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('cancels a pending start before spawn without starting the other service', async () => {
    const dir = temp();
    try {
      mkdirSync(join(dir, 'browser.app', 'Contents'), { recursive: true });
      mkdirSync(join(dir, 'data'));
      writeFileSync(join(dir, 'browser.app', 'Contents', 'browser'), 'fixture');
      writeFileSync(join(dir, 'collector.js'), 'fixture');
      const journal = new WorkbenchJournal(dir);
      const services = new WorkbenchServices({ journal, manifest: {
        root: dir,
        browser: { executable: 'browser.app/Contents/browser', version: 'fixture' },
        collector: { entry: 'collector.js', dataDir: 'data', version: 'fixture' },
        voice: { cli: 'missing', dataDir: 'data', version: 'fixture' },
      } as WorkbenchInstallManifest });
      const starting = services.start();
      await services.stop();
      await starting;
      expect(services.view('collector').state).toBe('stopped');
      expect(services.view('voice').state).toBe('stopped');
      expect(journal.list()).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it.skipIf(process.platform !== 'darwin')('joins stop during readiness without publishing a late start', async () => {
    const dir = temp();
    const journal = new WorkbenchJournal(dir);
    const processHandle = new OwnedServiceProcess(launcherEntry);
    try {
      mkdirSync(join(dir, 'browser.app', 'Contents'), { recursive: true });
      mkdirSync(join(dir, 'data'));
      writeFileSync(join(dir, 'browser.app', 'Contents', 'browser'), 'fixture');
      writeFileSync(join(dir, 'collector.cjs'), "const s=require('node:http').createServer((req,res)=>setTimeout(()=>res.end('{}'),2000));s.listen(Number(process.env.DYHUB_PORT),'127.0.0.1',()=>require('node:fs').writeFileSync('ready','1'));process.on('SIGTERM',()=>s.close(()=>process.exit(0)))");
      const services = new WorkbenchServices({ journal, manifest: {
        root: dir,
        browser: { executable: 'browser.app/Contents/browser', version: 'fixture' },
        collector: { entry: 'collector.cjs', dataDir: 'data', version: 'fixture' },
        voice: { cli: 'missing', dataDir: 'data', version: 'fixture' },
      } as WorkbenchInstallManifest });
      Reflect.get(services, 'collector').process = processHandle;
      const starting = services.start();
      await vi.waitFor(() => expect(processHandle.livePid && existsSync(join(dir, 'data', 'ready'))).toBeTruthy(), { timeout: 5000 });
      await services.stop();
      await starting;
      expect(services.view('collector').state).toBe('stopped');
      expect(services.view('voice').state).toBe('stopped');
      expect(journal.unresolved()).toHaveLength(0);
      expect(journal.list().filter((record) => record.state === 'settled')).toHaveLength(2);
    } finally { await processHandle.stop(); rmSync(dir, { recursive: true, force: true }); }
  }, 15000);
  it('retains a live generation as unknown after a host restart', () => {
    const dir = temp();
    try {
      const journal = new WorkbenchJournal(dir);
      const record = journal.begin('service-start', 'generation', null);
      expect(journal.unresolved()).toHaveLength(0);
      const restarted = new WorkbenchJournal(dir);
      expect(restarted.unresolved()).toMatchObject([{ opId: record.opId, kind: 'service-start', state: 'unknown' }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('persists the exact session request without rewriting old operation history', () => {
    const dir = temp();
    try {
      const file = join(dir, 'workbench-journal.json');
      const legacySession = { preparationId: 'old-preparation', sessionId: 'old-native-id', workspaceId: 'workspace',
        preset: 'dsh-livestream-douyin', managed: false, state: 'settled', result: 'created' };
      const legacy = { schemaVersion: 1, records: [], futureField: { preserve: true }, sessionCreates: [legacySession] };
      writeFileSync(file, JSON.stringify(legacy));
      const journal = new WorkbenchJournal(dir);
      const request = { preparationId: 'preparation', sessionId: 'native-id', workspaceId: null,
        requestedWorkspaceId: 'workspace', replaceSessionId: 'old-native-id', cwd: dir, preset: 'dsh-livestream-douyin',
        managed: true, state: 'running' as const, result: null };
      journal.saveSessionCreate(request);
      const restarted = new WorkbenchJournal(dir);
      expect(restarted.sessionCreates()).toEqual([request, legacySession]);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ futureField: legacy.futureField });
      restarted.saveSessionCreate({ ...request, state: 'unknown' });
      expect(new WorkbenchJournal(dir).sessionCreates()).toEqual([{ ...request, state: 'unknown' }, legacySession]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('keeps invalid session records out of memory and preserves the original journal', () => {
    const dir = temp();
    try {
      const file = join(dir, 'workbench-journal.json');
      const malformed = JSON.stringify({ schemaVersion: 1, records: [], sessionCreates: { invalid: true } });
      writeFileSync(file, malformed);
      const journal = new WorkbenchJournal(dir);

      expect(journal.hasCorruptFile).toBe(true);
      expect(journal.sessionCreates()).toEqual([]);
      expect(() => journal.begin('service-start', 'generation', null)).toThrow();
      expect(readFileSync(file, 'utf8')).toBe(malformed);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('does not dispatch a session if writing its identity fails', () => {
    const dir = temp();
    try {
      const path = join(dir, 'occupied'); writeFileSync(path, 'x');
      const journal = new WorkbenchJournal(path);
      expect(() => journal.saveSessionCreate({ preparationId: 'p', sessionId: 's', workspaceId: 'w', preset: 'preset', managed: false, state: 'running', result: null })).toThrow();
      expect(journal.sessionCreates()).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('rejects an operation before side effects if the journal cannot be written', () => {
    const dir = temp();
    try {
      const invalid = join(dir, 'not-a-directory'); writeFileSync(invalid, 'x');
      const journal = new WorkbenchJournal(invalid);
      expect(() => journal.begin('service-start', 'instance', null)).toThrow();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('preserves an unrecognized journal rather than overwriting it', () => {
    const dir = temp();
    try {
      const file = join(dir, 'workbench-journal.json'); writeFileSync(file, '{invalid');
      const journal = new WorkbenchJournal(dir);
      expect(() => journal.begin('service-start', 'instance', null)).toThrow();
      expect(readFileSync(file, 'utf8')).toBe('{invalid');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('does not report a saved voice when its persistence fails', () => {
    const dir = temp();
    try {
      const store = join(dir, 'store'); mkdirSync(store);
      writeFileSync(join(store, 'personal-voices.json'), JSON.stringify({ schemaVersion: 1, entries: [{ id: 'x', name: 'before', referenceId: 'ref', durationSec: 2, state: 'draft', createdAt: 1 }] }));
      const voices = new PersonalVoiceLibrary(store);
      renameSync(store, join(dir, 'old-store')); writeFileSync(store, 'x');
      expect(() => voices.save('x', 'after')).toThrow();
      expect(voices.saved('x')).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('validates the recording before upload and journals the saved draft', async () => {
    const dir = temp();
    const fetcher = vi.fn().mockResolvedValue(Response.json({ id: 'ref', name: 'sample', duration: 2 }));
    vi.stubGlobal('fetch', fetcher);
    setYovoiceEndpoint('http://127.0.0.1:1', 'synthetic');
    try {
      const journal = new WorkbenchJournal(dir);
      const voices = new PersonalVoiceLibrary(dir);
      const options = { journal, instanceId: 'owned', ffprobe: 'ffprobe', isCurrent: () => true };
      await expect(voices.upload('sample', new Uint8Array([1, 2]), new AbortController().signal, options)).rejects.toThrow();
      expect(fetcher).not.toHaveBeenCalled();
      expect(journal.list()).toHaveLength(0);
      const sampleRate = 8_000;
      const samples = sampleRate * 2;
      const wav = Buffer.alloc(44 + samples * 2);
      wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
      wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(sampleRate, 24); wav.writeUInt32LE(sampleRate * 2, 28);
      wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
      const result = await voices.upload('sample', wav, new AbortController().signal, options);
      expect(result.state).toBe('draft');
      expect(result.durationSec).toBe(2);
      expect(journal.list()[0]).toMatchObject({ kind: 'voice-upload', instanceId: 'owned', resourceId: 'ref', state: 'settled' });
      expect(voices.draft(result.id)?.referenceId).toBe('ref');
    } finally { setYovoiceEndpoint(null, null); rmSync(dir, { recursive: true, force: true }); }
  });
  it('preserves all unresolved records and unknown fields', () => {
    const dir = temp();
    try {
      const file = join(dir, 'workbench-journal.json');
      const records = Array.from({ length: 205 }, (_, index) => ({ schemaVersion: 1, opId: String(index), kind: 'voice-job', instanceId: 'i', resourceId: null, state: 'unknown', startedAt: 1, settledAt: null, detail: null, future: index }));
      writeFileSync(file, JSON.stringify({ schemaVersion: 1, records, future: 'keep' }));
      const journal = new WorkbenchJournal(dir);
      journal.begin('service-start', 'new', null);
      const result = JSON.parse(readFileSync(file, 'utf8'));
      expect(result.future).toBe('keep');
      expect(result.records).toHaveLength(206);
      expect(result.records[205].future).toBe(204);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('rejects invalid UTF-8 and symlinked storage without replacing the input', () => {
    const dir = temp();
    try {
      const file = join(dir, 'workbench-journal.json');
      writeFileSync(file, Buffer.from([0xff]));
      expect(() => new WorkbenchJournal(dir).begin('voice-job', null, null)).toThrow();
      expect(readFileSync(file)).toEqual(Buffer.from([0xff]));
      rmSync(file);
      const target = join(dir, 'other');
      writeFileSync(target, '{"schemaVersion":1,"records":[]}');
      symlinkSync(target, file);
      expect(() => new WorkbenchJournal(dir).begin('voice-job', null, null)).toThrow();
      expect(readFileSync(target, 'utf8')).toBe('{"schemaVersion":1,"records":[]}');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('does not overwrite an externally changed journal or one with invalid Unicode', () => {
    const dir = temp();
    try {
      const file = join(dir, 'workbench-journal.json');
      const journal = new WorkbenchJournal(dir);
      writeFileSync(file, '{"schemaVersion":1,"records":[],"other":1}');
      expect(() => journal.begin('voice-job', null, null)).toThrow();
      expect(readFileSync(file, 'utf8')).toContain('"other":1');
      const invalid = '{"schemaVersion":1,"records":[],"note":"\\ud800"}';
      writeFileSync(file, invalid);
      expect(() => new WorkbenchJournal(dir).begin('voice-job', null, null)).toThrow();
      expect(readFileSync(file, 'utf8')).toBe(invalid);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('checks the saved room without the collector and keeps a session across danmaku changes', async () => {
    const dir = temp();
    let room = '123';
    let model = 'voxcpm2-q8';
    let collectorInstance = 'collector1';
    let probeCount = 0;
    const detachRoom = vi.fn();
    const host: WorkbenchHost = {
      target: () => ({ platform: 'douyin', roomId: room }),
      roomOperation: () => ({ state: 'idle' }),
      // 采集未启动、未订阅、未连接：本地舞台与场次绑定不受影响（T004）
      liveState: () => 'idle',
      subscriptionMatches: () => false,
      roomRevision: () => 'r1',
      voiceSnapshot: () => ({ backend: 'yovoice', model, voice: 'test', referenceId: 'private', appliedVoiceId: 'voice' }),
      probeVoice: async () => { probeCount++; },
      applyVoice: () => {}, cancelSpeech: () => {}, endShow: () => {}, disconnectRoom: () => {}, detachRoom,
    };
    try {
      setYovoiceEndpoint('http://127.0.0.1:1', 'synthetic');
      const workbench = new Workbench({ dataDir: dir, packageDir: dir, host });
      Object.assign(workbench, { services: {
        get collectorInstanceId() { return collectorInstance; },
        voiceInstanceId: 'voice1',
        voiceService: () => ({ url: 'http://127.0.0.1:1', token: 'synthetic' }),
        view: (id: string) => ({ id, state: 'running', version: 'fixture', accepting: true, reason: null, nextStep: null, startedAt: 1 }),
      } });
      // 采集停止时检查房间：只核对已保存的房间号，就绪不代表在播
      expect(await workbench.checkRoom()).toMatchObject({ state: 'ready', roomId: '123', reason: null });
      expect((await workbench.checkVoice()).state).toBe('ready');
      expect(probeCount).toBe(1);
      const ready = workbench.verifyStart();
      expect(ready.ok).toBe(true);
      if (!ready.ok) throw new Error(ready.error);
      expect(workbench.bindSession(ready.operationId, 'session1', 'workspace1')).toBe(true);
      expect(workbench.verifiedSessionBinding('session1')).toEqual({ operationId: ready.operationId, workspaceId: 'workspace1' });
      expect(workbench.verifySession('session1')).toBe(true);
      expect(workbench.verifySession('other')).toBe(false);
      // 弹幕侧变化（订阅断开、房间控制换代、采集实例更换）不使场次失效
      expect(workbench.verifySession('session1')).toBe(true);
      collectorInstance = 'collector2';
      expect(workbench.verifySession('session1')).toBe(true);
      // 换房使场次失效
      room = '456';
      expect(workbench.verifySession('session1')).toBe(false);
      room = '123';
      // 换音色/模型使场次失效
      model = 'changed';
      expect(workbench.verifySession('session1')).toBe(false);
      // 无效房间号在检查时被拒
      room = 'abc';
      expect(await workbench.checkRoom()).toMatchObject({ state: 'not_ready', roomId: 'abc' });
      expect(workbench.verifyStart()).toMatchObject({ ok: false, code: 'room_not_ready' });
    } finally {
      setYovoiceEndpoint(null, null); rmSync(dir, { recursive: true, force: true });
    }
  });
  it('refreshes an expired voice inside the start action and reports a failed probe as-is', async () => {
    const dir = temp();
    let probeCount = 0;
    let probeError: Error | null = null;
    let voiceRunning = true;
    const host: WorkbenchHost = {
      target: () => ({ platform: 'douyin', roomId: '123' }), roomOperation: () => ({ state: 'idle' }),
      liveState: () => 'idle', subscriptionMatches: () => false, roomRevision: () => 'r1',
      voiceSnapshot: () => ({ backend: 'yovoice', model: 'voxcpm2-q8', voice: 'test', referenceId: 'private', appliedVoiceId: 'voice' }),
      probeVoice: async () => { probeCount++; if (probeError) throw probeError; },
      applyVoice: () => {}, cancelSpeech: () => {}, endShow: () => {}, disconnectRoom: () => {}, detachRoom: () => {},
    };
    const services = {
      collectorInstanceId: 'collector1', voiceInstanceId: 'voice1',
      voiceService: () => voiceRunning ? { url: 'http://127.0.0.1:1', token: 'synthetic' } : null,
      start: async () => { voiceRunning = true; },
      assets: () => [],
      view: (id: string) => ({ id, state: id === 'voice' && !voiceRunning ? 'stopped' : 'running', version: 'fixture', accepting: true, reason: null, nextStep: null, startedAt: 1 }),
    };
    try {
      setYovoiceEndpoint('http://127.0.0.1:1', 'synthetic');
      const workbench = new Workbench({ dataDir: dir, packageDir: dir, host });
      Object.assign(workbench, { services });
      await workbench.checkRoom();
      expect((await workbench.checkVoice()).state).toBe('ready');
      expect(workbench.verifyStart().ok).toBe(true);
      // 语音证据过期：开始动作内重新检查（重新真实试音），成功后可开始
      const expire = (offsetSeconds: number) => {
        const spy = vi.spyOn(performance, 'now');
        spy.mockReturnValue(performance.now() + offsetSeconds * 1000);
        return spy;
      };
      let clock = expire(301);
      expect(workbench.verifyStart()).toMatchObject({ ok: false, code: 'voice_not_ready' });
      const blocked = workbench.verifyStart();
      expect(blocked.ok === false && blocked.error).toContain('过期');
      const refreshed = await workbench.refreshVoiceForStart();
      clock.mockRestore();
      expect(refreshed).toEqual({ ok: true });
      expect(probeCount).toBe(2);
      expect(workbench.verifyStart().ok).toBe(true);
      // 语音服务没跑时：refresh 先按需准备（只启动语音）再重新检查
      voiceRunning = false;
      clock = expire(602);
      const prepared = await workbench.refreshVoiceForStart();
      clock.mockRestore();
      expect(prepared).toEqual({ ok: true });
      expect(voiceRunning).toBe(true);
      expect(probeCount).toBe(3);
      // 合成失败原样报告，不盲目重试、不启动采集
      probeError = new Error('fixture');
      clock = expire(903);
      const failed = await workbench.refreshVoiceForStart();
      clock.mockRestore();
      expect(failed.ok).toBe(false);
      if (!failed.ok) expect(failed.error).toContain('fixture');
      expect(probeCount).toBe(4);
    } finally {
      setYovoiceEndpoint(null, null); rmSync(dir, { recursive: true, force: true });
    }
  });
  it('invalidates an in-flight room connection before tearing down the show', async () => {
    const dir = temp();
    const order: string[] = [];
    const host: WorkbenchHost = {
      target: () => ({ platform: 'douyin', roomId: '123' }), roomOperation: () => ({ state: 'idle' }),
      liveState: () => 'idle', subscriptionMatches: () => false, roomRevision: () => 'r1',
      voiceSnapshot: () => ({ backend: 'yovoice', model: 'voxcpm2-q8', voice: 'test', referenceId: null, appliedVoiceId: '' }),
      probeVoice: async () => {},
      applyVoice: () => {},
      cancelSpeech: async () => { order.push('cancel'); },
      endShow: () => { order.push('end'); },
      disconnectRoom: () => { order.push('disconnect'); },
      detachRoom: () => { order.push('detach'); },
    };
    try {
      const workbench = new Workbench({ dataDir: dir, packageDir: dir, host });
      await workbench.stopShow();
      // detach 先于 endShow/disconnect：在途连接先失效，晚结果不重新接管
      expect(order).toEqual(['detach', 'end', 'cancel', 'disconnect']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('starts only the exclusive collector for the danmaku connect and reports its failure', async () => {
    const dir = temp();
    const host: WorkbenchHost = {
      target: () => ({ platform: 'douyin', roomId: '123' }), roomOperation: () => ({ state: 'idle' }),
      liveState: () => 'idle', subscriptionMatches: () => false, roomRevision: () => 'r1',
      voiceSnapshot: () => ({ backend: 'yovoice', model: 'voxcpm2-q8', voice: '', referenceId: null, appliedVoiceId: '' }),
      probeVoice: async () => {}, applyVoice: () => {}, cancelSpeech: () => {}, endShow: () => {}, disconnectRoom: () => {}, detachRoom: () => {},
    };
    try {
      // 旧安装（没有安装件）：连接弹幕不能借共享采集
      const legacy = new Workbench({ dataDir: dir, packageDir: join(dir, 'source'), host });
      await expect(legacy.ensureCollector()).rejects.toThrow('还没有安装件');
      const workbench = new Workbench({ dataDir: dir, packageDir: dir, host });
      // 采集准备失败：带出原因，弹幕拒绝连接
      const calls: Array<string | undefined> = [];
      Object.assign(workbench, { services: {
        start: async (only?: string) => { calls.push(only); },
        view: (id: string) => ({ id, state: 'failed', version: null, accepting: false, reason: '缺少浏览器可执行文件', nextStep: null, startedAt: null }),
      } });
      await expect(workbench.ensureCollector()).rejects.toThrow('缺少浏览器可执行文件');
      expect(calls).toEqual(['collector']);
      // 在途启动合流：等待其结束后再补启动一次，成功即通过
      let state = 'starting';
      Object.assign(workbench, { services: {
        start: async () => { state = 'running'; },
        view: (id: string) => ({ id, state, version: null, accepting: state === 'running', reason: null, nextStep: null, startedAt: null }),
      } });
      await expect(workbench.ensureCollector()).resolves.toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('ends the Douyin show immediately without creating farewell speech or accepting late audio', async () => {
    const dir = temp();
    let release!: (value: { audio: Uint8Array; timeline: [] }) => void;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    const synthesize = vi.fn(() => new Promise<{ audio: Uint8Array; timeline: [] }>((resolve) => { release = resolve; started(); }));
    const push = vi.fn(async () => true);
    const show = new LiveShow({ push, synthesize }, { dataDir: dir, names: ['角色'] });
    const events: string[] = [];
    const unsubscribe = show.stage.subscribe((event) => { if (event.type === 'say') events.push(event.text); }, false);
    try {
      show.goLive('old');
      const pending = show.say('旧音频', 'talk', new AbortController().signal);
      await startedPromise;
      show.endLiveImmediately();
      expect(show.isOnAir).toBe(false);
      expect(show.isEnding).toBe(false);
      release({ audio: new Uint8Array([1]), timeline: [] });
      await pending;
      expect(events).toEqual([]);
      expect(synthesize).toHaveBeenCalledTimes(1);
      expect(push).not.toHaveBeenCalled();
    } finally { unsubscribe(); show.dispose(); rmSync(dir, { recursive: true, force: true }); }
  });
  it('does not accept a room observation before the subscription acknowledgement', () => {
    const source = new DouyinLiveSource('123', 'http://127.0.0.1:9876');
    const adapter = source as any;
    adapter.transportOpen = true;
    adapter.roomState({ roomId: '123', status: 'live' });
    expect(source.evidence()).toBeNull();
    adapter.receive({ type: '__connected', roomId: '123', room: { roomId: '123', status: 'connecting' } });
    expect(source.evidence()?.live).toBe(false);
    adapter.roomState({ roomId: '123', status: 'live' });
    expect(source.evidence()?.live).toBe(true);
    source.stop();
  });
  it('serializes reference uploads and holds the queue on an ambiguous response', async () => {
    let release!: (response: Response) => void;
    const fetcher = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve; }))
      .mockResolvedValueOnce(Response.json({ id: 'voice2', duration: 2 }));
    vi.stubGlobal('fetch', fetcher);
    const client = new YovoiceClient('http://127.0.0.1:1', 'synthetic');
    const first = client.uploadReferenceVoice('a', new Uint8Array([1]), new AbortController().signal);
    const second = client.uploadReferenceVoice('b', new Uint8Array([2]), new AbortController().signal);
    expect(fetcher).toHaveBeenCalledTimes(1);
    release(Response.json({ id: 'voice1', duration: 2 }));
    expect((await first).id).toBe('voice1');
    expect((await second).id).toBe('voice2');
    expect(fetcher).toHaveBeenCalledTimes(2);
    fetcher.mockRejectedValueOnce(new Error('ambiguous'));
    await expect(client.uploadReferenceVoice('c', new Uint8Array([3]), new AbortController().signal)).rejects.toThrow();
    expect(client.status().blocked).toBe(true);
    await expect(client.uploadReferenceVoice('d', new Uint8Array([4]), new AbortController().signal)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('holds the shared queue until the uploaded voice is committed locally', async () => {
    let failCommit!: (error: Error) => void;
    let committing = false;
    const fetcher = vi.fn().mockResolvedValue(Response.json({ id: 'voice1', duration: 2 }));
    vi.stubGlobal('fetch', fetcher);
    const client = new YovoiceClient('http://127.0.0.1:1', 'synthetic');
    const first = client.uploadReferenceVoice('a', new Uint8Array([1]), new AbortController().signal, () => {
      committing = true;
      return new Promise<void>((_, reject) => { failCommit = reject; });
    });
    await vi.waitFor(() => expect(committing).toBe(true));
    const next = client.uploadReferenceVoice('b', new Uint8Array([2]), new AbortController().signal);
    const firstRejected = expect(first).rejects.toThrow('write failed');
    const nextRejected = expect(next).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
    failCommit(new Error('write failed'));
    await firstRejected;
    await nextRejected;
    expect(client.status().blocked).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('does not claim full process cleanup while an owned descendant is still alive', async () => {
    const dir = temp(); const ready = join(dir, 'child.pid');
    const childCode = `process.on('SIGTERM', () => {}); require('fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => process.exit(0), 6000)`;
    const parentCode = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}, process.argv[1]], {stdio:'ignore'}); setTimeout(() => process.exit(0), 5000)`;
    const service = new OwnedServiceProcess(launcherEntry); let pid: number | null = null;
    try {
      service.start({ command: process.execPath, args: ['-e', parentCode, ready], cwd: dir, env: {}, observedRoots: [process.execPath] });
      for (let i = 0; i < 100 && !existsSync(ready); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      if (!existsSync(ready)) throw new Error('owned child did not start');
      pid = Number(readFileSync(ready, 'utf8'));
      const first = service.stop(100);
      expect(service.stop(100)).toBe(first);
      expect(await first).toBeNull();
      let alive = true; try { process.kill(pid, 0); } catch { alive = false; }
      expect(alive).toBe(true);
    } finally {
      if (pid !== null) {
        for (let i = 0; i < 350; i++) {
          try { process.kill(pid, 0); } catch { break; }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
      await service.stop(100); rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
  it('refuses to report cleanup while a detached descendant remains', async () => {
    const dir = temp(); const ready = join(dir, 'detached.pid');
    const childCode = `require('fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => process.exit(0), 6500)`;
    const parentCode = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}, process.argv[1]], {detached:true,stdio:'ignore'}).unref(); setTimeout(() => process.exit(0), 5000)`;
    const service = new OwnedServiceProcess(launcherEntry);
    let pid: number | null = null;
    try {
      service.start({ command: process.execPath, args: ['-e', parentCode, ready], cwd: dir, env: {}, observedRoots: [process.execPath] });
      for (let i = 0; i < 100 && !existsSync(ready); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      if (!existsSync(ready)) throw new Error('detached child did not start');
      pid = Number(readFileSync(ready, 'utf8'));
      expect(await service.stop(1000)).toBeNull();
      expect(() => process.kill(pid!, 0)).not.toThrow();
    } finally {
      await service.stop(1000);
      if (pid !== null) {
        let gone = false;
        for (let i = 0; i < 350; i++) {
          try { process.kill(pid, 0); } catch { gone = true; break; }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(gone).toBe(true);
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
});
