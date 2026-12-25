import { appendFileSync, existsSync, readFileSync } from "node:fs";

import { OVERRIDES, type Override } from "./lib/overrides";
import { CATALOGUE } from "./lib/paths";
import { oneTrack } from "./lib/tracks";

const args = Bun.argv.slice(2);
const flag = (name: string, fallback: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? (args.splice(at, 2)[1] ?? fallback) : fallback;
};
const by = flag("--by", "claude");
const why = flag("--why", "");
const which = flag("--track", "");
const clear = args.includes("--clear");
if (clear) args.splice(args.indexOf("--clear"), 1);
const [slug, name, ...values] = args;
if (!(slug && name && (clear || values.length))) {
  console.error('usage: set <slug> <field> <value>... [--by deity] [--why "<reason>"] [--track <number | disc/number | file>] | set <slug> <field> --clear');
  process.exit(1);
}
const p = `${CATALOGUE}/${slug}.json`;
if (!existsSync(p)) {
  console.error(`no catalogue record for ${slug}; prepare it first`);
  process.exit(1);
}
const rec = JSON.parse(readFileSync(p, "utf8")) as {
  path: string; album: Record<string, { value?: unknown } | null>; tracks: { file: string; fields: Record<string, { value?: unknown } | null> }[];
};
const track = which ? oneTrack(rec.tracks, which) : null;
const fields = track?.fields ?? rec.album;
const placing = Boolean(track) && name === "position";
if (placing && !clear && !(values.length === 1 && /^\d+\/\S+$/.test(values[0]!))) {
  console.error("position is the MusicBrainz track this file holds, as disc/number");
  process.exit(1);
}
const current = placing ? { value: `${fields["disc"]?.value}/${fields["track"]?.value}` } : fields[name];
if (!current || !("value" in current)) {
  const names = Object.entries(fields).filter(([, f]) => f && "value" in f).map(([k]) => k);
  console.error(`no ${which ? "track" : "album"} field "${name}"; fields: ${names.join(", ")}`);
  process.exit(1);
}
if (typeof current.value === "string" && values.length > 1) {
  console.error(`${name} takes one value; quote it if it has spaces`);
  process.exit(1);
}
const value = clear ? null : Array.isArray(current.value) || values.length > 1 ? values : values[0]!;
const at = new Date().toLocaleString("sv-SE", { timeZone: "Europe/London" }).slice(0, 16);
appendFileSync(OVERRIDES, `${JSON.stringify({ album: rec.path, at, by, field: name, ...(track ? { track: track.file } : {}), value, why } satisfies Override)}\n`);
const r = Bun.spawnSync(["bun", `${import.meta.dir}/resolve.ts`, slug], { stdout: "ignore", stderr: "pipe" });
if (r.exitCode !== 0) throw new Error(`resolve failed: ${r.stderr.toString().slice(-400)}`);
console.log(`${rec.path}${track ? `/${track.file}` : ""}: ${name} ${clear ? "back to the sources" : `= ${JSON.stringify(value)} (${by})`}`);
