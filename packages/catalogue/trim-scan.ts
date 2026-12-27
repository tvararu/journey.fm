import { readdirSync, readFileSync } from "node:fs";

import type { Edge, Scanned } from "../../tools/tagging/trim";
import { CATALOGUE, host, TAGGING } from "./lib/paths";
import { byDisc } from "./lib/trims";

const PARTS = 3;
const RATE = 44100;
const named = process.argv.slice(2);
const editions = JSON.parse(readFileSync(`${CATALOGUE}/editions.json`, "utf8")) as Record<string, unknown>;
const slugs = named.length ? named : readdirSync(CATALOGUE).map((n) => n.replace(/\.json$/, "")).filter((s) => s in editions);
const albums = slugs.map((slug) => ({ slug, ...byDisc(slug) }));

const script = `${host.meta}/tools/trim.ts`;
if (Bun.spawnSync(["scp", "-q", `${TAGGING}/trim.ts`, `${host.ssh}:${script}`]).exitCode !== 0) throw new Error("could not copy the script to the host");
const parts = await Promise.all(Array.from({ length: PARTS }, async (_, n) => {
  const job = { album: host.library, albums: albums.filter((_a, i) => i % PARTS === n), mode: "scan" };
  const p = Bun.spawn(["ssh", host.ssh, "nice", host.bun, script], { stderr: "inherit", stdin: Buffer.from(JSON.stringify(job)), stdout: "pipe" });
  const out = await new Response(p.stdout).text();
  if ((await p.exited) !== 0) throw new Error("the scan failed on the host");
  return JSON.parse(out) as Scanned[];
}));
const scanned = parts.flat();

/** Audible on both sides at a similar level, with nothing at all between. */
const broken = (a: Edge, b: Edge) => a.zeros >= RATE / 2 && a.before >= -52 && b.after >= -52 && Math.abs(a.before - b.after) <= 12 && b.lead <= RATE / 7;
const rows = scanned.filter((s) => !s.skipped).map((s) => {
  const joins = s.discs.flatMap((d) => d.slice(0, -1).map((a, i) => ({ a, b: d[i + 1] as Edge })));
  return { hits: joins.filter(({ a, b }) => broken(a, b)), joins: joins.length, slug: s.slug };
}).filter((r) => r.hits.length).sort((x, y) => y.hits.length - x.hits.length || x.slug.localeCompare(y.slug));
for (const r of rows) {
  console.log(`${r.slug}: ${r.hits.length} of ${r.joins} joins`);
  for (const { a, b } of r.hits) console.log(`    ${((a.zeros + b.lead) / RATE).toFixed(2)} s after ${a.file} (${a.before} dB, then ${b.after} dB)`);
}
const skipped = scanned.filter((s) => s.skipped);
console.log(`${scanned.length - skipped.length} albums read, ${rows.length} with a join that sounds cut in two${skipped.length ? `; ${skipped.length} skipped, not 44100/16/2 or unreadable` : ""}`);
