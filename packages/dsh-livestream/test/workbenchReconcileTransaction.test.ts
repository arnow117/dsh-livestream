import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { editVoiceGroup } from '../src/dsh/workbenchReconcileEdit';
import { commitReconciliation, syncVisibleReconciliation } from '../src/dsh/workbenchReconcileTransaction';

const op = 'a'.repeat(24); const id = 'b'.repeat(64); const instance = 'c'.repeat(24);
const start = { schemaVersion: 1, opId: op, kind: 'service-start', instanceId: instance, resourceId: 'http://127.0.0.1:1234', state: 'running', startedAt: 1000, settledAt: null, detail: null, serviceId: 'voice', installationId: id };
const unrelated = { schemaVersion: 1, opId: 'unrelated', kind: 'voice-job', instanceId: null, resourceId: null, state: 'unknown', startedAt: 1, settledAt: null, detail: null };
let dirs: string[] = [];
afterEach(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); dirs = []; });
function fixture() {
  const dir = mkdtempSync('/private/tmp/reconcile-transaction-'); dirs.push(dir);
  const path = join(dir, 'journal.json'); const original = Buffer.from(`{"schemaVersion":1,"extension": [ 3, 4 ],"records":[${JSON.stringify(start)}, ${JSON.stringify(unrelated)}],"sessionCreates":[]}`);
  writeFileSync(path, original, { mode: 0o600 });
  const next = editVoiceGroup(original, op, id, 3000, '系统重启后离线核对:fixture');
  return { dir, path, original, next };
}
describe('isolated transaction primitive', () => {
  it('commits exact local edits and preserves unrelated bytes', () => {
    const f = fixture(); expect(commitReconciliation(f.path, f.original, f.next, { verify() {} })).toBe('committed');
    expect(readFileSync(f.path)).toEqual(f.next); expect(f.next.toString()).toContain(JSON.stringify(unrelated));
  });
  it.each(['file', 'rename'] as const)('preserves old bytes on failure before %s', kind => {
    const f = fixture(); const fail = () => { throw new Error('injected'); };
    expect(() => commitReconciliation(f.path, f.original, f.next, { verify() {}, ...(kind === 'file' ? { beforeFileSync: fail } : { beforeRename: fail }) })).toThrow('injected');
    expect(readFileSync(f.path)).toEqual(f.original); expect(readdirSync(f.dir)).toEqual(['journal.json']);
  });
  it('reports visible but unconfirmed and syncs the exact committed bytes without rewriting on retry', () => {
    const f = fixture(); expect(commitReconciliation(f.path, f.original, f.next, { verify() {}, beforeDirectorySync() { throw new Error('injected'); } })).toBe('visible-durability-unconfirmed');
    expect(readFileSync(f.path)).toEqual(f.next);
    const hash = createHash('sha256').update(f.next).digest('hex');
    syncVisibleReconciliation(f.path, hash, { verify() {} }); expect(readFileSync(f.path)).toEqual(f.next);
    expect(() => syncVisibleReconciliation(f.path, '0'.repeat(64), { verify() {} })).toThrow('differs');
  });
  it('refuses changed bytes and a failed guard before rename', () => {
    const f = fixture(); let calls = 0;
    expect(() => commitReconciliation(f.path, f.original, f.next, { verify() { if (++calls === 2) throw new Error('writer active'); } })).toThrow('writer active');
    expect(readFileSync(f.path)).toEqual(f.original);
    expect(() => commitReconciliation(f.path, f.original, f.next, { verify() {}, beforeRename() { writeFileSync(f.path, 'changed'); } })).toThrow('changed externally');
    expect(readFileSync(f.path, 'utf8')).toBe('changed');
  });
});

describe('observation comparison without source authentication', () => {
  it('requires a new session with consistent machine, group and sampling order', async () => {
    const { verifyRebootObservations } = await import('../src/dsh/workbenchReconcileEvidence');
    const shared = { harnessRoot: '/harness', installationRoot: '/harness/workbench/versions/id', installationId: id, voiceDataRoot: '/voice', groupDigest: 'd'.repeat(64), installationLock: { dev: '1', ino: '2' } };
    const a = { ...shared, observedAt: '2020-01-01T00:00:00.000Z', system: { bootSessionUuid: '11111111-1111-1111-1111-111111111111', bootTime: { sec: 1577830000, usec: 0 }, machineInstallationDigest: 'e'.repeat(64) } };
    const b = { ...shared, observedAt: '2020-01-02T00:00:00.000Z', system: { bootSessionUuid: '22222222-2222-2222-2222-222222222222', bootTime: { sec: 1577920000, usec: 0 }, machineInstallationDigest: 'e'.repeat(64) } };
    expect(() => verifyRebootObservations(a, b, [1000])).not.toThrow();
    expect(() => verifyRebootObservations(a, { ...b, system: { ...b.system, bootSessionUuid: a.system.bootSessionUuid } }, [1000])).toThrow('same boot');
    expect(() => verifyRebootObservations(a, { ...b, groupDigest: 'f'.repeat(64) }, [1000])).toThrow('identity');
    expect(() => verifyRebootObservations(a, { ...b, system: { ...b.system, bootTime: a.system.bootTime } }, [1000])).toThrow('time');
  });
});
