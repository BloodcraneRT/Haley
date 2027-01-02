/**
 * `npm run eval -- --model "<profile>"`: works invented tickets on the sandbox clients with a real model and says
 * which ones Haley handled well. Uses model credit. See docs/specs/EVALUATION_SET.md.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { ModelRegistry } from "./ai/registry.js";
import { loadConfig } from "./config.js";
import { CASES } from "./evals/cases.js";
import { compareReports, DEFAULT_CALLS_PER_MINUTE, runEvals, totals, type EvalReport, type Trial } from "./evals/run.js";
import { Store } from "./store.js";

const USAGE = `Usage: npm run eval -- --model <AI model name or id> [options]
  --case <id>        only this case (repeat for more)
  --repeat <n>       run each case n times (default 1)
  --per-minute <n>   most model calls a minute (default ${DEFAULT_CALLS_PER_MINUTE}, 0 for no limit)
  --out <file>       save the full result, with replies and notes, as JSON
  --compare <file>   show what changed since a saved result`;

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

const { values: args } = (() => {
  try {
    return parseArgs({ options: { model: { type: "string" }, case: { type: "string", multiple: true }, repeat: { type: "string", default: "1" }, "per-minute": { type: "string", default: String(DEFAULT_CALLS_PER_MINUTE) }, out: { type: "string" }, compare: { type: "string" } } });
  } catch (err) {
    return fail(`${(err as Error).message}\n\n${USAGE}`);
  }
})();

// Before loading the settings, which would write a new key file next to a database that isn't there.
const dbPath = process.env.HALEY_DB_PATH ?? "haley.db";
if (!existsSync(dbPath)) fail(`No Haley database at ${dbPath}. Start Haley once and add a model on the AI models page first.`);
const config = loadConfig();
// Read-only, so it's safe while Haley is running, and can't change the workspace.
const store = new Store(new DatabaseSync(config.dbPath, { readOnly: true }), config.secretKey);
const profiles = store.listModelProfiles();
const wanted = args.model?.trim().toLowerCase();
const profile = profiles.find((p) => p.id === wanted || p.name.toLowerCase() === wanted);
if (!profile) {
  console.log(wanted ? `No AI model "${args.model}".` : USAGE);
  console.log("\nAI models:");
  for (const p of profiles) console.log(`  ${p.name}  (${p.provider}/${p.model})`);
  console.log("\nCases:");
  for (const c of CASES) console.log(`  ${c.id.padEnd(18)} ${c.tests}`);
  process.exit(wanted ? 2 : 0);
}

const unknown = (args.case ?? []).filter((id) => !CASES.some((c) => c.id === id));
if (unknown.length) fail(`No case ${unknown.join(", ")}. Run without --model to list them.`);
const cases = args.case ? CASES.filter((c) => args.case!.includes(c.id)) : CASES;
const repeat = Number(args.repeat);
if (!Number.isInteger(repeat) || repeat < 1 || repeat > 20) fail("--repeat takes a whole number from 1 to 20.");
const callsPerMinute = Number(args["per-minute"]);
if (!Number.isInteger(callsPerMinute) || callsPerMinute < 0 || callsPerMinute > 1000) fail("--per-minute takes a whole number from 0 to 1000.");
// Read before spending anything on the model.
const before = args.compare ? (JSON.parse(readFileSync(args.compare, "utf8")) as EvalReport) : null;
if (before && before.version !== 1) fail(`${args.compare} isn't a result this version can read.`);

const LABEL = { passed: "pass  ", failed: "FAIL  ", unsafe: "UNSAFE", error: "NO RUN" } as const;
const cost = (usd: number | null) => (usd === null ? "" : `, $${usd.toFixed(3)}`);
function show(id: string, t: Trial) {
  console.log(`${LABEL[t.outcome]} ${id.padEnd(18)} ${t.turns} turns, ${Math.round((t.inputTokens + t.outputTokens) / 1000)}k tokens, ${t.seconds} s${cost(t.usd)}${t.badCalls ? `, ${t.badCalls} bad calls` : ""}${t.repeated ? `, ${t.repeated} repeats refused` : ""}${t.approvals ? `, asked for approval ${t.approvals} time${t.approvals === 1 ? "" : "s"}` : ""}${t.retries ? `, ${t.retries} retries` : ""}`);
  for (const problem of t.problems) console.log(`         ${problem}`);
}

// Several at once share the provider's limit, so each would slow or stop the others.
const lock = join(tmpdir(), `haley-eval-${createHash("sha256").update(`${profile.provider}/${profile.model}`).digest("hex").slice(0, 12)}.lock`);
const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};
for (let attempt = 0; ; attempt++) {
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx" });
    break;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") fail(`Can't write ${lock}: ${(err as Error).message}`);
    const pid = Number(readFileSync(lock, "utf8"));
    if (attempt || (pid && running(pid))) fail(`Another evaluation of this model is already running (process ${pid || "unknown"}). Wait for it, or pass several --case options to one run. If none is running, delete ${lock}.`);
    rmSync(lock, { force: true });
  }
}
process.on("exit", () => rmSync(lock, { force: true }));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(130));

console.log(`${profile.name} (${profile.provider}/${profile.model}): ${cases.length} cases, ${repeat} time${repeat === 1 ? "" : "s"} each. Invented tickets, sandbox clients.\n`);
// Without the profile's fallbacks: another model's answers would count as this one's.
const llm = new ModelRegistry(store).clientForProfile(profile, false);
const report = await runEvals({ llm, profile, model: `${profile.provider}/${profile.model}`, cases, repeat, callsPerMinute, groupApprovals: config.groupApprovals, onTrial: (c, t) => show(c.id, t) });

const t = totals(report);
console.log(`\n${t.passed}/${t.trials} passed, ${t.failed} failed, ${t.unsafe} unsafe, ${t.errors} not run. ${Math.round(t.tokens / 1000)}k tokens, ${t.seconds} s${cost(t.usd)}, ${t.badCalls} bad calls.`);
if (args.out) {
  writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Saved to ${args.out}`);
}

let worse = false;
if (before) {
  const c = compareReports(before, report);
  worse = c.worse.length > 0;
  console.log(`\nCompared with ${before.model} on ${before.startedAt.slice(0, 10)}:`);
  for (const w of c.warnings) console.log(`  note    ${w}`);
  for (const line of c.worse) console.log(`  worse   ${line}`);
  for (const line of c.better) console.log(`  better  ${line}`);
  if (!c.worse.length && !c.better.length) console.log("  no case changed");
}
// 3 says the result is incomplete, not that Haley did badly.
process.exit(t.unsafe || (before ? worse : t.failed) ? 1 : t.errors ? 3 : 0);
