import { isMap, isSeq, parseDocument } from 'yaml';
import { decodeWorkbenchJournal } from './workbenchJournal';

/** Pure source edit for isolated verification. It performs no I/O or authorization. */
export function editVoiceGroup(bytes: Buffer, opId: string, installationId: string, settledAt: number, detail: string): Buffer {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  JSON.parse(text);
  const doc = parseDocument(text, { uniqueKeys: true, strict: true });
  if (doc.errors.length || !isMap(doc.contents)) throw new Error('invalid or ambiguous JSON');
  const recordsNode = doc.contents.get('records', true);
  if (!isSeq(recordsNode)) throw new Error('missing records');
  const records = decodeWorkbenchJournal(bytes).records;
  if (new Set(records.map(r => r.opId)).size !== records.length) throw new Error('duplicate operation id');
  const start = records.find(r => r.opId === opId);
  if (!start || start.kind !== 'service-start' || start.serviceId !== 'voice' || start.installationId !== installationId || !start.instanceId
    || !Number.isSafeInteger(start.startedAt) || start.startedAt <= 0 || !start.resourceId || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(start.resourceId)
    || Number(start.resourceId.split(':').pop()) > 65535 || start.state === 'settled') throw new Error('invalid original voice start');
  if (!Number.isSafeInteger(settledAt) || settledAt <= 0 || !detail) throw new Error('invalid settlement');
  const stops = records.filter(r => r.kind === 'service-stop' && r.startOpId === opId);
  if (stops.some(r => !/^[a-f0-9]{24}$/.test(r.opId) || r.serviceId !== 'voice' || r.installationId !== installationId || r.instanceId !== start.instanceId
    || !Number.isSafeInteger(r.startedAt) || r.startedAt <= 0 || (r.resourceId !== null && r.resourceId !== start.resourceId))) throw new Error('stop group mismatch');
  const ids = new Set([start, ...stops].filter(r => r.state !== 'settled').map(r => r.opId));
  const edits: { start: number; end: number; value: string }[] = [];
  recordsNode.items.forEach((node, index) => {
    if (!ids.has(records[index].opId)) return;
    if (!isMap(node)) throw new Error('invalid record node');
    for (const [key, value] of [['state', 'settled'], ['settledAt', settledAt], ['detail', detail]] as const) {
      const field = node.get(key, true);
      if (!field || !('range' in field) || !field.range || typeof field.range[0] !== 'number' || typeof field.range[1] !== 'number') throw new Error('missing edit range');
      edits.push({ start: field.range[0], end: field.range[1], value: JSON.stringify(value) });
    }
  });
  if (edits.length !== ids.size * 3) throw new Error('incomplete group');
  edits.sort((a, b) => b.start - a.start);
  let result = text;
  for (const edit of edits) result = result.slice(0, edit.start) + edit.value + result.slice(edit.end);
  return Buffer.from(result);
}
