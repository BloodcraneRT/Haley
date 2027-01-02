import { diffLines } from "../lib/diff";

const MARK = { same: " ", added: "+", removed: "-" } as const;
const SPOKEN = { same: "", added: "Added: ", removed: "Removed: " } as const;

/** Two versions of a text, line by line. Shown as plain text, so nothing in it is rendered. */
export function Changes({ before, after }: { before: string; after: string }) {
  if (before === after) return <p className="muted">The text is the same.</p>;
  return (
    <div className="changes">
      {diffLines(before, after).map((line, i) => (
        <div key={i} className={`changes-line is-${line.kind}`}>
          <span aria-hidden="true">{MARK[line.kind]}</span>
          <span>
            <span className="sr-only">{SPOKEN[line.kind]}</span>
            {line.text}
          </span>
        </div>
      ))}
    </div>
  );
}
