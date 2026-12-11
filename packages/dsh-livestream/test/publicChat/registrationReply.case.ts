/** FEAT-016 登记固定回复：显式授权模式、忙/冷却跳过、单条额度与协调器认领契约。 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PublicChatSendController } from '../../src/publicChat/controller';
import { FrozenPublicChatOperationJournal } from '../../src/publicChat/frozenJournal';
import { registerSourceEventMetadata } from '../../src/publicChat/eventRef';
import { registrationPolicy, renderRegistrationReply } from '../../src/publicChat/registrationPolicy';
import { registrationPolicyDigest, RegistrationReplyCoordinator } from '../../src/publicChat/registrationReplies';
import { makeFrozenTestGateway, FROZEN_TEST_DEPLOYMENT, successfulOperation } from './frozenTestGateway';
import { TEST_LIVE_EPOCH, TEST_ROOM_ID, waitFor } from './test-helpers';

const BOUNDS = { queueLimit: 10, queueWaitMs: 5_000, dispatchIntervalMs: 50, httpTimeoutMs: 1_000 };
const SESSION_DEPLOYMENT = { ...FROZEN_TEST_DEPLOYMENT, transportKind: 'session_http' as const };
const ownedDirectories: Array<{ cleanup(): void }> = [];

/** journal 目录必须在无符号链接成分的任务自有真实路径下创建（/var 会让 realpath 校验保守判 corrupt）。 */
function ownedJournal(): FrozenPublicChatOperationJournal {
  const root = process.env.DSH_REGISTRATION_TEST_ROOT;
  if (!root) throw new Error('DSH_REGISTRATION_TEST_ROOT（任务自有输出根）缺失');
  const directory = mkdtempSync(join(root, 'registration-reply-'));
  ownedDirectories.push({ cleanup: () => rmSync(directory, { recursive: true, force: true }) });
  return new FrozenPublicChatOperationJournal(directory);
}

afterEach(() => {
  for (const directory of ownedDirectories.splice(0)) directory.cleanup();
});

async function makeReadyController(options: { configured?: boolean; single?: boolean; dedicated?: boolean } = {}) {
  const { configured = true, single = false, dedicated = true } = options;
  const startedAt = Date.now() - 1000;
  const gateway = makeFrozenTestGateway(startedAt);
  gateway.state.capabilities = ['single-write-grant-v1', 'fixed-registration-link-v1'];
  const journal = ownedJournal();
  const senderState = { ...gateway.state, hold: false,
    capabilities: ['single-write-grant-v1', 'fixed-registration-link-v1'], qualification: null as unknown };
  const client = gateway.gateway as unknown as {
    frozenCapture: (captureId: string, nonce: string) => Promise<{ ok: true; value: { record: { qualification: unknown } } }>;
  };
  const originalCapture = client.frozenCapture.bind(client);
  client.frozenCapture = async (captureId: string, nonce: string) => {
    const result = await originalCapture(captureId, nonce);
    if (result.ok) senderState.qualification = result.value.record.qualification;
    return result;
  };
  const controller = new PublicChatSendController({ deployment: SESSION_DEPLOYMENT, gateway: gateway.gateway as unknown as SenderClient,
    journal, bounds: BOUNDS, currentSenderState: () => senderState as never });
  const registrationRevision = { value: 3 };
  controller.setRegistrationState(() => configured ? { digest: registrationPolicyDigest(), revision: registrationRevision.value } : null);
  const token = controller.advanceInputConnection();
  controller.setLiveEpoch(TEST_LIVE_EPOCH, startedAt);
  expect((await controller.refreshQualification()).ok).toBe(true);
  const authorizeInput = dedicated && configured
    ? { mode: 'registration' as const, settingsRevision: registrationRevision.value }
    : {};
  const authorized = single
    ? await controller.authorizeSingle(controller.singleTrialView().captureId ?? '', true, authorizeInput)
    : await controller.authorize(authorizeInput);
  expect(authorized.ok).toBe(true);
  return { controller, journal, gateway, senderState, startedAt, token, registrationRevision };
}

function claimedEvent(rawId: string, token: string, text: string): { event: object; rawId: string; rawType: string } {
  const event = { kind: 'chat', text };
  registerSourceEventMetadata(event, { rawId, rawType: 'WebcastChatMessage', rawFrameTsUntrusted: null,
    receivedAt: Date.now(), sourceConnectionToken: token, roomId: TEST_ROOM_ID, liveEpoch: TEST_LIVE_EPOCH });
  return { event, rawId, rawType: 'WebcastChatMessage' };
}

describe('explicit authorization modes', () => {
  it('keeps the legacy empty-parameter authorize ordinary even when registration is configured', async () => {
    // 反例回归：旧实现空参数授权会按当前配置注入登记摘要；现在空参数保持
    // 普通语义（grant 无登记摘要），登记提交在该 grant 上于占用前被拒。
    const ordinary = await makeReadyController({ configured: true, dedicated: false });
    const grant = ordinary.controller.currentFrozenGrant();
    expect(grant?.registrationPolicyDigest).toBeUndefined();
    expect(ordinary.controller.submitRegistration(claimedEvent('raw-ordinary', ordinary.token, '怎么报名？'), 'reg-ordinary').status)
      .toBe('rejected');
    const ordinarySingle = await makeReadyController({ configured: true, single: true, dedicated: false });
    expect(ordinarySingle.controller.currentFrozenGrant()?.registrationPolicyDigest).toBeUndefined();
    expect(ordinarySingle.controller.submitRegistration(claimedEvent('raw-ordinary-single', ordinarySingle.token, '怎么报名？'), 'reg-os').status)
      .toBe('rejected');
    expect(ordinarySingle.controller.singleTrialView().consumed).toBe(false);
  });

  it('requires the dedicated registration mode with a current settings revision', async () => {
    const pending = await makeReadyController({ configured: true, dedicated: false });
    for (const bad of [{ mode: 'registration' }, { mode: 'registration', settingsRevision: 0 },
      { mode: 'registration', settingsRevision: pending.registrationRevision.value + 5 }]) {
      expect((await pending.controller.authorize(bad as never)).ok).toBe(false);
    }
    const dedicated = await pending.controller.authorize({ mode: 'registration', settingsRevision: pending.registrationRevision.value });
    expect(dedicated.ok).toBe(true);
    expect(pending.controller.currentFrozenGrant()?.registrationPolicyDigest).toBe(registrationPolicyDigest());
    const unconfigured = await makeReadyController({ configured: false, dedicated: false });
    unconfigured.controller.setRegistrationState(() => null);
    expect((await unconfigured.controller.authorize({ mode: 'registration', settingsRevision: 3 })).reason)
      .toBe('registration-not-configured');
    expect((await unconfigured.controller.authorize({})).ok).toBe(true);
  });

  it('keeps in-flight registration authorization results on the original control when settings change', async () => {
    const ready = await makeReadyController({ configured: true, dedicated: false });
    const gateway = ready.gateway.gateway as unknown as {
      frozenAuthorize: (...args: unknown[]) => Promise<unknown>;
    };
    const originalAuthorize = gateway.frozenAuthorize.bind(gateway);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    gateway.frozenAuthorize = async (...args: unknown[]) => {
      await gate;
      return originalAuthorize(...args);
    };
    const pending = ready.controller.authorize({ mode: 'registration', settingsRevision: ready.registrationRevision.value });
    // 另一窗口推进设置代次：等待中的旧回执只能归原控制收尾，不发布升级授权。
    ready.registrationRevision.value += 1;
    ready.controller.setRegistrationState(() => ({ digest: registrationPolicyDigest(), revision: ready.registrationRevision.value }));
    release();
    expect((await pending).ok).toBe(false);
    // 已有普通授权保持不变；等待中的登记回执未发布为 active grant。
    expect(ready.controller.currentFrozenGrant()?.registrationPolicyDigest).toBeUndefined();
    expect(ready.controller.hold).toBe(true);
    const pendingControl = ready.controller.listFrozenControls().filter((control) => control.kind === 'authorize'
      && !control.adoptedInCurrentInstance).pop();
    expect(pendingControl?.historicalState).toBe('authorizing_unknown');
  });

  it('binds the single registration quota to the dedicated mode only', async () => {
    const { controller, gateway, token } = await makeReadyController({ single: true });
    gateway.setSend(async (request) => ({ ok: true, value: successfulOperation(request) }));
    expect(controller.submitRegistration(claimedEvent('raw-single', token, '怎么报名？'), 'reg-single').status).toBe('accepted');
    await waitFor(() => controller.frozenOperationView('reg-single')?.state === 'api_reported_success');
    expect(gateway.calls.sends.length).toBe(1);
    expect(controller.submitRegistration(claimedEvent('raw-single-2', token, '怎么报名？'), 'reg-single-2').status)
      .not.toBe('accepted');
    expect(controller.listFrozenOperations().length).toBe(1);
    expect(controller.singleTrialView().consumed).toBe(true);
  });
});

describe('registration dedicated submit boundaries', () => {
  it('keeps ordinary URL rejection and rejects the dedicated kind on generic submit', async () => {
    const { controller } = await makeReadyController();
    // 公开版策略无链接：用合成 URL 验证普通路径仍拒绝 URL 正文。
    const text = `${renderRegistrationReply()}https://example.invalid/registration`;
    expect((await controller.submit({ requestId: 'ordinary-1', sourceKey: null, text })).status).toBe('rejected');
    expect((await controller.submit({ requestId: 'ordinary-2', sourceKey: null, text: '大家好',
      contentKind: 'registration_link' })).status).toBe('rejected');
    expect(controller.listFrozenOperations()).toEqual([]);
  });

  it('rejects ordinary submissions on a dedicated grant before consuming the quota', async () => {
    const { controller, gateway, token } = await makeReadyController({ single: true });
    gateway.setSend(async (request) => ({ ok: true, value: successfulOperation(request) }));
    const ordinaryReply = await controller.submit({ requestId: 'ordinary-on-dedicated', sourceKey: null, text: '大家好',
      autoEvent: claimedEvent('raw-ordinary', token, '大家好') as never });
    expect(ordinaryReply.status).toBe('rejected');
    expect(controller.listFrozenOperations()).toEqual([]);
    expect(controller.submitRegistration(claimedEvent('raw-single', token, '怎么报名？'), 'reg-single').status).toBe('accepted');
    await waitFor(() => controller.frozenOperationView('reg-single')?.state === 'api_reported_success');
    expect(gateway.calls.sends.length).toBe(1);
    expect(controller.singleTrialView().consumed).toBe(true);
  });

  it('persists dispatching with the registration fields before the sender call and settles once', async () => {
    const { controller, journal, gateway, token } = await makeReadyController();
    const claim = claimedEvent('raw-1', token, '怎么报名？');
    const seen: Array<{ state: string | undefined; kind: string | undefined; started: boolean; text: string }> = [];
    gateway.setSend(async (request) => {
      const disk = JSON.parse(JSON.stringify(journal.records));
      const record = disk.find((item: { requestId: string }) => item.requestId === request.requestId);
      seen.push({ state: record?.state, kind: record?.contentKind, started: typeof record?.registrationDispatchStartedAtMs === 'number',
        text: request.text });
      expect(request.contentKind).toBe('registration_link');
      expect(request.autoEvent).toEqual({ rawId: 'raw-1', rawType: 'WebcastChatMessage' });
      return { ok: true, value: successfulOperation(request) };
    });
    expect(controller.submitRegistration(claim, 'reg-1').status).toBe('accepted');
    await waitFor(() => controller.frozenOperationView('reg-1')?.state === 'api_reported_success');
    expect(seen.length).toBeGreaterThanOrEqual(1);
    expect(seen[0]).toMatchObject({ state: 'dispatching', kind: 'registration_link', started: true, text: renderRegistrationReply() });
    expect(controller.listFrozenOperations().length).toBe(1);
    const view = controller.registrationView();
    expect(view.counts).toEqual({ attempts: 1, succeeded: 1, unknown: 0 });
    expect(view.cooldownRemainingMs).toBeGreaterThan(0);
    expect(view.last).toMatchObject({ requestId: 'reg-1', state: 'api_reported_success' });
    expect(controller.registrationDispatchInFlight()).toBe(false);
  });

  it('deduplicates the same event across request ids, content kinds and input generations', async () => {
    const { controller, gateway, token } = await makeReadyController();
    gateway.setSend(async (request) => ({ ok: true, value: successfulOperation(request) }));
    expect(controller.submitRegistration(claimedEvent('raw-dup', token, '我想报名，怎么填？'), 'reg-first').status).toBe('accepted');
    await waitFor(() => controller.frozenOperationView('reg-first')?.state === 'api_reported_success');
    const sendsAfterFirst = gateway.calls.sends.length;
    expect(controller.submitRegistration(claimedEvent('raw-dup', token, '我想报名，怎么填？'), 'reg-second').status).toBe('duplicate');
    // 普通↔登记对称：重连后普通授权下，同 rawId 的普通回复被登记记录去重。
    const ordinaryToken = controller.advanceInputConnection();
    controller.setLiveEpoch(TEST_LIVE_EPOCH, Date.now() - 500);
    await waitFor(() => !controller.hold);
    expect((await controller.refreshQualification()).ok).toBe(true);
    expect((await controller.authorize({})).ok).toBe(true);
    const ordinaryCross = await controller.submit({ requestId: 'ordinary-cross-gen', sourceKey: null, text: '收到',
      autoEvent: claimedEvent('raw-dup', ordinaryToken, '收到') as never });
    expect(ordinaryCross.status).toBe('duplicate');
    // 再重连并重新显式登记授权后，同 rawId 的登记提交仍被去重。
    const dedicatedToken = controller.advanceInputConnection();
    controller.setLiveEpoch(TEST_LIVE_EPOCH, Date.now() - 500);
    await waitFor(() => !controller.hold);
    expect((await controller.refreshQualification()).ok).toBe(true);
    expect((await controller.authorize({ mode: 'registration', settingsRevision: 3 })).ok).toBe(true);
    expect(controller.submitRegistration(claimedEvent('raw-dup', dedicatedToken, '我想报名，怎么填？'), 'reg-third').status).toBe('duplicate');
    expect(gateway.calls.sends.length).toBe(sendsAfterFirst);
    expect(controller.listFrozenOperations().length).toBe(1);
  });

  it('skips at arrival when busy and never dispatches after the window frees', async () => {
    const { controller, gateway, token } = await makeReadyController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    gateway.setSend(async (request) => {
      await gate;
      return { ok: true, value: successfulOperation(request) };
    });
    expect(controller.submitRegistration(claimedEvent('raw-cool', token, '报名入口再发一下'), 'reg-cool').status).toBe('accepted');
    // 派发中：busy 可观察（宿主保存仲裁依据），直到原请求收尾。
    expect(controller.registrationDispatchInFlight()).toBe(true);
    // 到达即跳过：只读探针给出原因；raw 之后到达也只保留原因，不延后补发。
    expect(controller.registrationDispatchProbe()).toMatchObject({ ready: false, reason: 'registration-busy' });
    // 登记专用授权下普通提交被拒（模式绑定，在占用前），无额外派发。
    const ordinary = await controller.submit({ requestId: 'ordinary-on-dedicated', sourceKey: null, text: '大家好' });
    expect(ordinary.status).toBe('rejected');
    expect((ordinary as { reason?: string }).reason).toBe('registration-grant-ordinary-use');
    release();
    await waitFor(() => controller.frozenOperationView('reg-cool')?.state === 'api_reported_success');
    expect(gateway.calls.sends.length).toBe(1);
    expect(controller.registrationCooldownRemainingMs()).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, BOUNDS.dispatchIntervalMs + 40));
    expect(controller.submitRegistration(claimedEvent('raw-cool-3', token, '怎么报名？'), 'reg-cool-3').reason).toBe('registration-cooldown');
    expect(controller.listFrozenOperations().length).toBe(1);
  });

  it('requires configured digest, matching grant and a real chat claim', async () => {
    const unconfigured = await makeReadyController({ configured: false, dedicated: false });
    expect(unconfigured.controller.submitRegistration(claimedEvent('raw-unconfigured', unconfigured.token, '怎么报名？'), 'reg-unconfigured').reason)
      .toBe('registration-not-configured');
    // 旧普通授权（无摘要）+ 当前已配置：派发前复核当前配置，摘要不匹配即拒绝。
    const mismatched = await makeReadyController({ configured: false, dedicated: false });
    mismatched.controller.setRegistrationState(() => ({ digest: registrationPolicyDigest(), revision: mismatched.registrationRevision.value }));
    expect(mismatched.controller.submitRegistration(claimedEvent('raw-mismatch', mismatched.token, '怎么报名？'), 'reg-mismatch').reason)
      .toBe('registration-grant-mismatch');
    const ready = await makeReadyController();
    expect(ready.controller.submitRegistration({ event: { text: '怎么报名？' }, rawId: 'raw-no-meta', rawType: 'WebcastChatMessage' }, 'reg-no-meta').reason)
      .toBe('unavailable:no-metadata');
    expect(ready.controller.submitRegistration({ event: { text: '怎么报名？' }, rawId: 'raw-gift', rawType: 'WebcastGiftMessage' }, 'reg-gift').reason)
      .toBe('registration-event-type');
  });
});

describe('registration reply coordinator', () => {
  type Submission = { claim: { rawId: string; rawType: string }; requestId: string };
  function coordinatorHarness(options: { enabled?: boolean; grantDigest?: boolean; probe?: { ready: true } | { ready: false; reason: string } } = {}) {
    const { enabled = true, grantDigest = true, probe = { ready: true as const } } = options;
    const grant = { grantId: 'grant-coord', roomId: TEST_ROOM_ID, liveEpoch: TEST_LIVE_EPOCH, authorizedAtMs: Date.now() - 1000,
      rawSourceSessionId: 'session-coord', rawSourceConnectionGeneration: 3,
      ...(grantDigest ? { registrationPolicyDigest: registrationPolicyDigest() } : {}) };
    const submissions: Submission[] = [];
    const sender = {
      input: { reference: (event: object) => ({ sourceEvent: event, rawId: 'raw-coord', rawType: 'WebcastChatMessage',
        grantId: grant.grantId, valid: () => true }) },
      controller: {
        currentFrozenGrant: () => grant,
        registrationDispatchProbe: () => probe,
        submitRegistration: (claim: { rawId: string; rawType: string }, requestId: string) => {
          submissions.push({ claim: { ...claim }, requestId });
          return { status: 'accepted' as const };
        },
      },
    };
    const coordinator = new RegistrationReplyCoordinator(sender, () => enabled);
    return { coordinator, submissions };
  }

  function observation(rawId: string, at = Date.now()): { rawId: string; rawType: string; grantId: string; roomId: string;
    liveEpoch: string; rawSourceSessionId: string; rawSourceConnectionGeneration: number; platformTsMs: number; receivedAt: number } {
    return { rawId, rawType: 'WebcastChatMessage', grantId: 'grant-coord', roomId: TEST_ROOM_ID, liveEpoch: TEST_LIVE_EPOCH,
      rawSourceSessionId: 'session-coord', rawSourceConnectionGeneration: 3, platformTsMs: at, receivedAt: at };
  }

  it('claims positive questions only under a same-version registration grant', () => {
    const { coordinator, submissions } = coordinatorHarness();
    const event = { kind: 'chat', text: '怎么报名？' };
    expect(coordinator.claimOriginal(event)).toBe(true);
    expect(coordinator.isClaimed('raw-coord')).toBe(true);
    coordinator.observed(observation('raw-coord'));
    expect(submissions.length).toBe(1);
    expect(submissions[0].claim).toMatchObject({ rawId: 'raw-coord', rawType: 'WebcastChatMessage' });
    expect(submissions[0].requestId).toMatch(/^reg:[0-9a-f]{64}$/);
    coordinator.observed(observation('raw-coord'));
    expect(submissions.length).toBe(1);
    // 普通授权（无登记摘要）：肯定问询不再被登记分支吞掉，仍可进入通用路径。
    const ordinary = coordinatorHarness({ grantDigest: false });
    expect(ordinary.coordinator.claimOriginal({ kind: 'chat', text: '怎么报名？' })).toBe(false);
    expect(ordinary.coordinator.isClaimed('raw-coord')).toBe(false);
  });

  it('skips at arrival with an observable reason and never dispatches late', () => {
    const { coordinator, submissions } = coordinatorHarness({ probe: { ready: false, reason: 'registration-busy' } });
    expect(coordinator.claimOriginal({ kind: 'chat', text: '怎么报名？' })).toBe(true);
    expect(coordinator.lastSkip()).toMatchObject({ reason: 'registration-busy' });
    // raw 稍后到达：到达时已跳过，不建待配对关联，不补发。
    coordinator.observed(observation('raw-coord'));
    expect(submissions.length).toBe(0);
    expect(coordinator.lastSkip()).toMatchObject({ reason: 'registration-busy' });
  });

  it('never claims negative, ambiguous or disabled inputs', () => {
    const harness = coordinatorHarness();
    for (const text of ['不用报名', '我已经登记了', '今天讲什么？', '链接？', '他说“怎么报名？”']) {
      expect(harness.coordinator.claimOriginal({ kind: 'chat', text })).toBe(false);
    }
    expect(harness.coordinator.isClaimed('raw-coord')).toBe(false);
    const disabled = coordinatorHarness({ enabled: false });
    expect(disabled.coordinator.claimOriginal({ kind: 'chat', text: '怎么报名？' })).toBe(false);
  });

  it('keeps the claim even when pairing never completes, and clears on invalidation', () => {
    const { coordinator } = coordinatorHarness();
    expect(coordinator.claimOriginal({ kind: 'chat', text: '怎么报名？' })).toBe(true);
    expect(coordinator.isClaimed('raw-coord')).toBe(true);
    coordinator.observed({ ...observation('raw-coord'), grantId: 'other-grant' });
    expect(coordinator.isClaimed('raw-coord')).toBe(true);
    coordinator.clear();
    expect(coordinator.isClaimed('raw-coord')).toBe(false);
    expect(coordinator.lastSkip()).toBeNull();
  });

  it('derives a stable policy digest equal to the frozen canonical hash', () => {
    expect(registrationPolicyDigest()).toBe('d6cff8937a98d976ac752feebb545f41e15784ed6c8f8f8dd03aad354a57c18d');
    expect(registrationPolicy.cooldownMs).toBe(60000);
  });
});
