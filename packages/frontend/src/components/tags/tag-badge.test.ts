import { describe, expect, it } from 'vitest';
import { tagColorClass, tagColorIndex } from './tag-badge.js';

describe('tag color assignment', () => {
  it('assigns deterministic colors independent of case or whitespace', () => {
    expect(tagColorIndex('博士')).toBe(tagColorIndex(' 博士 '));
    expect(tagColorIndex('ML-Team')).toBe(tagColorIndex('ml-team'));
    expect(tagColorClass('博士')).toContain('dark:');
  });

  it('spreads common tags across distinct colors', () => {
    const names = ['博士', '硕士', '本科', '生物', '余涛', '熊伟', '靳院'];
    const distinct = new Set(names.map((name) => tagColorIndex(name)));
    expect(distinct.size).toBeGreaterThanOrEqual(5);
  });
});
