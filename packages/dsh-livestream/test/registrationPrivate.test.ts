import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { registrationReader } from '../src/dsh/registrationPrivate';

let dir = '';
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
it('projects only fixed fields and denies changes or unverified identity', async () => {
  dir = mkdtempSync(join(tmpdir(), 'private-reg-'));
  const config = { enabled: true, profile: 'fixture', identity: 'user_1', base: 'base_1', table: 'tbl_1', row: 'rec_1', fields: [{ id: 'fld_1', label: '姓名' }] };
  const file = join(dir, 'private-registration.json');
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const calls: string[][] = [];
  let verified = true;
  let returnedRow = 'rec_1';
  const reader = registrationReader(dir, async (args) => {
    calls.push(args);
    if (args.includes('status')) return { identity: 'user', verified, identities: { user: { openId: 'user_1' } } };
    return { ok: true, identity: 'user', data: {
      record_id_list: [returnedRow],
      field_id_list: ['fld_other', 'fld_1'],
      data: [['不允许', '合成数据']],
    } };
  });
  const snapshot = reader.capture(); expect(snapshot).not.toBeNull();
  expect(await reader.read(snapshot!, AbortSignal.timeout(1000))).toEqual([{ label: '姓名', value: '合成数据' }]);
  expect(calls.filter((args) => args.includes('+record-get'))).toHaveLength(1);
  expect(calls.find((args) => args.includes('+record-get'))).toContain('--field-id');
  verified = false; expect(await reader.read(snapshot!, AbortSignal.timeout(1000))).toBeNull();
  verified = true;
  returnedRow = 'rec_other';
  expect(await reader.read(snapshot!, AbortSignal.timeout(1000))).toBeNull();
  writeFileSync(file, JSON.stringify({ ...config, enabled: false }));
  expect(await reader.current(snapshot!, AbortSignal.timeout(1000))).toBe(false);
});
