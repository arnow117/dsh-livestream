import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const root = process.env.DSH_HOME;
if (!root) throw new Error('isolated fixture root required');
const directory = resolve('src/publicChat/httpHelper/upstream/douyin-mcp/douyin/profiles');
const nodeRequire = createRequire(import.meta.url);
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function source(relative: string) {
  const path = join(directory, relative);
  const bytes = readFileSync(path);
  const code = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (!Buffer.from(code).equals(bytes)) throw new Error('invalid source encoding');
  return { path, code, hash: sha(bytes) };
}

async function challenge(templateText: string) {
  const file = source('challenge_template_runner.js');
  const work = mkdtempSync(join(root!, 'challenge-'));
  const profile = join(work, 'profile.json');
  const template = join(work, 'synthetic-template.js');
  writeFileSync(profile, JSON.stringify({ ua: 'Synthetic/1' }));
  writeFileSync(template, templateText);
  const stdout: string[] = [], stderr: string[] = [];
  let terminal: number | undefined;
  let finish!: (code: number) => void;
  const finished = new Promise<number>((resolveDone) => { finish = resolveDone; });
  const processView = { argv: ['node', file.path, template, profile], env: {}, exit(code: number) {
    if (terminal !== undefined) throw new Error('duplicate terminal');
    terminal = code;
    finish(code);
    if (code === 2 || code === 3 || code === 4) throw new Error(`local-exit-${code}`);
  } };
  const localConsole = { log: (line: string) => stdout.push(line), error: (line: string) => stderr.push(line),
    warn() {}, info() {}, debug() {}, trace() {} };
  const realm = vm.createContext({ process: processView, console: localConsole, require: nodeRequire,
    Buffer, URL, URLSearchParams, TextEncoder, TextDecoder, btoa, atob, setTimeout, clearTimeout });
  const script = new vm.Script(file.code, { filename: pathToFileURL(file.path).href });
  try { script.runInContext(realm, { timeout: 5000 }); }
  catch (error) { if (!(error instanceof Error && /^local-exit-[234]$/.test(error.message))) throw error; }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const exitCode = terminal ?? await Promise.race([finished, new Promise<number>((_, reject) => {
      timer = setTimeout(() => reject(new Error('missing terminal')), 5000);
    })]);
    expect(sha(readFileSync(file.path))).toBe(file.hash);
    return { exitCode, stdout, stderr };
  } finally { if (timer) clearTimeout(timer); }
}

describe('embedded script synthetic behavior without platform authentication', () => {
  it('reports the synthetic template result and isolates failure terminals', async () => {
    const ok = await challenge('module.exports = {getData: () => ({value: 17})};');
    expect(ok.exitCode).toBe(0);
    expect(JSON.parse(ok.stdout[0])).toEqual({ ok: true, result: { value: 17 } });
    for (const [code, text, stage] of [
      [2, 'throw new Error("synthetic")', 'load'],
      [3, 'globalThis.nothing = true', 'export'],
      [4, 'module.exports = {getData: 3}', 'entry'],
      [5, 'module.exports = {getData: () => Promise.reject(new Error("synthetic"))}', 'run'],
    ] as const) {
      const result = await challenge(text);
      expect(result.exitCode).toBe(code);
      expect(result.stdout).toEqual([]);
      expect(JSON.parse(result.stderr[0])).toMatchObject({ ok: false, stage });
    }
  });

  it('rejects a missing ac VM without loading or generating a signature', () => {
    const file = source('acrawler/run_ac_node.js');
    const beforeFunction = Function.prototype.toString;
    const beforeVm = vm.runInContext;
    const errors: string[] = [];
    const localProcess = { env: { AC_VM_FILE: join(root!, 'definitely-missing.js') }, exitCode: 0 };
    const localFs = { readFileSync() { throw new Error('synthetic missing VM'); } };
    const localRequire = (name: string) => name === 'fs' ? localFs : name === 'vm' ? vm : (() => { throw new Error('unexpected require'); })();
    const realm = vm.createContext({ require: localRequire, process: localProcess, __dirname: dirname(file.path),
      console: { log() { throw new Error('unexpected signature output'); }, error: (text: string) => errors.push(text) },
      Buffer, URL, URLSearchParams, TextEncoder, TextDecoder, btoa, atob, setTimeout, clearTimeout, setInterval, clearInterval });
    const script = new vm.Script(file.code, { filename: pathToFileURL(file.path).href });
    script.runInContext(realm, { timeout: 5000 });
    expect(localProcess.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('synthetic missing VM');
    expect(Function.prototype.toString).toBe(beforeFunction);
    expect(vm.runInContext).toBe(beforeVm);
    expect(sha(readFileSync(file.path))).toBe(file.hash);
  });
});
