import { expect, it } from 'vitest';
import { resolveCurrentProduct } from '../src/dsh/productQuestion';

it('resolves this item from the current catalog, never a model guess or an expired selection', () => {
  const items = [{ id: 'a', name: '二升', aliases: ['大桶'] }, { id: 'b', name: '五升', aliases: ['大桶'] }];
  const inputs = [{ participant: 'viewer', text: '这款多少钱？' }];
  expect(resolveCurrentProduct(inputs, items, 'a', 'b')).toEqual({ kind: 'item', id: 'a' });
  expect(resolveCurrentProduct(inputs, items, 'b', 'a')).toEqual({ kind: 'item', id: 'b' });
  expect(resolveCurrentProduct(inputs, items, null, 'a').kind).toBe('clarify');
  expect(resolveCurrentProduct(inputs, items, 'old-store', 'a').kind).toBe('clarify');
  expect(resolveCurrentProduct([{ participant: 'viewer', text: '大桶多少钱？' }], items, 'a', 'a').kind).toBe('clarify');
  expect(resolveCurrentProduct([{ participant: 'viewer', text: '五升多少钱？' }], items, 'a', 'b')).toEqual({ kind: 'item', id: 'b' });
});
