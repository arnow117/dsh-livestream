/**
 * FEAT-016 组合验证：sender 运行时的登记专用发送契约，以及经真实 Go 测试
 * fixture 的 source→登记路由→Controller/Sender/Go loopback 单条固定回复。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

// Exercise a configured policy only in this composition; the public policy is tested separately.
vi.mock('../../src/publicChat/httpHelper/registration_policy.json', async () => ({
  default: process.env.DSH_PRIVATE_TRIAL_POLICY_FILE
    ? JSON.parse((await import('node:fs')).readFileSync(process.env.DSH_PRIVATE_TRIAL_POLICY_FILE, 'utf8'))
    : (await import('./fixtures/registration-policy.json')).default,
}));
import { PublicChatSendController } from '../../src/publicChat/controller';
import { FrozenPublicChatOperationJournal } from '../../src/publicChat/frozenJournal';
import { PublicChatInputBinding } from '../../src/publicChat/inputBinding';
import { SenderClient } from '../../src/publicChat/senderClient';
import { SenderService } from '../../src/publicChat/senderService';
import { FrozenSenderRuntime, type RawObservation } from '../../src/publicChat/frozenSenderRuntime';
import { HelperProcess } from '../../src/publicChat/helperLauncher';
import { registrationPolicy, renderRegistrationReply } from '../../src/publicChat/registrationPolicy';
import { registrationPolicyDigest, RegistrationReplyCoordinator } from '../../src/publicChat/registrationReplies';
import type { FrozenGrantProposal, FrozenGrantSnapshot } from '../../src/publicChat/frozenGrant';
import { TEST_ACCOUNT_RECORD_ID, TEST_BUILD_DIGEST, TEST_INSTANCE_ID, TEST_LIVE_EPOCH,
  TEST_PRINCIPAL_UID, TEST_ROOM_ID } from './test-helpers';

const REGISTRATION_DEPLOYMENT = { buildDigest: TEST_BUILD_DIGEST, instanceId: TEST_INSTANCE_ID,
  accountRecordId: TEST_ACCOUNT_RECORD_ID, expectedPrincipalUid: TEST_PRINCIPAL_UID,
  transportKind: 'session_http' as const, roomId: TEST_ROOM_ID };

function varint(input: bigint): number[] {
  const bytes: number[] = [];
  let value = input;
  do {
    const low = Number(value & 127n);
    value >>= 7n;
    bytes.push(low | (value ? 128 : 0));
  } while (value);
  return bytes;
}

function chatPayload(room: bigint, when: number, content = 'hi'): Uint8Array {
  const common = [0x18, ...varint(room), 0x20, ...varint(BigInt(when))];
  const text = Array.from(new TextEncoder().encode(content));
  return Uint8Array.from([0x0a, ...varint(BigInt(common.length)), ...common,
    0x1a, ...varint(BigInt(text.length)), ...text]);
}

async function until(get: () => string | undefined | null | Promise<string | undefined | null>,
  accept: (value: string | undefined | null) => boolean, limitMs = 8000): Promise<void> {
  const end = Date.now() + limitMs;
  for (;;) {
    if (accept(await get())) return;
    if (Date.now() > end) throw new Error('fixture condition timed out');
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

/** 只到 sender 运行时的契约层：不涉及 OS/TLS 组合。 */
describe('registration sender runtime contract', () => {
  async function registrationRuntime(contentFor?: (msgId: string) => string | undefined) {
    let hook: ((observation: RawObservation) => void) = () => {};
    const runtime = new FrozenSenderRuntime({ deployment: { ...REGISTRATION_DEPLOYMENT },
      decodeRaw: (message: { msgId: string }) => ({
        common: { roomId: 202n, createTime: Date.now() },
        content: contentFor?.(message.msgId) ?? '怎么报名？',
      }),
      onRawObserved: (observation) => hook(observation),
      launch: async () => {
        const { makeFrozenTestHelper } = await import('./frozenTestHelper');
        const { helper, calls } = makeFrozenTestHelper(TEST_PRINCIPAL_UID);
        void calls;
        const baseIdentity = { helperNonce: 'helper', authContextId: 'context', authContextRevision: 1, materialDigest: 'c'.repeat(64) };
        Object.defineProperty(helper, 'identity', { get: () => ({ ...baseIdentity, registrationPolicyDigest: registrationPolicyDigest() }) });
        return helper as HelperProcess;
      } });
    expect((await runtime.beginAuthenticationMaintenance({ manifestPath: '/fixture', manifestSha256: 'a'.repeat(64),
      sourceDirectory: '/fixture', transportKind: 'session_http', deploymentPath: '/fixture', deploymentSha256: 'a'.repeat(64),
      dataDirectory: '/fixture' })).ok).toBe(true);
    const startedAtMs = Date.now() - 1000;
    runtime.setInputAndLive(1, TEST_LIVE_EPOCH, startedAtMs);
    const pageContext = {};
    const observer = runtime.createRawEvidenceObserver(TEST_ROOM_ID, { url: () => `https://live.douyin.com/${TEST_ROOM_ID}`,
      context: () => pageContext }, {});
    observer.socketCreated('socket', 'wss://webcast100-ws-web-lq.douyin.com/webcast/im/push/v2/?room_id=202');
    expect(runtime.state().capabilities).toContain('fixed-registration-link-v1');
    // 房间证明绑定需要一次真实 raw；授权后的新 raw 才能作为发送证明。
    observer.rawMessage('socket', { method: 'WebcastChatMessage', msgId: 'setup-proof', payload: chatPayload(987654321n, Date.now()) });
    expect(await runtime.captureQualification('capture-reg', runtime.processNonce)).not.toBeNull();
    const qualification = runtime.state().qualification!;
    const proof = runtime.state().raw!.proof!;
    const identity = runtime.state().helper!;
    const target: FrozenGrantProposal = { version: 'dsh-public-chat-v1', transportKind: 'session_http',
      buildDigest: REGISTRATION_DEPLOYMENT.buildDigest, instanceId: REGISTRATION_DEPLOYMENT.instanceId,
      senderProcessNonce: runtime.processNonce, senderConnectionGeneration: runtime.state().senderConnectionGeneration,
      authorizationId: 'authorization-registration-1', captureId: 'capture-reg',
      qualificationDigest: qualification.qualificationDigest, qualificationRevision: qualification.qualificationRevision,
      identityEpoch: qualification.identityEpoch, accountRecordId: TEST_ACCOUNT_RECORD_ID, principalUid: TEST_PRINCIPAL_UID,
      roomId: TEST_ROOM_ID, platformRoomId: proof.platformRoomId, helperProcessNonce: identity.helperNonce,
      authContextId: identity.authContextId, authContextRevision: identity.authContextRevision,
      materialDigest: identity.materialDigest, rawSourceSessionId: runtime.state().raw!.sessionId,
      rawSourceConnectionGeneration: runtime.state().raw!.generation, rawBrowserContextId: runtime.state().raw!.contextId,
      roomBindingProofDigest: proof.digest, inputConnectionGeneration: 1, liveEpoch: TEST_LIVE_EPOCH,
      liveEpochStartedAtMs: startedAtMs, registrationPolicyDigest: registrationPolicyDigest() };
    const authorized = await runtime.authorizeGrant({ authorizationId: target.authorizationId,
      expectedSenderProcessNonce: runtime.processNonce, qualificationToken: qualification.qualificationToken,
      localRevision: 'revision-registration-1', target });
    expect(authorized.registered).toBe(true);
    const grant = (authorized as { registered: true; record: { state: string; grant?: FrozenGrantSnapshot } }).record.grant;
    expect(grant?.registrationPolicyDigest).toBe(registrationPolicyDigest());
    return { runtime, observer, grant: grant! };
  }

  it('accepts exactly the fixed reply under a matching digest and proof note', async () => {
    const { runtime, observer, grant } = await registrationRuntime(
      (msgId) => msgId === 'raw-negative' ? '不用报名' : undefined);
    const text = renderRegistrationReply();
    // sender 侧对固定解码 raw 文本用同一分类器：否定文本的 raw 不构成证明。
    observer.rawMessage('socket', { method: 'WebcastChatMessage', msgId: 'raw-negative', payload: chatPayload(987654321n, Date.now(), '不用报名') });
    expect(await runtime.send({ requestId: 'reg-unproven', sourceKey: 'registration-source-unproven', grant, text,
      autoEvent: { rawId: 'raw-negative', rawType: 'WebcastChatMessage' }, contentKind: 'registration_link' })).toBeNull();
    // 肯定文本 raw：分类结论在捕获时保存（仅分类/摘要，不存文本），发送成功一次。
    observer.rawMessage('socket', { method: 'WebcastChatMessage', msgId: 'raw-proof', payload: chatPayload(987654321n, Date.now(), '怎么报名？') });
    // 非固定正文一律拒绝（含只有链接或附加文字的变体）。
    for (const altered of [`${text} `, `链接：${registrationPolicy.shareUrl}`, registrationPolicy.shareUrl]) {
      expect(await runtime.send({ requestId: `reg-altered`, sourceKey: 'registration-source-altered', grant,
        text: altered, autoEvent: { rawId: 'raw-proof', rawType: 'WebcastChatMessage' }, contentKind: 'registration_link' })).toBeNull();
    }
    const sent = await runtime.send({ requestId: 'reg-ok', sourceKey: 'registration-source-ok', grant, text,
      autoEvent: { rawId: 'raw-proof', rawType: 'WebcastChatMessage' }, contentKind: 'registration_link' });
    if (!sent) console.info('SENT-DEBUG', JSON.stringify({ state: runtime.state(), ops: runtime.operation('reg-ok') }));
    expect(sent?.state).toBe('api_reported_success');
    runtime.cancelAuthenticationMaintenance();
  });

  it('rejects the dedicated kind without a digest grant, and URLs on the ordinary branch', async () => {
    const { runtime, observer, grant } = await registrationRuntime();
    observer.rawMessage('socket', { method: 'WebcastChatMessage', msgId: 'raw-mismatch', payload: chatPayload(987654321n, Date.now(), '怎么报名？') });
    const digestless = { ...grant } as FrozenGrantSnapshot;
    delete (digestless as Partial<FrozenGrantSnapshot>).registrationPolicyDigest;
    expect(await runtime.send({ requestId: 'reg-digestless', sourceKey: 'registration-source-digestless', grant: digestless,
      text: renderRegistrationReply(), autoEvent: { rawId: 'raw-mismatch', rawType: 'WebcastChatMessage' },
      contentKind: 'registration_link' })).toBeNull();
    // 普通文字仍走旧校验：URL 正文在普通分支被拒绝（公开版策略无链接，用合成 URL）。
    expect(await runtime.send({ requestId: 'ordinary-url', sourceKey: 'ordinary-source-url', grant,
      text: `${renderRegistrationReply()}https://example.invalid/registration`, autoEvent: null })).toBeNull();
    runtime.cancelAuthenticationMaintenance();
  });
});

/** 经真实 Go 测试 fixture 的完整纵向：合成可信事件只产生一条固定 chat。 */
describe('registration composition with Go test fixture', () => {
  it('delivers one fixed reply for a positive question and skips the rest', async () => {
    const binary = process.env.DSH_REGISTRATION_SESSION_FIXTURE_BINARY;
    const qr = process.env.DSH_QR_FIXTURE;
    const bundle = process.env.DSH_SENDER_FIXTURE_BUNDLE;
    const testRoot = process.env.DSH_HOME;
    if (!binary || !qr || !bundle || !testRoot) throw new Error('task-owned fixture paths required');
    const privateDeployment = process.env.DSH_PRIVATE_TRIAL_BUILD_DEPLOYMENT;
    const privateLoader = process.env.DSH_PRIVATE_TRIAL_LOADER;
    const loaded = privateDeployment && privateLoader
      ? await (await import(/* @vite-ignore */ pathToFileURL(privateLoader).href)).loadVerifiedSender(privateDeployment)
      : await import(/* @vite-ignore */ pathToFileURL(bundle).href);
    const { decodeFixedRaw } = loaded as { decodeFixedRaw: (message: unknown) => any };
    const Runtime = (privateDeployment ? loaded.FrozenSenderRuntime : FrozenSenderRuntime) as typeof FrozenSenderRuntime;
    const Service = (privateDeployment ? loaded.SenderService : SenderService) as typeof SenderService;
    const directory = mkdtempSync(join(testRoot, 'registration-composition-'));
    const countPath = join(directory, 'chat-count.json');
    const deployment = { ...REGISTRATION_DEPLOYMENT, roomId: '12345', buildDigest: privateDeployment ? loaded.buildDigest : 'a'.repeat(64), instanceId: 'fixture-instance',
      accountRecordId: 'fixture-account', expectedPrincipalUid: null as string | null };
    let coordinator: RegistrationReplyCoordinator | null = null;
    let runtime!: FrozenSenderRuntime;
    runtime = new Runtime({ deployment, ...(privateDeployment ? {} : { decodeRaw: decodeFixedRaw }),
      onInvalidated: () => {},
      onRawObserved: (observation) => coordinator?.observed(observation),
      launch: async () => {
        let deploymentFd: number | undefined;
        if (privateDeployment) {
          const file = join(directory, 'synthetic-helper-deployment.json');
          writeFileSync(file, JSON.stringify({ schemaVersion: 2, transportKind: 'session_http', buildDigest: deployment.buildDigest,
            instanceId: deployment.instanceId, senderProcessNonce: runtime.processNonce, accountRecordId: deployment.accountRecordId,
            roomId: deployment.roomId, authContextRevision: 1 }), { flag: 'wx', mode: 0o600 });
          deploymentFd = openSync(file, 'r');
        }
        const child = spawn(binary, ['-test.run=^TestSessionFixtureServer$', '-test.timeout=30s'], {
          cwd: directory, env: { DSH_SESSION_FIXTURE: '1', DSH_QR_FIXTURE: qr, DSH_CHAT_COUNT_FILE: countPath,
            DSH_DROP_SYNTHETIC_RESPONSE: '0', ...(privateDeployment ? {} : { DSH_SENDER_NONCE: runtime.processNonce }), TMPDIR: process.env.TMPDIR ?? directory },
          stdio: privateDeployment ? ['pipe', 'pipe', 'pipe', 'ignore', deploymentFd!] : ['pipe', 'pipe', 'pipe'], shell: false });
        if (deploymentFd !== undefined) closeSync(deploymentFd);
        const helper = new HelperProcess(child, 1, () => {}, 'session_http');
        await helper.initialize();
        expect(helper.identity.registrationPolicyDigest).toBe(registrationPolicyDigest());
        return helper;
      } } as ConstructorParameters<typeof FrozenSenderRuntime>[0]);
    let service: SenderService | null = null;
    try {
      expect((await runtime.beginAuthenticationMaintenance({ manifestPath: '/fixture', manifestSha256: 'a'.repeat(64),
        sourceDirectory: '/fixture', transportKind: 'session_http', deploymentPath: '/fixture', deploymentSha256: 'a'.repeat(64),
        dataDirectory: '/fixture' })).ok).toBe(true);
      expect((await runtime.sessionLoginStart()).ok).toBe(true);
      await until(async () => (await runtime.sessionLoginStatus())?.state ?? null, (state) => state === 'confirmation_required');
      const waiting = await runtime.sessionLoginStatus();
      expect((await runtime.sessionConfirm(waiting!.bindingRef!)).ok).toBe(true);
      service = new Service({ runtime, token: 'fixture-token', deployment: { schemaVersion: 2, transportKind: 'session_http',
        listenUrl: 'http://127.0.0.1:0', token: 'fixture-token', roomId: '12345', accountRecordId: 'fixture-account',
        buildDigest: deployment.buildDigest, instanceId: 'fixture-instance', dataDir: directory } });
      const origin = await service.start();
      const gateway = new SenderClient({ url: origin, token: 'fixture-token',
        expected: { buildDigest: deployment.buildDigest, instanceId: 'fixture-instance', transportKind: 'session_http' } });
      const journal = new FrozenPublicChatOperationJournal(directory);
      const controller = new PublicChatSendController({ deployment, gateway, journal, bounds: { dispatchIntervalMs: 0 },
        currentSenderState: () => runtime.state() });
      controller.setRegistrationState(() => ({ digest: registrationPolicyDigest(), revision: 1 }));
      const input = new PublicChatInputBinding(controller, runtime);
      input.setLive({ roomId: '12345', epoch: 'synthetic-live', startedAtMs: Date.now() - 1000 });
      input.inputStateChanged('connected', 'idle');
      const pageContext = {};
      const observer = runtime.createRawEvidenceObserver('12345', { url: () => 'https://live.douyin.com/12345',
        context: () => pageContext }, {});
      observer.socketCreated('socket', 'wss://webcast100-ws-web-lq.douyin.com/webcast/im/push/v2/?room_id=987654321');
      // 房间绑定证明需要一次真实 raw 激活；资格核查与授权都依赖它。
      observer.rawMessage('socket', { method: 'WebcastChatMessage', msgId: 'setup-proof', payload: chatPayload(987654321n, Date.now()) });
      expect((await controller.refreshQualification()).ok).toBe(true);
      // 反例（真实链路）：旧空参数授权在配置开启时仍保持普通语义——grant 无登记
      // 摘要，登记提交在该 grant 上被拒，不作为登记回复发送。
      const ordinaryAuthorization = privateDeployment
        ? await controller.authorizeSingle(controller.singleTrialView().captureId!, true, {})
        : await controller.authorize({});
      expect(ordinaryAuthorization.ok).toBe(true);
      const ordinaryGrant = controller.currentFrozenGrant() as FrozenGrantSnapshot | null;
      expect(ordinaryGrant?.registrationPolicyDigest).toBeUndefined();
      expect(controller.submitRegistration({ event: { kind: 'chat', text: '怎么报名？' },
        rawId: 'raw-reg-0', rawType: 'WebcastChatMessage' }, 'reg-ordinary-counterexample').status).toBe('rejected');
      // 撤销普通授权后重新核查并显式登记授权（helper 同一时间只允许一个 grant）。
      controller.revokeGrant('registration-settings-changed');
      await until(() => controller.hold ? null : 'ready', (state) => state === 'ready');
      expect((await controller.refreshQualification()).ok).toBe(true);
      const registrationAuthorization = privateDeployment
        ? await controller.authorizeSingle(controller.singleTrialView().captureId!, true, { mode: 'registration', settingsRevision: 1 })
        : await controller.authorize({ mode: 'registration', settingsRevision: 1 });
      expect(registrationAuthorization.ok).toBe(true);
      expect((controller.currentFrozenGrant() as FrozenGrantSnapshot | null)?.registrationPolicyDigest)
        .toBe(registrationPolicyDigest());
      coordinator = new RegistrationReplyCoordinator({ input, controller }, () => true);
      // raw 先于原事件到达：短期保留，配对在认领后完成。
      observer.rawMessage('socket', { method: 'WebcastChatMessage', msgId: 'raw-reg-1', payload: chatPayload(987654321n, Date.now(), '怎么报名？') });
      const question = { kind: 'chat', text: '怎么报名？' };
      expect(input.bindOriginal(question, { rawId: 'raw-reg-1', rawType: 'WebcastChatMessage', roomId: '12345',
        frameTimeUntrusted: 0, receivedAt: Date.now() })).toBe(true);
      expect(coordinator.claimOriginal(question)).toBe(true);
      const firstRequestId = `reg:${createHash('sha256').update(JSON.stringify(['synthetic-live',
        'WebcastChatMessage', 'raw-reg-1'])).digest('hex')}`;
      await until(() => controller.frozenOperationView(firstRequestId)?.state, (state) => !!state && state !== 'dispatching');
      expect(controller.frozenOperationView(firstRequestId)?.state).toBe('api_reported_success');
      expect(JSON.parse(readFileSync(countPath, 'utf8'))).toEqual({ chatCount: 1, valid: true });
      // 冷却内第二个问询：直接跳过，计数不变。
      const secondQuestion = { kind: 'chat', text: '我想登记，链接在哪？' };
      const secondBound = input.bindOriginal(secondQuestion, { rawId: 'raw-reg-2', rawType: 'WebcastChatMessage', roomId: '12345',
        frameTimeUntrusted: 0, receivedAt: Date.now() });
      // A dedicated single-use grant is exhausted after the first send.
      expect(secondBound).toBe(!privateDeployment);
      if (secondBound) expect(coordinator.claimOriginal(secondQuestion)).toBe(true);
      observer.rawMessage('socket', { method: 'WebcastChatMessage', msgId: 'raw-reg-2', payload: chatPayload(987654321n, Date.now(), '我想登记，链接在哪？') });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(controller.registrationCooldownRemainingMs()).toBeGreaterThan(0);
      expect(JSON.parse(readFileSync(countPath, 'utf8'))).toEqual({ chatCount: 1, valid: true });
      expect(controller.listFrozenOperations().length).toBe(1);
    } finally {
      runtime.cancelAuthenticationMaintenance();
      if (service) await service.close();
    }
  }, 30000);
});
