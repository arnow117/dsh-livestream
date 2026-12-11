/** FEAT-016 兼容性：journal schema4 可缺省字段、旧记录原形、旧软件 hold 与能力缺席。 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PublicChatSendController } from '../../src/publicChat/controller';
import { FrozenPublicChatOperationJournal } from '../../src/publicChat/frozenJournal';
import { validateFrozenProposal } from '../../src/publicChat/frozenGrant';
import { registerSourceEventMetadata } from '../../src/publicChat/eventRef';
import { registrationPolicyDigest } from '../../src/publicChat/registrationReplies';
import { makeFrozenTestGateway, FROZEN_TEST_DEPLOYMENT, successfulOperation } from './frozenTestGateway';
import { TEST_LIVE_EPOCH, TEST_ROOM_ID, waitFor } from './test-helpers';
import type { SenderClient } from '../../src/publicChat/senderClient';

const BOUNDS = { queueLimit: 10, queueWaitMs: 5_000, dispatchIntervalMs: 0, httpTimeoutMs: 1_000 };
const SESSION_DEPLOYMENT = { ...FROZEN_TEST_DEPLOYMENT, transportKind: 'session_http' as const };
const ownedDirectories: string[] = [];

afterEach(() => {
  for (const directory of ownedDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function ownedDirectory(): string {
  const root = process.env.DSH_REGISTRATION_TEST_ROOT;
  if (!root) throw new Error('DSH_REGISTRATION_TEST_ROOT（任务自有输出根）缺失');
  const directory = mkdtempSync(join(root, 'registration-compat-'));
  ownedDirectories.push(directory);
  return directory;
}

async function makeReadyController(journal: FrozenPublicChatOperationJournal) {
  const startedAt = Date.now() - 1000;
  const gateway = makeFrozenTestGateway(startedAt);
  gateway.state.capabilities = ['single-write-grant-v1', 'fixed-registration-link-v1'];
  const senderState = { ...gateway.state, hold: false, capabilities: ['fixed-registration-link-v1'] };
  const controller = new PublicChatSendController({ deployment: SESSION_DEPLOYMENT, gateway: gateway.gateway as unknown as SenderClient,
    journal, bounds: BOUNDS, currentSenderState: () => senderState as never });
  controller.setRegistrationState(() => ({ digest: registrationPolicyDigest(), revision: 3 }));
  const token = controller.advanceInputConnection();
  controller.setLiveEpoch(TEST_LIVE_EPOCH, startedAt);
  expect((await controller.refreshQualification()).ok).toBe(true);
  expect((await controller.authorize({})).ok).toBe(true);
  return { controller, gateway, token, startedAt };
}

/** 专用登记授权（普通 grant 撤销后重新核查并显式登记授权）。 */
async function reauthorizeDedicated(controller: PublicChatSendController, startedAt: number): Promise<void> {
  controller.revokeGrant('registration-settings-changed');
  controller.setLiveEpoch(TEST_LIVE_EPOCH, startedAt);
  await waitFor(() => !controller.hold);
  expect((await controller.refreshQualification()).ok).toBe(true);
  expect((await controller.authorize({ mode: 'registration', settingsRevision: 3 })).ok).toBe(true);
}

function registeredEvent(token: string): { event: object; rawId: string; rawType: string } {
  const event = { kind: 'chat', text: '怎么报名？' };
  registerSourceEventMetadata(event, { rawId: 'raw-compat', rawType: 'WebcastChatMessage', rawFrameTsUntrusted: null,
    receivedAt: Date.now(), sourceConnectionToken: token, roomId: TEST_ROOM_ID, liveEpoch: TEST_LIVE_EPOCH });
  return { event, rawId: 'raw-compat', rawType: 'WebcastChatMessage' };
}

describe('journal schema 4 optional registration fields', () => {
  it('keeps ordinary records byte-stable and preserves registration fields across reload', async () => {
    const directory = ownedDirectory();
    const journal = new FrozenPublicChatOperationJournal(directory);
    const { controller, gateway, token } = await makeReadyController(journal);
    gateway.setSend(async (request) => ({ ok: true, value: successfulOperation(request) }));
    expect((await controller.submit({ requestId: 'ordinary-compat', sourceKey: null, text: '大家好' })).status).toBe('accepted');
    await waitFor(() => controller.frozenOperationView('ordinary-compat')?.state === 'api_reported_success');
    const ordinaryBefore = structuredClone(controller.frozenOperationView('ordinary-compat'));
    // 撤销普通授权并显式登记授权（同一时间只允许一个 grant）。
    const startedAt = Date.now() - 1000;
    controller.revokeGrant('registration-settings-changed');
    controller.setLiveEpoch(TEST_LIVE_EPOCH, startedAt);
    await waitFor(() => !controller.hold);
    expect((await controller.refreshQualification()).ok).toBe(true);
    expect((await controller.authorize({ mode: 'registration', settingsRevision: 3 })).ok).toBe(true);
    expect(controller.submitRegistration(registeredEvent(token), 'reg-compat').status).toBe('accepted');
    await waitFor(() => controller.frozenOperationView('reg-compat') !== null);
    gateway.setSend(async (request) => ({ ok: true, value: successfulOperation(request) }));
    await waitFor(() => controller.frozenOperationView('reg-compat')?.state === 'api_reported_success');
    const registrationBefore = controller.frozenOperationView('reg-compat');
    expect(registrationBefore?.contentKind).toBe('registration_link');
    expect(typeof registrationBefore?.registrationDispatchStartedAtMs).toBe('number');
    // 重新加载：普通记录不带新字段，登记字段保留；重启后登记冷却仍按 wall 时间恢复。
    const reloaded = new FrozenPublicChatOperationJournal(directory);
    const ordinaryAfter = reloaded.records.find((record) => record.requestId === 'ordinary-compat');
    const registrationAfter = reloaded.records.find((record) => record.requestId === 'reg-compat');
    expect('contentKind' in (ordinaryAfter ?? {})).toBe(false);
    expect('registrationDispatchStartedAtMs' in (ordinaryAfter ?? {})).toBe(false);
    expect(ordinaryAfter?.requestHash).toBe(ordinaryBefore?.requestHash);
    expect(ordinaryAfter?.helperPayloadHash).toBe(ordinaryBefore?.helperPayloadHash);
    expect(registrationAfter?.contentKind).toBe('registration_link');
    expect(registrationAfter?.registrationDispatchStartedAtMs).toBe(registrationBefore?.registrationDispatchStartedAtMs);
    const restarted = new PublicChatSendController({ deployment: SESSION_DEPLOYMENT,
      gateway: makeFrozenTestGateway(Date.now() - 1000).gateway as unknown as SenderClient, journal: reloaded, bounds: BOUNDS });
    expect(restarted.registrationCooldownRemainingMs()).toBeGreaterThan(0);
  });

  it.each([
    ['wrong content kind', (record: Record<string, unknown>) => { record.contentKind = 'announcement'; }],
    ['dispatch time without kind', (record: Record<string, unknown>) => {
      record.registrationDispatchStartedAtMs = Date.now();
      delete record.contentKind;
    }],
    ['fake start on queued', (record: Record<string, unknown>) => {
      record.contentKind = 'registration_link';
      record.state = 'queued';
      record.executionEnded = false;
      record.writeAttempted = false;
      record.httpResponse = null;
    }],
    ['registration without original event', (record: Record<string, unknown>) => {
      record.contentKind = 'registration_link';
      record.autoEvent = null;
    }],
    ['unknown future field', (record: Record<string, unknown>) => { record.someFutureField = 1; }],
  ])('rejects %s and keeps the journal conservatively held', async (_name, mutate) => {
    const directory = ownedDirectory();
    const journal = new FrozenPublicChatOperationJournal(directory);
    const { controller, gateway, token, startedAt } = await makeReadyController(journal);
    // 专用登记授权（普通 grant 撤销后重新核查并显式登记授权）。
    controller.revokeGrant('registration-settings-changed');
    controller.setLiveEpoch(TEST_LIVE_EPOCH, startedAt);
    await waitFor(() => !controller.hold);
    const qual = await controller.refreshQualification();

    expect(qual.ok).toBe(true);
    const dedicated = await controller.authorize({ mode: 'registration', settingsRevision: 3 });
    if (!dedicated.ok) console.info('DEDICATED-DEBUG', dedicated.reason, JSON.stringify(controller.listFrozenControls().slice(-2)));
    expect(dedicated.ok).toBe(true);
    gateway.setSend(async (request) => ({ ok: true, value: successfulOperation(request) }));
    expect(controller.submitRegistration(registeredEvent(token), 'reg-shape').status).toBe('accepted');
    await waitFor(() => controller.frozenOperationView('reg-shape')?.state === 'api_reported_success');
    const disk = JSON.parse(readFileSync(join(directory, 'public-chat-operations.json'), 'utf8')) as { records: Array<Record<string, unknown>> };
    const record = disk.records.find((item) => item.requestId === 'reg-shape')!;
    mutate(record);
    writeFileSync(join(directory, 'public-chat-operations.json'), JSON.stringify(disk), { mode: 0o600 });
    const reloaded = new FrozenPublicChatOperationJournal(directory);
    expect(reloaded.corrupt).toBe(true);
    const restarted = new PublicChatSendController({ deployment: SESSION_DEPLOYMENT,
      gateway: makeFrozenTestGateway(Date.now() - 1000).gateway as unknown as SenderClient, journal: reloaded, bounds: BOUNDS });
    expect(restarted.hold).toBe(true);
    expect((await restarted.submit({ requestId: 'after-corrupt', sourceKey: null, text: '大家好' })).status).toBe('rejected');
  });
});

describe('grant proposal digest compatibility', () => {
  const baseProposal = {
    version: 'dsh-public-chat-v1', transportKind: 'session_http', buildDigest: 'ab'.repeat(32),
    instanceId: 'instance-under-test', senderProcessNonce: 'nonce-1',
    senderConnectionGeneration: 1, authorizationId: 'auth-1', captureId: 'capture-1',
    qualificationDigest: 'cd'.repeat(32), qualificationRevision: 1, identityEpoch: 1,
    accountRecordId: 'account-1', principalUid: '4400889900112233445', roomId: TEST_ROOM_ID,
    platformRoomId: '202', helperProcessNonce: 'helper-1', authContextId: 'context-1',
    authContextRevision: 1, materialDigest: 'ef'.repeat(32), rawSourceSessionId: 'session-1',
    rawSourceConnectionGeneration: 1, rawBrowserContextId: 'browser-1', roomBindingProofDigest: '12'.repeat(32),
    inputConnectionGeneration: 1, liveEpoch: TEST_LIVE_EPOCH, liveEpochStartedAtMs: Date.now() - 1000,
  };

  it('accepts legacy proposals without the field and strict shapes with it', () => {
    expect(validateFrozenProposal(baseProposal)).toBe(true);
    expect(validateFrozenProposal({ ...baseProposal, registrationPolicyDigest: registrationPolicyDigest() })).toBe(true);
    expect(validateFrozenProposal({ ...baseProposal, registrationPolicyDigest: 'nothex' })).toBe(false);
    expect(validateFrozenProposal({ ...baseProposal, registrationPolicyDigest: registrationPolicyDigest(), transportKind: 'frozen_http' })).toBe(false);
    expect(validateFrozenProposal({ ...baseProposal, futureField: 1 })).toBe(false);
  });
});
