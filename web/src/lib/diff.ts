export interface DiffLine {
  kind: "same" | "added" | "removed";
  text: string;
}

/** Past this many line pairs, the changed part is shown as one removed and one added block. */
const MAX_PAIRS = 1_000_000;

/** Line-by-line changes from one text to another. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const same = (text: string): DiffLine => ({ kind: "same", text });
  const x = a.slice(start, a.length - end);
  const y = b.slice(start, b.length - end);
  return [...a.slice(0, start).map(same), ...middle(x, y), ...a.slice(a.length - end).map(same)];
}

function middle(x: string[], y: string[]): DiffLine[] {
  const removed = (text: string): DiffLine => ({ kind: "removed", text });
  const added = (text: string): DiffLine => ({ kind: "added", text });
  if (!x.length || !y.length || x.length * y.length > MAX_PAIRS) return [...x.map(removed), ...y.map(added)];
  // Longest common subsequence, from the end so the walk below goes forwards.
  const width = y.length + 1;
  const table = new Uint32Array((x.length + 1) * width);
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      table[i * width + j] = x[i] === y[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) {
      out.push({ kind: "same", text: x[i] });
      i++;
      j++;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) out.push(removed(x[i++]));
    else out.push(added(y[j++]));
  }
  return [...out, ...x.slice(i).map(removed), ...y.slice(j).map(added)];
}
