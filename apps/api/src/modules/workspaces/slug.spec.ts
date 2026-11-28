import { describe, expect, it } from 'vitest';
import { SLUG_MAX, slugify, withSlugSuffix } from './slug';

describe('slugify', () => {
  it('lowercases and turns runs of other characters into single dashes', () => {
    expect(slugify('Acme Corp')).toBe('acme-corp');
    expect(slugify('  Hello,   World!! ')).toBe('hello-world');
    expect(slugify('a--b__c')).toBe('a-b-c');
    expect(slugify('-Team 42-')).toBe('team-42');
  });

  it('strips diacritics and transliterates common letters', () => {
    expect(slugify('Café Crème')).toBe('cafe-creme');
    expect(slugify('Đội Ngũ Việt')).toBe('doi-ngu-viet');
    expect(slugify('Straße Øl Æble Łódź')).toBe('strasse-ol-aeble-lodz');
  });

  it('applies compatibility decomposition before lowercasing', () => {
    expect(slugify('№ 5')).toBe('no-5');
    expect(slugify('Ⅻ ﬁle')).toBe('xii-file');
  });

  it('falls back to "workspace" when nothing usable is left', () => {
    expect(slugify('看板')).toBe('workspace');
    expect(slugify('!!!')).toBe('workspace');
  });

  it('caps the length without leaving a trailing dash', () => {
    const slug = slugify(`${'a'.repeat(47)} b`);
    expect(slug).toBe('a'.repeat(47));
    expect(slugify('x'.repeat(80))).toHaveLength(SLUG_MAX);
  });
});

describe('withSlugSuffix', () => {
  it('appends a dash and 4 base36 characters and stays within the cap', () => {
    expect(withSlugSuffix('acme')).toMatch(/^acme-[a-z0-9]{4}$/);
    const long = withSlugSuffix('a'.repeat(SLUG_MAX));
    expect(long).toMatch(/^a{43}-[a-z0-9]{4}$/);
    expect(long).toHaveLength(SLUG_MAX);
  });

  it('does not leave a double dash when the cut lands on one', () => {
    const base = `${'a'.repeat(42)}-bbbbb`;
    expect(withSlugSuffix(base)).toMatch(/^a{42}-[a-z0-9]{4}$/);
  });
});
