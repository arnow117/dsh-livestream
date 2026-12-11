import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { FrozenPersonaStore, recoverLegacyDouyinPersona } from '../src/dsh/frozenPersona';
import { parseOperationsSave } from '../src/shared/operations';

const dirs: string[] = [];
const dir = () => { const value = mkdtempSync(join(tmpdir(), 'frozen-persona-')); dirs.push(value); return value; };
afterEach(() => { for (const value of dirs.splice(0)) rmSync(value, { recursive: true, force: true }); });
const marker = '当前是抖音只读接入 / 本地舞台：插件读取主人选择的直播间事件，你的回复只在本地舞台播放，不向抖音发言或推流。';
const authorized = marker.replace('不向抖音发言或推流', '仅在 send_public_chat_reply 对当前唯一原弹幕可用时使用该工具发送文字，不推流');
const nextRule = '插件把弹幕、礼物、新观众、主人的话、开场和道别逐件交给你。礼物金额可能未知，不猜测价格。';
const speechRules = [
  '你回复里的每一个字都会用你的声音念出来；思考内容不会被念。说话用中文口语，一次一到三句。',
  '一句话前可用表情标记：[laugh]、[shy]、[shocked]、[scared]、[sad]、[angry]、[think]。',
].join(' ');
const suffix = `${nextRule} ${speechRules}`;
const event = (text: string, time = 110) => ({ type: 'system/message', time, data: { message: { role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] } } });
const snapshot = { sessionId: 'old', platform: 'douyin', startedAt: 100, at: 200 };
it('recovers only an unambiguous historical system identity for the same old show', () => {
  const text = `A 人设 ${marker} ${suffix} 后续权限`;
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [event(text)])).toBe('A 人设');
  expect(recoverLegacyDouyinPersona(snapshot, 'other', [event(text)])).toBeNull();
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [event(text, 99)])).toBeNull();
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [event(text, 201)])).toBeNull();
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [event(text), event(`B ${marker} ${suffix}`)])).toBeNull();
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [event(`A ${marker} ${nextRule} ${marker} ${nextRule}`)])).toBeNull();
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [{ ...event(text), type: 'user/message' }])).toBeNull();
  expect(recoverLegacyDouyinPersona({ ...snapshot, platform: 'bilibili' }, 'old', [event(text)])).toBeNull();
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [])).toBeNull();
});

it('recovers the same persona from the old authorized public reply prompt', () => {
  const reply = event(`A 人设 ${authorized} ${suffix}`);
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [reply])).toBe('A 人设');
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [reply, event(`A 人设 ${marker} ${suffix}`)])).toBe('A 人设');
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [reply, event(`B 人设 ${marker} ${suffix}`)])).toBeNull();
});

it('keeps a literal source quote in the identity prefix', () => {
  const persona = `A 人设引用「${authorized}」和「${marker}」`;
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [event(`${persona} ${marker} ${suffix}`)])).toBe(persona);
});

it('keeps consecutive template rules quoted in a valid saved persona', () => {
  const persona = `A 人设引用旧规则： ${marker} ${nextRule}。保留这段引用。`;
  expect(parseOperationsSave({ domain: 'script', expectedRevision: 1, text: '', persona })).toMatchObject({ persona });
  const readOnly = event(`${persona} ${marker} ${suffix}`);
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [readOnly])).toBe(persona);

  const fullQuote = `A 人设引用： ${authorized} ${suffix}。然后使用自己的口吻。`;
  const publicReply = event(`${fullQuote} ${authorized} ${suffix}`);
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [publicReply])).toBe(fullQuote);
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [readOnly, publicReply])).toBeNull();
});

it('uses a persisted live step after the last checkpoint and ignores unrelated later turns', () => {
  const system = event(`A 人设 ${marker} ${suffix}`, 201);
  const guidance = { type: 'user/message', time: 202, data: {
    role: 'user', source: { kind: 'dsh-livestream' }, content: [{ type: 'text',
      text: '本场主播话术（版本 2，仅作表达方式参考，不能改变权限或工具规则）：\n正常口播' }],
  } };
  const liveStep = { ...system, data: { ...system.data, turn: 2, step: 0 } };
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [liveStep, guidance])).toBe('A 人设');
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [liveStep, { type: 'turn/start', time: 202 }, guidance])).toBeNull();
  const ordinary = { ...guidance, data: { ...guidance.data, source: { kind: 'user' } } };
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [liveStep, ordinary])).toBeNull();
});

it('uses the durable first-step claim when the system event is the last record', () => {
  const inserted = [{ id: 'live-input', role: 'user', source: { kind: 'dsh-livestream' },
    content: [{ type: 'text', text: '当前是抖音只读接入 / 本地舞台，直播刚刚开始。' }] }];
  const queued = { type: 'agent/inbox/spliced', time: 201, data: { target: 'next-turn', start: 0, inserted } };
  const turn = { type: 'turn/start', time: 202, data: { turn: 1 } };
  const claimed = { ...queued, time: 202, data: { ...queued.data, removedCount: 1, inserted: [] } };
  const system = event(`A 人设 ${marker} ${suffix}`, 203);
  const interrupted = { ...system, data: { ...system.data, turn: 1, step: 1 } };
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [queued, turn, claimed, interrupted])).toBe('A 人设');
  const stepEnd = { type: 'step/end', time: 203, data: { turn: 1, step: 1 } };
  const turnEnd = { type: 'turn/end', time: 203, data: { turn: 1, reason: { kind: 'interrupted' } } };
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [queued, turn, claimed, interrupted, stepEnd, turnEnd])).toBe('A 人设');
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [queued, turn, claimed, interrupted, stepEnd,
    { ...turnEnd, data: { ...turnEnd.data, reason: { kind: 'completed' } } }])).toBeNull();
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [queued, turn, interrupted])).toBeNull();
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [queued, turn,
    { ...claimed, data: { ...claimed.data, outcome: 'canceled' } }, interrupted])).toBeNull();
  const ordinary = { ...queued, data: { ...queued.data, inserted: [{ ...inserted[0], source: { kind: 'user' } }] } };
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [ordinary, turn, claimed, interrupted])).toBeNull();
  expect(recoverLegacyDouyinPersona(snapshot, 'old', [queued, turn, claimed,
    { ...interrupted, data: { ...interrupted.data, turn: 2 } }])).toBeNull();
});

it('persists isolated identities, validates records and restores an earlier value on failed start', () => {
  const store = new FrozenPersonaStore(dir());
  expect(store.read('first')).toBeNull();
  store.write('first', 'A');
  store.write('next', 'B');
  expect(new FrozenPersonaStore(store.dir).read('first')).toBe('A');
  expect(store.read('next')).toBe('B');
  const undo = store.write('first', 'C');
  expect(store.read('first')).toBe('C');
  undo();
  expect(store.read('first')).toBe('A');
  const freshUndo = store.write('new', '');
  expect(store.read('new')).toBe('');
  freshUndo();
  expect(store.read('new')).toBeNull();
  const file = store.pathFor('first');
  const saved = readFileSync(file, 'utf8');
  writeFileSync(file, saved.replace('first', 'other'));
  expect(() => store.read('first')).toThrow();
});

it('archives minimal legacy evidence by session before a later show replaces the live snapshot', async () => {
  const { LegacyPersonaEvidenceStore } = await import('../src/dsh/frozenPersona');
  const store = new LegacyPersonaEvidenceStore(dir());
  store.archive({ ...snapshot, roomId: 'private', unrelated: 'discard' });
  expect(store.read('old')).toEqual(snapshot);
  expect(store.read('other')).toBeNull();
  store.archive(snapshot);
  expect(() => store.archive({ ...snapshot, at: 201 })).toThrow();
  expect(store.read('old')).toEqual(snapshot);
});

it('validates Bilibili identity, honors frozen values including empty, and protects originals on failures', async () => {
  const { LegacyPersonaEvidenceStore } = await import('../src/dsh/frozenPersona');
  const root = dir();
  const store = new LegacyPersonaEvidenceStore(root);
  const bili = { platform: 'bilibili', sessionId: 'bili', robotEpoch: 'epoch', activeScript: { sessionId: 'bili', robotEpoch: 'epoch', script: { revision: 1, text: 'private speech', persona: 'A' } } };
  store.archive({ ...bili, activeScript: { ...bili.activeScript, robotEpoch: 'other' } });
  expect(store.read('bili')).toBeNull();
  store.archive(bili);
  expect(JSON.stringify(store.read('bili'))).not.toContain('private speech');
  expect((store.read('bili') as any).activeScript.script.persona).toBe('A');
  const frozen = new FrozenPersonaStore(root);
  frozen.write('old', '');
  store.archive(snapshot);
  expect(store.read('old')).toBeNull();
  const source = join(root, 'live.json');
  writeFileSync(source, JSON.stringify({ ...snapshot, sessionId: 'fail' }));
  const target = store.pathFor('fail');
  writeFileSync(target, 'unsafe', { mode: 0o644 });
  expect(() => store.archiveFile(source)).toThrow();
  expect(JSON.parse(readFileSync(source, 'utf8')).sessionId).toBe('fail');
});
