const NOT_NAMES = /^(mr|mrs|ms|miss|mx|dr|prof|sir|jr|sr|ii|iii|iv|md|phd|dds|dmd|rn|esq|cpa)$/;

/** Hyphens and apostrophes don't tell patterns apart: "smith-jones" and "smithjones" are the same name. */
const plain = (s: string) => s.toLowerCase().replace(/[-'’]/g, "");

/** A name's words in the order first to last, without titles, suffixes or notes in brackets. Empty when the letters have more than one usual spelling. */
function wordsOf(name: string): string[] {
  if (/[^\x00-\x7f]/.test(name.replace(/’/g, ""))) return [];
  const parts = name.replace(/\([^)]*\)|\[[^\]]*\]/g, " ").split(",")
    .map((part) => part.toLowerCase().split(/\s+/).map((w) => w.replace(/[^a-z0-9'’-]/g, "")).filter((w) => w && !NOT_NAMES.test(w)))
    .filter((words) => words.length);
  // "Whitfield, Dana"
  return (parts.length > 1 ? [...parts.slice(1), parts[0]] : parts).flat();
}

const PATTERNS: Record<string, (f: string, l: string) => string> = {
  first: (f) => f, last: (_, l) => l, "first.last": (f, l) => `${f}.${l}`, first_last: (f, l) => `${f}_${l}`, firstlast: (f, l) => f + l,
  flast: (f, l) => f[0] + l, "f.last": (f, l) => `${f[0]}.${l}`, firstl: (f, l) => f + l[0], "first.l": (f, l) => `${f}.${l[0]}`,
  "last.first": (f, l) => `${l}.${f}`, lastfirst: (f, l) => l + f, lastf: (f, l) => l + f[0],
};

/** What this person's address could be under a pattern. Any word after the first may be the last name; the usual one comes first. */
function spellings(pattern: string, name: string): string[] {
  const [first, ...rest] = wordsOf(name);
  const lasts = rest.reverse().flatMap((w) => [w, ...w.split("-").slice(1), w.split("-")[0]]).map(plain).filter(Boolean);
  return first && plain(first) ? [...new Set(lasts.map((l) => PATTERNS[pattern](plain(first), l)))] : [];
}

/**
 * Why a technician should look at a new account's address: most people at this client have addresses of one
 * kind, and this one is of another. Null when it fits, when the client has no clear pattern, when the usual address
 * is taken, or when the name doesn't say what the usual address would be.
 */
export function unusualAddress(address: string, name: string, existing: Array<{ address: string; name: string }>): string | null {
  const split = (a: string) => a.toLowerCase().split("@");
  const [local, domain] = split(address);
  const people = existing.map((p) => ({ name: p.name, address: p.address.toLowerCase(), local: plain(split(p.address)[0]), domain: split(p.address)[1] })).filter((p) => p.domain === domain);
  const uses = new Map<string, string[]>();
  let counted = 0;
  for (const p of people) {
    const fits = Object.keys(PATTERNS).filter((pattern) => spellings(pattern, p.name).includes(p.local));
    if (fits.length) counted++;
    for (const pattern of fits) uses.set(pattern, [...(uses.get(pattern) ?? []), p.address]);
  }
  const [pattern, examples] = [...uses].sort((a, b) => b[1].length - a[1].length)[0] ?? [];
  if (!pattern || !examples || examples.length < 3 || examples.length < counted * 0.75) return null;
  const usual = spellings(pattern, name);
  // A number at the end is how a second person with the same name is told apart.
  if (!usual.length || usual.includes(plain(local).replace(/\d+$/, "")) || people.some((p) => usual.includes(p.local))) return null;
  return `Most addresses here look like ${examples[0]}, so ${usual[0]}@${domain} would be usual. Check the address, because it's hard to change later.`;
}
