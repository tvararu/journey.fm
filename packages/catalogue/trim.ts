import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import type { Cut, Plan } from "../../tools/tagging/trim";
import { CATALOGUE, host, META, TAGGING } from "./lib/paths";
import { type Trim, TRIMS, trims } from "./lib/trims";

const usage = 'usage: trim <slug> [--end <samples>] [--start <samples>] | trim <slug> --apply --why "<why>" | trim <slug> --verify';
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { apply: { type: "boolean" }, end: { type: "string" }, start: { type: "string" }, verify: { type: "boolean" }, why: { type: "string" } },
});
const [slug] = positionals;
const count = (v: string | undefined): number | undefined => {
  if (v !== undefined && !/^\d+$/.test(v)) fail(usage);
  return v === undefined ? undefined : Number(v);
};
function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
if (!slug || positionals.length > 1 || (values.apply && (values.verify || !values.why?.trim())) || ((values.apply || values.verify) && (values.end || values.start))) fail(usage);
const record = `${CATALOGUE}/${slug}.json`;
if (!existsSync(record)) fail(`no album ${slug}`);
const album = JSON.parse(readFileSync(record, "utf8")) as { path: string; tracks: { file: string; fields: { disc?: { value: unknown } } }[] };
const { path } = album;
const dir = `${META}/trims/${slug}`;
const remote = `${host.meta}/trims/${slug}`;
const base = { album: `${host.library}/${path}`, backup: `${host.meta}/trim-backup/${path.replace(/^Music\//, "")}`, out: remote };

function command(cmd: string[], input?: string): string {
  const p = Bun.spawnSync(cmd, { stderr: "inherit", ...(input === undefined ? {} : { stdin: Buffer.from(input) }) });
  if (p.exitCode !== 0) process.exit(1);
  return p.stdout.toString();
}

function onHost<T>(job: object): T {
  const tools = `${host.meta}/tools`;
  command(["scp", "-q", `${TAGGING}/trim.ts`, `${host.ssh}:${tools}/trim.ts`]);
  return JSON.parse(command(["ssh", host.ssh, host.bun, `${tools}/trim.ts`], JSON.stringify({ ...base, ...job }))) as T;
}

const ms = (samples: number) => `${((1000 * samples) / 44100).toFixed(1)} ms`;

function show(p: Plan): void {
  console.log(`${path}\npause of ${p.pause} samples (${p.pause / 44100} s): cut ${p.silence} zeros from each end and ${p.start} samples (${ms(p.start)}) from each start after it`);
  for (const e of p.evidence) console.log(`  ${e}`);
  for (const c of p.discs.flat()) {
    const end = c.samples - c.to;
    const parts = [
      c.from ? `start -${ms(c.from)}, ${ms(c.from - p.start)} of it music; loudest sample before that ${c.loudest}` : "start kept",
      end ? `end -${(end / 44100).toFixed(4)} s, ${ms(end - p.silence)} of it music` : "end kept",
      c.click ? `click ${c.click.plain.toFixed(2)} -> ${c.click.cut.toFixed(2)}` : "",
    ];
    console.log(`${c.file}\n    ${parts.filter(Boolean).join("; ")}`);
  }
}

const planFile = `${dir}/plan.json`;
if (values.verify) {
  const last = trims().findLast((t) => t.slug === slug);
  if (!last) fail(`${slug} was never trimmed`);
  const problems = onHost<string[]>({ mode: "verify", plan: { discs: [last.tracks] } });
  console.log(problems.length ? `BAD ${slug}\n${problems.map((x) => `  ${x}`).join("\n")}` : `OK ${slug}: ${last.tracks.length} tracks are exact slices of the originals`);
  process.exit(problems.length ? 1 : 0);
}
if (trims().some((t) => t.slug === slug)) fail(`${slug} was trimmed before`);
if (values.apply) {
  if (!existsSync(planFile)) fail(`plan it first: trim ${slug}`);
  const plan = JSON.parse(readFileSync(planFile, "utf8")) as Plan;
  const done = new Map(onHost<{ file: string; md5: string }[]>({ mode: "apply", plan }).map((x) => [x.file, x.md5]));
  const tracks = plan.discs.flat().flatMap((c: Cut) => {
    const md5 = done.get(c.file);
    return md5 ? [{ file: c.file, from: c.from, md5, samples: c.samples, to: c.to, was: c.md5 }] : [];
  });
  const entry: Trim = { album: path, at: new Date().toISOString().slice(0, 16), by: "claude", pause: plan.pause, slug, tracks, why: values.why ?? "" };
  appendFileSync(TRIMS, `${JSON.stringify(entry)}\n`);
  console.log(`TRIMMED ${slug}: ${tracks.length} tracks; the originals are in ${base.backup}`);
  console.log(`next: resolve, verdict, write, write --verify, trim --verify, jellyfin refresh ${slug}`);
  process.exit(0);
}
const discs = new Map<number, string[]>();
for (const t of album.tracks) {
  const disc = Number(t.fields.disc?.value ?? 1) || 1;
  discs.set(disc, [...(discs.get(disc) ?? []), t.file]);
}
const [end, start] = [count(values.end), count(values.start)];
const plan = onHost<Plan>({ discs: [...discs].sort((a, b) => a[0] - b[0]).map(([, fs]) => fs), mode: "plan", ...(end === undefined ? {} : { end }), ...(start === undefined ? {} : { start }) });
mkdirSync(dir, { recursive: true });
command(["rsync", "-a", "--delete", `${host.ssh}:${remote}/`, `${dir}/`]);
writeFileSync(planFile, `${JSON.stringify(plan, null, 1)}\n`);
show(plan);
console.log(`\npictures (before, after, 20 ms either side) and previews: ${dir}`);
