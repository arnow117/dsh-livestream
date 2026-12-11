import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const script = resolve('test/coverage-diff.mjs');
const sourceRoot = 'packages/dsh-livestream/src';
const headerPath = `${sourceRoot}/publicChat/index.ts`;
const metricPath = `${sourceRoot}/publicChat/metric.ts`;
const oldHeader = '/**\n * publicChat 模块入口（FEAT-008-T001）。\n *\n * 本目录只提供独立受控公屏模块与其离线验证；宿主（Drawer/Agent/Hub/Source）\n * 接线属于 FEAT-008-T002，不在本目录内装配。\n */\n\nexport const value = 1;\n';
const newHeader = '/**\n * 公屏模块导出入口。宿主在 dsh/index 装配 PublicChatHost，Agent 和 Hub\n * 通过现有 runtime bridge 与来源接线使用同一宿主实例。\n */\n\nexport const value = 1;\n';
const oldMetric = 'export function choose(flag) {\n  return flag ? 0 : 0;\n}\n';
const newMetric = 'export function choose(flag) {\n  return flag ? 1 : 0;\n}\n';
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const fixtureDirs: string[] = [];

afterAll(() => {
  if (!process.env.DSH_COVERAGE_GUARD_RECEIPT_DIR) {
    for (const dir of fixtureDirs) rmSync(dir, { recursive: true, force: true });
  }
});

function command(cwd: string, program: string, args: string[]) {
  const startedAt = new Date().toISOString();
  const result = spawnSync(program, args, { cwd, encoding: 'utf8' });
  if (process.env.DSH_COVERAGE_GUARD_RECEIPT_DIR) {
    const receipt = {
      program, args, cwd, startedAt, finishedAt: new Date().toISOString(),
      pid: result.pid, status: result.status, signal: result.signal,
      stdout: result.stdout, stderr: result.stderr,
    };
    appendFileSync(join(process.env.DSH_COVERAGE_GUARD_RECEIPT_DIR, 'child-pids.log'), `${JSON.stringify(receipt)}\n`);
  }
  return result;
}

function fixture(headerPath = `${sourceRoot}/publicChat/index.ts`, original = oldHeader) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-coverage-guard-'));
  fixtureDirs.push(dir);
  const put = (name: string, data: string) => {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  };
  const git = (...args: string[]) => {
    const result = command(dir, 'git', args);
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q');
  put(headerPath, original);
  put(metricPath, oldMetric);
  git('add', '--', headerPath, metricPath);
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'baseline');
  const base = git('rev-parse', 'HEAD');
  put('baseline-header.ts', original);
  put('baseline-metric.ts', oldMetric);
  put(headerPath, newHeader);
  put(metricPath, newMetric);
  const header = join(dir, headerPath);
  const metric = join(dir, metricPath);
  const makeEntry = (path: string, line: number, hit: number, branchHits: number[]) => ({
    path,
    statementMap: { '0': { start: { line, column: 0 }, end: { line, column: 20 } } },
    s: { '0': hit },
    branchMap: { '0': { line, locations: branchHits.map(() => ({ start: { line, column: 0 }, end: { line, column: 1 } })) } },
    b: { '0': branchHits },
  });
  const scope: {
    version: number;
    baseCommit: string;
    files: Array<{ path: string; kind: string; currentSha256: string; baselineFile: string | null; baselineSha256: string }>;
  } = {
    version: 1,
    baseCommit: base,
    files: [
      { path: headerPath, kind: 'feature-v8', currentSha256: sha(newHeader), baselineFile: join(dir, 'baseline-header.ts'), baselineSha256: sha(original) },
      { path: metricPath, kind: 'feature-v8', currentSha256: sha(newMetric), baselineFile: join(dir, 'baseline-metric.ts'), baselineSha256: sha(oldMetric) },
    ],
  };
  const coverage: Record<string, ReturnType<typeof makeEntry>> = {
    [header]: makeEntry(header, 6, 1, []),
    [metric]: makeEntry(metric, 2, 1, [1, 1]),
  };
  const writeInputs = () => {
    const scopeBytes = JSON.stringify(scope);
    const reportBytes = JSON.stringify(coverage);
    put('scope.json', scopeBytes);
    put('coverage.json', reportBytes);
    put('provenance.json', JSON.stringify({
      version: 1,
      scopeSha256: sha(scopeBytes),
      reportSha256: sha(reportBytes),
      members: scope.files.filter((item) => item.kind === 'feature-v8').map((item) => ({ path: item.path, sha256: item.currentSha256 })),
      command: ['synthetic-test'], startedAt: 'start', finishedAt: 'finish', cwd: dir,
    }));
  };
  const run = () => command(dir, process.execPath, [script, base, 'coverage.json', '--scope', 'scope.json', '--provenance', 'provenance.json']);
  return { dir, put, base, scope, coverage, header, metric, writeInputs, run };
}

describe('changed-code coverage guard', () => {
  it('accepts a proven ordinary header-only change alongside measured code', () => {
    const f = fixture();
    f.writeInputs();
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('NO EXECUTABLE DIFF');
    expect(result.stdout).toContain('Changed code: lines 1/1 (100.00%), branches 2/2 (100.00%)');
  });

  it('rejects an uncovered executable change with the original thresholds', () => {
    const f = fixture();
    f.coverage[f.metric].s['0'] = 0;
    f.coverage[f.metric].b['0'] = [1, 0];
    f.writeInputs();
    const result = f.run();
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain('Changed code: lines 0/1 (0.00%), branches 1/2 (50.00%)');
  });

  it('keeps the 80 percent line and 70 percent branch boundaries', () => {
    const f = fixture();
    const content = Array.from({ length: 5 }, (_, i) => `export const value${i} = 1;`).join('\n') + '\n';
    f.put(metricPath, content);
    f.scope.files[1].currentSha256 = sha(content);
    const location = (line: number) => ({ start: { line, column: 0 }, end: { line, column: 1 } });
    f.coverage[f.metric] = {
      path: f.metric,
      statementMap: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [String(i), location(i + 1)])),
      s: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [String(i), i < 4 ? 1 : 0])),
      branchMap: { '0': { line: 1, locations: Array.from({ length: 10 }, () => location(1)) } },
      b: { '0': [1, 1, 1, 1, 1, 1, 1, 0, 0, 0] },
    };
    f.writeInputs();
    const boundary = f.run();
    expect(boundary.status, boundary.stderr).toBe(0);
    expect(boundary.stdout).toContain('Changed code: lines 4/5 (80.00%), branches 7/10 (70.00%)');
    f.coverage[f.metric].b['0'][6] = 0;
    f.writeInputs();
    const below = f.run();
    expect(below.status).not.toBe(0);
    expect(below.stdout).toContain('Changed code: lines 4/5 (80.00%), branches 6/10 (60.00%)');
  });

  it('rejects missing coverage members and missing reports', () => {
    const f = fixture();
    delete f.coverage[f.header];
    f.writeInputs();
    const missing = f.run();
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain('Coverage member mismatch');
    unlinkSync(join(f.dir, 'coverage.json'));
    const missingReport = f.run();
    expect(missingReport.status).not.toBe(0);
    expect(missingReport.stderr).toContain('ENOENT');
  });

  it('rejects a self-consistent fabricated baseline, changed source and provenance', () => {
    const f = fixture();
    f.put('baseline-header.ts', newHeader);
    f.scope.files[0].baselineSha256 = sha(newHeader);
    f.writeInputs();
    const fabricated = f.run();
    expect(fabricated.status).not.toBe(0);
    expect(fabricated.stderr).toContain('Baseline does not match Git');
    f.put('baseline-header.ts', oldHeader);
    f.scope.files[0].baselineSha256 = sha(oldHeader);
    f.writeInputs();
    f.put(headerPath, `${newHeader}// changed\n`);
    expect(f.run().stderr).toContain('Source changed');
    f.put(headerPath, newHeader);
    f.writeInputs();
    f.put('provenance.json', '{}');
    expect(f.run().stderr).toContain('Coverage provenance mismatch');
  });

  it('does not exempt directives or new files with no measured statements', () => {
    const directive = fixture();
    const annotated = '/**\n * istanbul ignore file\n */\n\nexport const value = 1;\n';
    directive.put(headerPath, annotated);
    directive.scope.files[0].currentSha256 = sha(annotated);
    directive.writeInputs();
    const denied = directive.run();
    expect(denied.status).not.toBe(0);
    expect(denied.stderr).toContain('MISSING measurable changed lines');

    const code = fixture();
    const changedCode = '/**\n * Updated heading.\n */\n\nexport const value =\n  1;\n';
    code.put(headerPath, changedCode);
    code.scope.files[0].currentSha256 = sha(changedCode);
    code.coverage[code.header].statementMap = {};
    code.coverage[code.header].s = {};
    code.writeInputs();
    const codeResult = code.run();
    expect(codeResult.status).not.toBe(0);
    expect(codeResult.stderr).toContain('MISSING measurable changed lines');

    const fresh = fixture();
    const path = `${sourceRoot}/publicChat/new.ts`;
    const content = '/**\n * New file.\n */\n';
    fresh.put(path, content);
    fresh.scope.files.push({ path, kind: 'feature-v8', currentSha256: sha(content), baselineFile: null, baselineSha256: '' });
    fresh.coverage[join(fresh.dir, path)] = { path: join(fresh.dir, path), statementMap: {}, s: {}, branchMap: {}, b: {} };
    fresh.writeInputs();
    const result = fresh.run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('MISSING measurable changed lines');
  });

  it('accepts interior multiline comments and reports code deletion as unmeasured', () => {
    const f = fixture();
    const content = oldHeader.replace('export const value = 1;', '/* a comment\n * another line\n */\n\n// interior comment');
    f.put(headerPath, content);
    f.scope.files[0].currentSha256 = sha(content);
    f.coverage[f.header].statementMap = {};
    f.coverage[f.header].s = {};
    f.writeInputs();
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('added lines are comments or whitespace (0/0); deletions are not measured');
  });

  it('records a deletion-only change without claiming deletion coverage', () => {
    const f = fixture();
    const content = oldHeader.replace('export const value = 1;\n', '');
    f.put(headerPath, content);
    f.scope.files[0].currentSha256 = sha(content);
    f.coverage[f.header].statementMap = {};
    f.coverage[f.header].s = {};
    f.writeInputs();
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('deletions are not measured');
  });

  it.each([
    ['code after comment', '/* comment */ export const next = 1;\n'],
    ['comment after code', 'export const next = 1; // comment\n'],
    ['string containing comment syntax', 'export const next = "// not a comment";\n'],
    ['regular expression', 'export const next = /\\/\\/not-comment/;\n'],
    ['invalid syntax', 'export const next = ;\n'],
  ])('rejects unmeasured %s', (_label, content) => {
    const f = fixture();
    f.put(headerPath, content);
    f.scope.files[0].currentSha256 = sha(content);
    f.coverage[f.header].statementMap = {};
    f.coverage[f.header].s = {};
    f.writeInputs();
    const result = f.run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('MISSING measurable changed lines');
  });

  it.each([
    ['template', 'index.ts', 'export const view = `start\nold\nend`;\n', 'export const view = `start\n// template text\nend`;\n'],
    ['JSX', 'index.tsx', 'export const view = <div>\nold\n</div>;\n', 'export const view = <div>\n// JSX text\n</div>;\n'],
  ])('rejects an unmeasured changed line inside %s text', (_label, filename, original, content) => {
    const path = `${sourceRoot}/publicChat/${filename}`;
    const f = fixture(path, original);
    f.put(path, content);
    f.scope.files[0].currentSha256 = sha(content);
    f.coverage[f.header].statementMap = {};
    f.coverage[f.header].s = {};
    f.writeInputs();
    const result = f.run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('MISSING measurable changed lines');
  });

  it('rejects zero measured totals even when the header-only proof succeeds', () => {
    const f = fixture();
    f.put(metricPath, oldMetric);
    f.scope.files.pop();
    delete f.coverage[f.metric];
    f.writeInputs();
    const result = f.run();
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain('NO EXECUTABLE DIFF');
    expect(result.stderr).toContain('INCONCLUSIVE: missing=0, measured lines=0, measured branches=0');
  });

  it('rejects missing or invalid baselines and an empty measurement range', () => {
    const f = fixture();
    const missing = command(f.dir, process.execPath, [script]);
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain('baseline-commit');
    expect(command(f.dir, process.execPath, [script, 'not-a-real-commit']).status).not.toBe(0);
    expect(command(f.dir, process.execPath, [script, '--stat']).status).not.toBe(0);
    f.put('empty.json', '{}');
    const empty = command(f.dir, process.execPath, [script, f.base, 'empty.json']);
    expect(empty.status).not.toBe(0);
    expect(empty.stderr).toContain('INCONCLUSIVE: missing=');
    expect(empty.stderr).toContain('measured lines=0, measured branches=0');
  });
});
