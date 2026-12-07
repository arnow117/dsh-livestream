import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Packs } from '../src/body/packs';

const example = resolve('../../examples/character/characters/paper-star');
let root = '';
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = ''; });

describe('contributor character pack', () => {
  it('can be installed in an isolated user directory and discovered by the normal pack loader', () => {
    root = mkdtempSync(join(tmpdir(), 'dsh-character-example-'));
    cpSync(example, join(root, 'characters', 'paper-star'), { recursive: true });
    const packs = new Packs(join(root, 'empty-package'), root);
    expect(packs.list('characters')).toContainEqual({ id: 'paper-star', name: '纸星', builtin: false });
    const character = packs.character('paper-star');
    expect(character).toMatchObject({ format: 1, id: 'paper-star', renderer: 'image', image: { size: [400, 600], idle: 'star.svg' } });
    const image = readFileSync(join(packs.dir('characters', 'paper-star')!, character!.image!.idle), 'utf8');
    expect(image).toContain('<svg');
    expect(image).not.toMatch(/(?:\b(?:href|src)\s*=\s*['"]https?:|<script|<foreignObject)/i);
  });
});
