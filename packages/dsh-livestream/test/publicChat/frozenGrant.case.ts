import { describe, expect, it } from 'vitest';
import { controlPayloadHash } from '../../src/publicChat/grantAuthority';
import { validateCommittedGrant, validateFrozenProposal, type FrozenGrantProposal } from '../../src/publicChat/frozenGrant';

const proposal: FrozenGrantProposal = {
  version: 'dsh-public-chat-v1', transportKind: 'frozen_http', buildDigest: 'a'.repeat(64), instanceId: 'instance',
  senderProcessNonce: 'sender', senderConnectionGeneration: 1, authorizationId: 'authorization', captureId: 'capture',
  qualificationDigest: 'b'.repeat(64), qualificationRevision: 1, identityEpoch: 1, accountRecordId: 'record',
  principalUid: '18446744073709551615', roomId: '00101', platformRoomId: '202', helperProcessNonce: 'helper',
  authContextId: 'context', authContextRevision: 1, materialDigest: 'c'.repeat(64), rawSourceSessionId: 'raw-session',
  rawSourceConnectionGeneration: 1, rawBrowserContextId: 'raw-context', roomBindingProofDigest: 'd'.repeat(64),
  inputConnectionGeneration: 1, liveEpoch: 'live', liveEpochStartedAtMs: 1000,
};

describe('frozen grant proposal and commit', () => {
  it('requires the complete proposal and rejects final grant fields before commit', () => {
    expect(validateFrozenProposal(proposal)).toBe(true);
    expect(controlPayloadHash(proposal)).toBe('4c882c2f2b61956b68ed38985eacb9b526b1c217b0be07c3929d576a18153566');
    expect(validateFrozenProposal({ ...proposal, grantId: 'preissued' })).toBe(false);
    expect(validateFrozenProposal({ ...proposal, authorizedAtMs: 1000 })).toBe(false);
    expect(validateFrozenProposal({ ...proposal, platformRoomId: '18446744073709551616' })).toBe(false);
  });

  it('accepts only the explicit session limit and preserves the absent legacy shape', () => {
    const single = { ...proposal, transportKind: 'session_http', writeLimit: 1 };
    expect(validateFrozenProposal(single)).toBe(true);
    for (const writeLimit of [0, null, '1', 2, undefined]) {
      expect(validateFrozenProposal({ ...single, writeLimit })).toBe(false);
    }
    expect(validateFrozenProposal({ ...proposal, writeLimit: 1 })).toBe(false);
    expect(validateFrozenProposal({ ...single, extra: true })).toBe(false);
    expect(validateCommittedGrant({ ...single, grantId:'grant', authorizedAtMs:1200 },
      single as FrozenGrantProposal, 'token', 1100, 1300)).toBe(true);
    expect(validateCommittedGrant({ ...proposal, grantId:'grant', authorizedAtMs:1200 },
      single as FrozenGrantProposal, 'token', 1100, 1300)).toBe(false);
  });

  it('requires the exact committed tuple, independent ID and actual time bounds', () => {
    const grant = { ...proposal, grantId: 'grant', authorizedAtMs: 1200 };
    expect(validateCommittedGrant(grant, proposal, 'qualification-token', 1100, 1300)).toBe(true);
    expect(validateCommittedGrant({ ...grant, grantId: 'qualification-token' }, proposal, 'qualification-token', 1100, 1300)).toBe(false);
    expect(validateCommittedGrant({ ...grant, authorizedAtMs: 1099 }, proposal, 'qualification-token', 1100, 1300)).toBe(false);
    expect(validateCommittedGrant({ ...grant, authContextRevision: 2 }, proposal, 'qualification-token', 1100, 1300)).toBe(false);
  });
});
