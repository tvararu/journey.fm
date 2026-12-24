import { existsSync, readFileSync } from "node:fs";

import { CATALOGUE, RAW } from "./lib/paths";
import { dump } from "./lib/py";

const [slug, which, set, ...why] = Bun.argv.slice(2);
const id = set?.match(/^lrclib:(\d+)$/)?.[1];
if (!(slug && which && (id || set === "instrumental" || set === "none" || set === "clear"))) {
  console.error('usage: lyrics-set <slug> <track number | file> instrumental|none|clear|lrclib:<id> ["why"]');
  process.exit(1);
}
const rec = JSON.parse(readFileSync(`${CATALOGUE}/${slug}.json`, "utf8")) as { tracks: { file: string; fields: { track: { value: string } } }[] };
const t = rec.tracks.find((x) => x.file === which || x.fields.track.value === which);
if (!t) throw new Error(`no track ${which} in ${slug}`);
const p = `${RAW}/${slug}/lyrics-overrides.json`;
const all = (existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as { data: Record<string, unknown> }).data : {}) as Record<string, unknown>;
if (set === "clear") delete all[t.file];
else if (id) {
  const res = await fetch(`https://lrclib.net/api/get/${id}`, { headers: { "User-Agent": "journey.fm/0.1 ( private )" }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`LRCLIB has no entry ${id} (HTTP ${res.status})`);
  all[t.file] = { by: process.env["LYRICS_BY"] ?? "claude", result: await res.json(), set: "lrclib", why: why.join(" ") };
} else all[t.file] = { by: process.env["LYRICS_BY"] ?? "claude", set, why: why.join(" ") };
dump(p, { data: all, fetched: new Date().toISOString() });
console.log(`${slug} ${t.file}: ${set}; run resolve`);
