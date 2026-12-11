import { describe, expect, it } from 'vitest';
import { editVoiceGroup } from '../src/dsh/workbenchReconcileEdit';

const op = 'a'.repeat(24); const id = 'b'.repeat(64); const instance = 'c'.repeat(24);
const start = `{"schemaVersion":1,"opId":"${op}","kind":"service-start","instanceId":"${instance}","resourceId":"http://127.0.0.1:1234","state":"running","startedAt":100,"settledAt":null,"detail":null,"serviceId":"voice","installationId":"${id}","future": [ 1, 2 ]}`;
const unrelated = '{"schemaVersion":1,"opId":"other","kind":"voice-job","instanceId":null,"resourceId":null,"state":"running","startedAt":99,"settledAt":null,"detail":null}';
const input = `{ "extension" : [ 3, 4 ], "schemaVersion":1, "records": [\n${start},\n${unrelated}\n], "sessionCreates": [] }`;
describe('isolated voice group source edit', () => {
  it('changes only the three intended values, preserving other bytes', () => {
    const actual = editVoiceGroup(Buffer.from(input), op, id, 200, '系统重启后离线核对:fixture').toString();
    const expected = input.replace('"state":"running","startedAt":100,"settledAt":null,"detail":null', '"state":"settled","startedAt":100,"settledAt":200,"detail":"系统重启后离线核对:fixture"');
    expect(actual).toBe(expected);
  });
  it('rejects duplicate keys and mismatched stop identities', () => {
    expect(() => editVoiceGroup(Buffer.from(input.replace('"state":"running"', '"state":"unknown","state":"running"')), op, id, 200, 'test')).toThrow();
    const stop = start.replace(op, 'd'.repeat(24)).replace('service-start', 'service-stop').replace(instance, 'e'.repeat(24)).replace('"serviceId":"voice"', `"startOpId":"${op}","serviceId":"voice"`);
    expect(() => editVoiceGroup(Buffer.from(input.replace(unrelated, stop)), op, id, 200, 'test')).toThrow();
  });
});
