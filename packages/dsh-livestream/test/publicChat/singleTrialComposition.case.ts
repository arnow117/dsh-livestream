import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HelperProcess } from '../../src/publicChat/helperLauncher';
import { PublicChatOwnerActions } from '../../src/publicChat/ownerActions';

function varint(input: bigint): number[] {
  const result: number[] = [];
  do {
    const next = Number(input & 127n);
    input >>= 7n;
    result.push(next | (input ? 128 : 0));
  } while (input);
  return result;
}
function payload(room: bigint, at: number): Uint8Array {
  const common = [0x18, ...varint(room), 0x20, ...varint(BigInt(at))];
  return Uint8Array.from([0x0a, ...varint(BigInt(common.length)), ...common, 0x1a, 2, 0x68, 0x69]);
}
async function until<T>(read: () => Promise<T>, test: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 8000;
  for (;;) {
    const value = await read();
    if (test(value)) return value;
    if (Date.now() > deadline) throw new Error('fixture condition timed out');
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

describe('single trial built sender and actual Go fixture', () => {
  it.each(['single', 'single-lost', 'single-bypass', 'single-new-window', 'continuous'] as const)('%s', async (mode) => {
    const binary = process.env.DSH_SESSION_FIXTURE_BINARY;
    const qr = process.env.DSH_QR_FIXTURE;
    const bundle = process.env.DSH_SENDER_FIXTURE_BUNDLE;
    const testRoot = process.env.DSH_HOME;
    if (!binary || !qr || !bundle || !testRoot) throw new Error('fixture paths required');
    const built = await import(/* @vite-ignore */ pathToFileURL(bundle).href) as any;
    const directory = mkdtempSync(join(testRoot, 'single-composition-'));
    const count = join(directory, 'chat-count.json');
    const deployment = { buildDigest:'a'.repeat(64), instanceId:'fixture-instance', accountRecordId:'fixture-account',
      expectedPrincipalUid:null as string | null, transportKind:'session_http' as const, roomId:'12345' };
    let helper: HelperProcess | null = null;
    let controller: any = null;
    let service: any = null;
    let bindCount = 0;
    let bypassStatus: string | null = null;
    let runtime: any;
    runtime = new built.FrozenSenderRuntime({ deployment, decodeRaw:built.decodeFixedRaw,
      onInvalidated: () => controller?.revokeGrant('sender-connection-change'),
      launch: async () => {
        const child = spawn(binary, ['-test.run=^TestSessionFixtureServer$', '-test.timeout=30s'], {
          cwd:directory, env:{ DSH_SESSION_FIXTURE:'1', DSH_QR_FIXTURE:qr, DSH_CHAT_COUNT_FILE:count,
            DSH_DROP_SYNTHETIC_RESPONSE:mode === 'single-lost' ? '1' : '0',
            DSH_SENDER_NONCE:runtime.processNonce, TMPDIR:process.env.TMPDIR ?? directory },
          stdio:['pipe','pipe','pipe'], shell:false,
        });
        helper = new HelperProcess(child, 1, () => {}, 'session_http');
        await helper.initialize();
        const original = helper.request.bind(helper);
        helper.request = async (...args) => {
          if (args[0] === 'bindGrant') bindCount++;
          const reply = await original(...args);
          if (mode === 'single-bypass' && args[0] === 'send') {
            const first = args[2] as Record<string, unknown>;
            const second = { ...first, requestId:'helper-bypass', sourceKey:'helper-bypass-source', requestHash:'e'.repeat(64) };
            const denied = await original('send', 'helper-bypass', second, () => true);
            bypassStatus = denied.status;
          }
          return reply;
        };
        console.info('owned-go-fixture', helper.pid);
        return helper;
      } });
    try {
      expect((await runtime.beginAuthenticationMaintenance({ manifestPath:'/fixture', manifestSha256:'a'.repeat(64),
        sourceDirectory:'/fixture', transportKind:'session_http', deploymentPath:'/fixture',
        deploymentSha256:'a'.repeat(64), dataDirectory:'/fixture' })).ok).toBe(true);
      expect(runtime.state().capabilities).toContain('single-write-grant-v1');
      expect((await runtime.sessionLoginStart()).ok).toBe(true);
      const login: any = await until(() => runtime.sessionLoginStatus(), (value: any) => value?.state === 'confirmation_required');
      expect((await runtime.sessionConfirm(login.bindingRef)).ok).toBe(true);
      expect(runtime.state().capabilities).toContain('single-write-grant-v1');
      service = new built.SenderService({ runtime, token:'fixture-token', deployment:{ schemaVersion:2,
        transportKind:'session_http', listenUrl:'http://127.0.0.1:0', token:'fixture-token', roomId:'12345',
        accountRecordId:'fixture-account', buildDigest:'a'.repeat(64), instanceId:'fixture-instance', dataDir:directory } });
      const origin = await service.start();
      console.info('owned-loopback-port', new URL(origin).port);
      const gateway = new built.SenderClient({ url:origin, token:'fixture-token',
        expected:{ buildDigest:'a'.repeat(64), instanceId:'fixture-instance', transportKind:'session_http' } });
      controller = new built.PublicChatSendController({ deployment, gateway,
        journal:new built.FrozenPublicChatOperationJournal(directory), bounds:{ dispatchIntervalMs:0 },
        currentSenderState:() => runtime.state() });
      const input = new built.PublicChatInputBinding(controller, runtime);
      input.setLive({ roomId:'12345', epoch:'synthetic-live', startedAtMs:Date.now()-1000 });
      input.inputStateChanged('connected','idle');
      const context = {};
      const observer = runtime.createRawEvidenceObserver('12345', { url:() => 'https://live.douyin.com/12345',
        context:() => context }, {});
      observer.socketCreated('socket','wss://webcast100-ws-web-lq.douyin.com/webcast/im/push/v2/?room_id=987654321');
      observer.rawMessage('socket',{ method:'WebcastChatMessage', msgId:'proof', payload:payload(987654321n,Date.now()) });
      const owner = new PublicChatOwnerActions(controller, () => true);
      expect((await owner.authorizeSingle({ operationId:'0'.repeat(32) })).ok).toBe(false);
      expect((await owner.qualify()).ok).toBe(true);
      const capture = owner.view().singleTrial.captureId;
      expect(capture).toMatch(/^[0-9a-f]{32}$/);
      if (mode === 'continuous') {
        expect((await owner.authorize()).ok).toBe(true);
      } else {
        const [first, duplicate] = await Promise.all([
          owner.authorizeSingle({ operationId:capture }), owner.authorizeSingle({ operationId:capture }),
        ]);
        expect(first.ok).toBe(true);
        expect(['authorizing','active']).toContain(duplicate.reason);
        expect(bindCount).toBe(1);
        expect((await owner.qualify()).ok).toBe(false);
        expect((await owner.authorize()).ok).toBe(false);
      }
      const [first, second] = await Promise.all([
        controller.submit({ requestId:'message-one', sourceKey:'source-one', text:'synthetic one' }),
        controller.submit({ requestId:'message-two', sourceKey:'source-two', text:'synthetic two' }),
      ]);
      expect(first.status).toBe('accepted');
      expect(second.status).toBe(mode === 'continuous' ? 'accepted' : 'rejected');
      const original: any = await until(() => Promise.resolve(controller.frozenOperationView('message-one')),
        (value: any) => value && !['queued','dispatching'].includes(value.state));
      expect(original.state).toBe(mode === 'single-lost' ? 'unknown' : 'api_reported_success');
      if (mode === 'single-bypass') expect(bypassStatus).toBe('unavailable');
      if (mode === 'continuous') await until(() => Promise.resolve(controller.frozenOperationView('message-two')),
        (value: any) => value?.state === 'api_reported_success');
      expect((await controller.submit({ requestId:'message-one', sourceKey:'source-one', text:'synthetic one' })).status).toBe('duplicate');
      if (mode !== 'continuous') {
        expect((await controller.submit({ requestId:'message-three', sourceKey:'source-three', text:'synthetic three' })).status).toBe('rejected');
        await owner.authorizeSingle({ operationId:capture });
        expect(bindCount).toBe(1);
      }
      if (mode === 'single-lost') {
        const restarted = new built.PublicChatSendController({ deployment, gateway,
          journal:new built.FrozenPublicChatOperationJournal(directory), currentSenderState:() => runtime.state() });
        expect(restarted.hold).toBe(true);
        expect(restarted.frozenOperationView('message-one')?.state).toBe('unknown');
        const old = new PublicChatOwnerActions(restarted, () => true);
        expect((await old.authorizeSingle({operationId:capture})).ok).toBe(false);
        expect(bindCount).toBe(1);
      }
      expect(JSON.parse(readFileSync(count, 'utf8'))).toEqual({ chatCount:mode === 'continuous' ? 2 : 1, valid:true });
      if (mode === 'single-new-window') {
        await until(() => Promise.resolve(controller.hold), (held) => !held);
        expect((await owner.qualify()).ok).toBe(true);
        const nextCapture=owner.view().singleTrial.captureId;
        expect(nextCapture).toBeTruthy();
        expect(nextCapture).not.toBe(capture);
        expect((await owner.authorizeSingle({operationId:nextCapture})).ok).toBe(true);
        const nextGrant=controller.currentFrozenGrant();
        expect((await owner.authorizeSingle({operationId:capture})).ok).toBe(false);
        expect(controller.currentFrozenGrant()?.grantId).toBe(nextGrant?.grantId);
        expect((await controller.submit({requestId:'next-window',sourceKey:'next-source',text:'synthetic next'})).status).toBe('accepted');
        await until(() => Promise.resolve(controller.frozenOperationView('next-window')),
          (value: any) => value?.state === 'api_reported_success');
        expect(JSON.parse(readFileSync(count,'utf8')).chatCount).toBe(2);
      }
    } finally {
      runtime.cancelAuthenticationMaintenance();
      if (helper) await (helper as HelperProcess).close();
      if (service) await service.close();
    }
  }, 30000);
});
