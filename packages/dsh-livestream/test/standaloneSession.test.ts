import { expect, it } from 'vitest';
import { useStandaloneSession } from '../src/shared/sessionContext';

it('uses the standalone path only for an empty disabled or absent configuration without a store binding', () => {
  const empty = { enabled: false, cwd: '', skillSources: [], readRoots: [] };
  expect(useStandaloneSession(null, false)).toBe(true);
  expect(useStandaloneSession(empty, false)).toBe(true);
  expect(useStandaloneSession(empty, true)).toBe(false);
  expect(useStandaloneSession({ ...empty, enabled: true }, false)).toBe(false);
  expect(useStandaloneSession({ ...empty, cwd: '/saved' }, false)).toBe(false);
  expect(useStandaloneSession({ ...empty, readRoots: [{ path: '/saved', enabled: false }] }, false)).toBe(false);
});
