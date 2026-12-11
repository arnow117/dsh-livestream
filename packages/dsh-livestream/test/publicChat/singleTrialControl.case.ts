import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FrozenControllerCore } from '../../src/publicChat/frozenController';
import { FrozenPublicChatOperationJournal } from '../../src/publicChat/frozenJournal';
import { controlPayloadHash } from '../../src/publicChat/grantAuthority';

function fixture(capability = true) {
  const now = Date.now();
  const dir = mkdtempSync(join(process.env.DSH_HOME!, 'single-control-'));
  const journal = new FrozenPublicChatOperationJournal(dir);
  const deployment = { buildDigest:'a'.repeat(64), instanceId:'instance', accountRecordId:'account',
    expectedPrincipalUid:'42', transportKind:'session_http' as const, roomId:'101' };
  const helper = { helperNonce:'helper', authContextId:'context', authContextRevision:2, materialDigest:'b'.repeat(64) };
  const raw = { sessionId:'raw', generation:1, contextId:'browser',
    proof:{ webRoomId:'101', platformRoomId:'202', liveEpoch:'live', digest:'c'.repeat(64) } };
  const state = { buildDigest:deployment.buildDigest, instanceId:'instance', processNonce:'sender',
    senderConnectionGeneration:1, helper, raw, hold:false, qualification:null as any, activeAuthorizationId:null as string | null,
    capabilities:capability ? ['single-write-grant-v1'] : [] };
  let resolveAuthorize!: (value: any) => void;
  const gateway = {
    frozenState:vi.fn(async () => ({ ok:true, value:structuredClone(state) })),
    frozenCapture:vi.fn(async (id: string) => {
      const qualification={ captureId:id, qualificationToken:'token', qualificationDigest:'d'.repeat(64),
        qualificationRevision:1, identityEpoch:1, principalUid:'42', capturedAtMs:now };
      state.qualification=qualification;
      return { ok:true, value:structuredClone({ senderConnectionGeneration:1, helper, raw, record:{ state:'qualified', qualification } }) };
    }),
    frozenAuthorize:vi.fn(() => new Promise((resolve) => { resolveAuthorize = resolve; })),
    frozenSend:vi.fn(),
    frozenRevoke:vi.fn(async (request: any) => {
      const targetId=request.target.kind === 'capture' ? request.target.captureId : request.target.authorizationId;
      const grantId=request.target.grantId ?? request.target.snapshot?.grantId;
      const helperPayload={id:request.revokeId,helperNonce:'helper',kind:request.target.kind,targetId,
        ...(grantId ? {grantId} : {})};
      return { ok:true, value:{ kind:'revoke', id:request.revokeId, state:'revoked',
        payloadHash:controlPayloadHash(request), helperPayloadHash:controlPayloadHash(helperPayload),
        senderProcessNonce:request.expectedSenderProcessNonce, target:request.target } };
    }),
  };
  const core = new FrozenControllerCore({ deployment, gateway:gateway as any, journal,
    currentSenderState:() => state as any, clock:{ wall:() => now, monotonic:() => now } });
  core.setLiveEpoch('live', now-1000);
  return { core, gateway, journal, deployment, state, dir, resolve:(value: any) => resolveAuthorize(value), now };
}

describe('single trial control admission', () => {
  it('does not capture for unknown references and deduplicates a pending accepted operation', async () => {
    const f=fixture();
    expect((await f.core.authorizeSingle('0'.repeat(32),true)).ok).toBe(false);
    expect(f.gateway.frozenState).not.toHaveBeenCalled();
    expect(f.gateway.frozenCapture).not.toHaveBeenCalled();
    expect((await f.core.refreshQualification()).ok).toBe(true);
    const id=f.core.singleTrialView().captureId!;
    const pending=f.core.authorizeSingle(id,true);
    expect(f.gateway.frozenAuthorize).toHaveBeenCalledTimes(1);
    expect(f.journal.controls.some((c) => c.kind === 'authorize' && c.state === 'authorizing')).toBe(true);
    expect((await f.core.authorizeSingle(id,true)).reason).toBe('authorizing');
    expect((await f.core.refreshQualification()).reason).toBe('single-trial-busy');
    expect((await f.core.authorize()).reason).toBe('single-trial-busy');
    expect(f.gateway.frozenCapture).toHaveBeenCalledTimes(1);
    f.resolve({ok:false});
    expect((await pending).reason).toBe('authorizing-unknown');
    const restarted=new FrozenControllerCore({deployment:f.deployment,gateway:f.gateway as any,
      journal:new FrozenPublicChatOperationJournal(f.dir),clock:{wall:() => f.now,monotonic:() => f.now}});
    expect((await restarted.authorizeSingle(id,true)).reason).toBe('authorizing_unknown');
    expect(f.gateway.frozenAuthorize).toHaveBeenCalledTimes(1);
  });
  it('rejects missing capability and cancelled captures without dispatch', async () => {
    const f=fixture(false);
    expect((await f.core.refreshQualification()).ok).toBe(true);
    const capture=f.journal.controls.find((c) => c.kind === 'capture')!;
    expect((await f.core.authorizeSingle(capture.id,true)).ok).toBe(false);
    expect(f.gateway.frozenAuthorize).not.toHaveBeenCalled();
    f.core.revoke();
    expect((await f.core.authorizeSingle(capture.id,true)).ok).toBe(false);
    expect(f.gateway.frozenAuthorize).not.toHaveBeenCalled();
  });
  it.each(['helper','auth','room-proof','capability','uid'] as const)(
    'rejects a stale current %s before persisting intent', async (changed) => {
      const f=fixture();
      expect((await f.core.refreshQualification()).ok).toBe(true);
      const capture=f.core.singleTrialView().captureId!;
      if (changed === 'helper') f.state.helper.helperNonce='replacement';
      if (changed === 'auth') f.state.helper.authContextRevision=3;
      if (changed === 'room-proof') (f.state.raw as any).proof=null;
      if (changed === 'capability') f.state.capabilities=[];
      if (changed === 'uid') f.deployment.expectedPrincipalUid='43';
      expect((await f.core.authorizeSingle(capture,true)).ok).toBe(false);
      expect(f.gateway.frozenAuthorize).not.toHaveBeenCalled();
      expect(f.journal.controls.some((control) => control.kind === 'authorize')).toBe(false);
    });

  it('does not present an old active string as current when the helper changes', async () => {
    const f=fixture();
    expect((await f.core.refreshQualification()).ok).toBe(true);
    const capture=f.core.singleTrialView().captureId!;
    const pending=f.core.authorizeSingle(capture,true);
    const request=f.gateway.frozenAuthorize.mock.calls[0][0] as any;
    f.state.activeAuthorizationId=request.authorizationId;
    f.resolve({ok:true,value:{kind:'authorize',id:request.authorizationId,state:'authorized',
      payloadHash:controlPayloadHash(request),helperPayloadHash:controlPayloadHash(request.target),
      senderProcessNonce:request.expectedSenderProcessNonce,target:request.target,
      grant:{...request.target,grantId:'grant',authorizedAtMs:f.now}}});
    expect((await pending).ok).toBe(true);
    expect((await f.core.authorizeSingle(capture,true)).reason).toBe('active');
    f.state.helper.helperNonce='replacement';
    expect((await f.core.authorizeSingle(capture,true)).reason).toBe('historical-active');
    expect(f.gateway.frozenAuthorize).toHaveBeenCalledTimes(1);
  });

  it('does not dispatch if the original control cannot be persisted', async () => {
    const f=fixture();
    expect((await f.core.refreshQualification()).ok).toBe(true);
    const capture=f.core.singleTrialView().captureId!;
    vi.spyOn(f.journal,'write').mockImplementation(() => { throw new Error('synthetic write failure'); });
    expect((await f.core.authorizeSingle(capture,true)).reason).toBe('journal-write-failed');
    expect(f.gateway.frozenAuthorize).not.toHaveBeenCalled();
    expect(f.core.hold).toBe(true);
  });
  it('keeps the original queued message consumed when cancelled before dispatch', async () => {
    vi.useFakeTimers();
    try {
      const f=fixture();
      expect((await f.core.refreshQualification()).ok).toBe(true);
      const capture=f.core.singleTrialView().captureId!;
      const pending=f.core.authorizeSingle(capture,true);
      const request=f.gateway.frozenAuthorize.mock.calls[0][0] as any;
      f.resolve({ok:true,value:{kind:'authorize',id:request.authorizationId,state:'authorized',
        payloadHash:controlPayloadHash(request), helperPayloadHash:controlPayloadHash(request.target),
        senderProcessNonce:request.expectedSenderProcessNonce,target:request.target,
        grant:{...request.target,grantId:'grant',authorizedAtMs:f.now}}});
      expect((await pending).ok).toBe(true);
      (f.core as any).lastDispatch=f.now;
      expect((await f.core.submit({requestId:'queued',sourceKey:'first-source',text:'fixture'})).status).toBe('accepted');
      expect((await f.core.submit({requestId:'another',sourceKey:'other-source',text:'fixture'})).status).toBe('rejected');
      f.core.revoke();
      await vi.advanceTimersByTimeAsync(3001);
      expect(f.core.operation('queued')?.state).toBe('cancelled_before_dispatch');
      expect(f.gateway.frozenSend).not.toHaveBeenCalled();
      expect((await f.core.submit({requestId:'queued',sourceKey:'first-source',text:'fixture'})).status).toBe('duplicate');
      const restarted=new FrozenControllerCore({deployment:f.deployment,gateway:f.gateway as any,
        journal:new FrozenPublicChatOperationJournal(f.dir),clock:{wall:() => f.now,monotonic:() => f.now}});
      expect(restarted.operation('queued')?.state).toBe('cancelled_before_dispatch');
      expect((await restarted.authorizeSingle(capture,true)).ok).toBe(false);
      expect(f.gateway.frozenAuthorize).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('does not revoke a replacement grant when an old send callback arrives', async () => {
    const f=fixture();
    expect((await f.core.refreshQualification()).ok).toBe(true);
    const capture=f.core.singleTrialView().captureId!;
    const pending=f.core.authorizeSingle(capture,true);
    const request=f.gateway.frozenAuthorize.mock.calls[0][0] as any;
    f.resolve({ok:true,value:{kind:'authorize',id:request.authorizationId,state:'authorized',
      payloadHash:controlPayloadHash(request),helperPayloadHash:controlPayloadHash(request.target),
      senderProcessNonce:request.expectedSenderProcessNonce,target:request.target,
      grant:{...request.target,grantId:'old-grant',authorizedAtMs:f.now}}});
    expect((await pending).ok).toBe(true);
    let finish!: (value: any) => void;
    f.gateway.frozenSend.mockImplementation(() => new Promise((resolve) => { finish=resolve; }));
    expect((await f.core.submit({requestId:'old-message',sourceKey:'old-source',text:'fixture'})).status).toBe('accepted');
    const old=f.core.currentGrant()!;
    const later=Object.freeze({...old,authorizationId:'later-authorization',grantId:'later-grant'});
    // Controlled callback ordering: isolate a late completion from the newer in-memory grant.
    (f.core as any).active=later;
    const revoke=vi.spyOn(f.core,'revoke');
    finish({ok:false});
    for (let i=0;i<20 && f.core.operation('old-message')?.state !== 'unknown';i++) await Promise.resolve();
    expect(f.core.operation('old-message')?.state).toBe('unknown');
    expect(f.core.currentGrant()).toBe(later);
    expect(revoke).not.toHaveBeenCalled();
  });

  it('does not revive an accepted operation after cancellation and a late acknowledgement', async () => {
    const f=fixture();
    expect((await f.core.refreshQualification()).ok).toBe(true);
    const capture=f.core.singleTrialView().captureId!;
    const pending=f.core.authorizeSingle(capture,true);
    const request=f.gateway.frozenAuthorize.mock.calls[0][0] as any;
    f.core.revoke();
    await Promise.resolve(); await Promise.resolve();
    f.resolve({ok:true,value:{ kind:'authorize', state:'authorized', grant:{...request.target,grantId:'grant',authorizedAtMs:f.now} }});
    expect((await pending).ok).toBe(false);
    expect(f.core.currentGrant()).toBeNull();
    expect((await f.core.authorizeSingle(capture,true)).ok).toBe(false);
    expect(f.gateway.frozenAuthorize).toHaveBeenCalledTimes(1);
  });
});
