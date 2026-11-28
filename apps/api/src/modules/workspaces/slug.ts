import { randomInt } from 'node:crypto';

export const SLUG_MAX = 48;
const FALLBACK = 'workspace';
const SUFFIX_LENGTH = 4;

/** Letters NFKD does not decompose into ASCII. */
const TRANSLITERATIONS: Record<string, string> = {
  đ: 'd',
  ð: 'd',
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
  ø: 'o',
  ł: 'l',
  þ: 'th',
  ı: 'i',
};

const trimDashes = (value: string) => value.replace(/^-+|-+$/g, '');

/** URL-safe slug from a workspace name: lowercase `[a-z0-9-]`, at most 48 chars, never empty. */
export function slugify(name: string): string {
  // NFKD first: compatibility characters such as `№` or `ﬁ` decompose into letters to lowercase.
  const ascii = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[đðßæœøłþı]/g, (ch) => TRANSLITERATIONS[ch]!)
    .replace(/[̀-ͯ]/g, '');
  const slug = trimDashes(trimDashes(ascii.replace(/[^a-z0-9]+/g, '-')).slice(0, SLUG_MAX));
  return slug || FALLBACK;
}

/** `base` + `-` + 4 random base36 chars, shortening `base` so the result stays within the cap. */
export function withSlugSuffix(base: string): string {
  const suffix = randomInt(36 ** SUFFIX_LENGTH)
    .toString(36)
    .padStart(SUFFIX_LENGTH, '0');
  const head = trimDashes(base.slice(0, SLUG_MAX - SUFFIX_LENGTH - 1));
  return `${head || FALLBACK}-${suffix}`;
}
