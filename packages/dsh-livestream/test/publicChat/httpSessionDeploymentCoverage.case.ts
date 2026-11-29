import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.env.DSH_HOME;
const bundle = process.env.DSH_SENDER_FIXTURE_BUNDLE;
const manifest = process.env.DSH_SENDER_FIXTURE_MANIFEST;
const raw = process.env.DSH_RAW_FIXTURE;
if (!root || !bundle || !manifest || !raw) throw new Error('isolated deployment fixtures required');
const cli = resolve('src/publicChat/dyhub/prepare_session_deployment.mjs');
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function setup() {
  const directory = mkdtempSync(join(root!, 'deployment-'));
  const data = join(directory, 'data');
  mkdirSync(data, { mode: 0o700 });
  const build = join(directory, 'build.json');
  writeFileSync(build, JSON.stringify({ bundlePath: bundle, exportPath: raw, manifestPath: manifest,
    manifestSha256: digest(readFileSync(manifest!)) }), { mode: 0o600 });
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      env: process.env, encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024,
    });
    if (result.error || result.signal !== null) throw new Error(`deployment process failed to finish: ${result.error?.message ?? result.signal}`);
    const guard = /(?:^|\n)DSH_NODE_GUARD pid=(\d+) connect=0 listen=0 dns=0 fetch=0\n?$/.exec(result.stderr);
    if (!guard || Number(guard[1]) !== result.pid) throw new Error('missing or nonzero child network guard');
    console.info(`deployment-child pid=${result.pid} exit=${result.status} guard=zero`);
    return { ...result, stderr: result.stderr.slice(0, guard.index).trim() };
  };
  const first = (output: string) => run('--mode', 'first', '--build', build, '--output', output,
    '--data-dir', data, '--listen-url', 'http://127.0.0.1:49123', '--room-id', '12345');
  return { directory, data, build, run, first };
}

describe('session deployment CLI using the verified sender', () => {
  it('completes first and existing preparation while retaining journal and identity', () => {
    const f = setup();
    const firstPath = join(f.directory, 'first.json');
    const first = f.first(firstPath);
    expect(first.status).toBe(0);
    expect(first.stderr).toBe('');
    expect(first.stdout.trim()).toBe(`candidate_sha256=${digest(readFileSync(firstPath))}`);
    const previous = JSON.parse(readFileSync(firstPath, 'utf8'));
    const journalPath = join(f.data, 'public-chat-operations.json');
    const originalJournal = readFileSync(journalPath);
    expect(JSON.parse(originalJournal.toString())).toEqual({ schemaVersion: 4, records: [], controls: [] });
    expect(readdirSync(f.data)).toEqual(['public-chat-operations.json']);
    const nextPath = join(f.directory, 'existing.json');
    const existing = f.run('--mode', 'existing', '--build', f.build, '--output', nextPath, '--source', firstPath);
    expect(existing.status).toBe(0);
    expect(existing.stderr).toBe('');
    expect(existing.stdout.trim()).toBe(`candidate_sha256=${digest(readFileSync(nextPath))}`);
    const next = JSON.parse(readFileSync(nextPath, 'utf8'));
    for (const key of ['schemaVersion', 'transportKind', 'roomId', 'listenUrl', 'dataDir', 'buildDigest', 'instanceId', 'accountRecordId']) {
      expect(next[key]).toEqual(previous[key]);
    }
    expect(readFileSync(journalPath)).toEqual(originalJournal);
  });

  it('rejects bad input and permissions without writing candidates or altering history', () => {
    const f = setup();
    const firstPath = join(f.directory, 'first.json');
    expect(f.first(firstPath).status).toBe(0);
    const journalPath = join(f.data, 'public-chat-operations.json');
    const originalJournal = readFileSync(journalPath);
    const originalCandidate = readFileSync(firstPath);
    expect(f.first(join(f.directory, 'nonempty.json')).status).toBe(1);
    expect(f.run('--mode', 'existing', '--build', f.build, '--output', firstPath, '--source', firstPath).status).toBe(1);
    expect(readFileSync(firstPath)).toEqual(originalCandidate);
    expect(readFileSync(journalPath)).toEqual(originalJournal);
    chmodSync(firstPath, 0o644);
    const rejected = join(f.directory, 'rejected.json');
    expect(f.run('--mode', 'existing', '--build', f.build, '--output', rejected, '--source', firstPath).status).toBe(1);
    chmodSync(firstPath, 0o600);
    expect(f.run('--mode', 'first', '--mode', 'first').status).toBe(1);
    expect(readdirSync(f.directory)).not.toContain('rejected.json');
    expect(readdirSync(f.directory)).not.toContain('nonempty.json');
    expect(readFileSync(journalPath)).toEqual(originalJournal);
  });

  it('rejects corrupt existing history and preserves its bytes', () => {
    const f = setup();
    const firstPath = join(f.directory, 'first.json');
    expect(f.first(firstPath).status).toBe(0);
    const journalPath = join(f.data, 'public-chat-operations.json');
    const corrupt = Buffer.from('{synthetic-corrupt');
    writeFileSync(journalPath, corrupt, { mode: 0o600 });
    const result = f.run('--mode', 'existing', '--build', f.build, '--output', join(f.directory, 'out.json'), '--source', firstPath);
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe('session deployment preparation failed');
    expect(readFileSync(journalPath)).toEqual(corrupt);
    expect(readdirSync(f.directory)).not.toContain('out.json');
  });
});
