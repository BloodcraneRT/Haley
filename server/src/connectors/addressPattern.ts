/** Lower case letters and digits only, so "Zoë O'Brien" compares as "zoe" and "obrien". */
const plain = (s: string) => s.normalize("NFD").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();

/** What the part before the @ would be for someone with this name, per pattern. Empty when there's no first and last name. */
function candidates(name: string): Map<string, string> {
  const words = name.trim().split(/\s+/).map(plain).filter(Boolean);
  if (words.length < 2) return new Map();
  const [f, l] = [words[0], words.at(-1)!];
  return new Map([
    ["first", f], ["last", l], ["first.last", `${f}.${l}`], ["first_last", `${f}_${l}`], ["first-last", `${f}-${l}`], ["firstlast", f + l],
    ["flast", f[0] + l], ["f.last", `${f[0]}.${l}`], ["firstl", f + l[0]], ["first.l", `${f}.${l[0]}`],
    ["last.first", `${l}.${f}`], ["lastfirst", l + f], ["lastf", l + f[0]],
  ]);
}

/**
 * Why a technician should look at a new account's address: most people at this client have addresses of one
 * kind, and this one is of another. Null when it fits, when the client has no clear pattern, or when the usual address is taken.
 */
export function unusualAddress(address: string, name: string, existing: Array<{ address: string; name: string }>): string | null {
  const [local, domain] = address.toLowerCase().split("@");
  const people = existing.map((p) => ({ ...p, address: p.address.toLowerCase() })).filter((p) => p.address.endsWith(`@${domain}`));
  const uses = new Map<string, string[]>();
  let counted = 0;
  for (const p of people) {
    const fits = [...candidates(p.name)].filter(([, part]) => p.address === `${part}@${domain}`);
    if (fits.length) counted++;
    for (const [pattern] of fits) uses.set(pattern, [...(uses.get(pattern) ?? []), p.address]);
  }
  const [pattern, examples] = [...uses].sort((a, b) => b[1].length - a[1].length)[0] ?? [];
  if (!pattern || !examples || examples.length < 3 || examples.length < counted * 0.75) return null;
  const usual = candidates(name).get(pattern);
  // A number at the end is how a second person with the same name is told apart.
  if (!usual || local.replace(/\d+$/, "") === usual || people.some((p) => p.address === `${usual}@${domain}`)) return null;
  return `Most addresses here look like ${examples[0]}, so ${usual}@${domain} would be usual for ${name}. Check the address, because it's hard to change later.`;
}
