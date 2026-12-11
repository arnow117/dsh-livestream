import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { HelperProcess } from '../../src/publicChat/helperLauncher';

function fakeChild() {
  const child = new EventEmitter() as any;
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.pid = 123; child.exitCode = null; child.signalCode = null;
  return child;
}
function hello(nonce: string, single: boolean) {
  return { status:'available', helperNonce:nonce, authContextId:'context', materialDigest:'a'.repeat(64),
    payload:{ capabilities:['private-framing-v1','session-http-auth-v1','no-replay-http1-v1','unknown-recovery-v1',
      ...(single ? ['single-write-grant-v1'] : [])] } };
}
describe('helper capability witness', () => {
  it('belongs to the live helper object and is not transferred to a replacement', async () => {
    const firstChild=fakeChild(), secondChild=fakeChild();
    const first=new HelperProcess(firstChild,0,()=>{},'session_http');
    const second=new HelperProcess(secondChild,0,()=>{},'session_http');
    first.request=vi.fn(async () => hello('first',true) as any);
    second.request=vi.fn(async () => hello('second',false) as any);
    await first.initialize(); await second.initialize();
    expect(first.singleWriteVerified).toBe(true);
    expect(second.singleWriteVerified).toBe(false);
    firstChild.exitCode=0;
    firstChild.emit('exit');
    expect(first.singleWriteVerified).toBe(false);
    expect(second.singleWriteVerified).toBe(false);
  });
  it('does not publish a late hello after disconnect', async () => {
    const child=fakeChild();
    const helper=new HelperProcess(child,0,()=>{},'session_http');
    let resolve!: (value: any) => void;
    helper.request=vi.fn(() => new Promise((done) => { resolve=done; }));
    const initializing=helper.initialize();
    child.exitCode=0;
    child.emit('exit');
    resolve(hello('late',true));
    await initializing;
    expect(helper.singleWriteVerified).toBe(false);
  });
});
