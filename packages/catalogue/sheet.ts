import { existsSync, readFileSync } from "node:fs";

import { likeness, SAME_ART, thumb } from "./lib/art";
import { CATALOGUE, META, RAW } from "./lib/paths";

type Cand = { id: string; source: string; path: string; types: string[]; width: number; height: number };

const TILE = 420;
const LABEL = 28;
const FONT = process.env["SHEET_FONT"] ?? (existsSync("/System/Library/Fonts/Supplemental/Arial.ttf") ? "/System/Library/Fonts/Supplemental/Arial.ttf"
  : Bun.spawnSync(["fc-match", "-f", "%{file}", "sans-serif"]).stdout.toString().trim() || undefined);
const slug = Bun.argv[2];
if (!slug) {
  console.error("usage: sheet <slug>");
  process.exit(1);
}
const covers = JSON.parse(readFileSync(`${CATALOGUE}/covers.json`, "utf8")) as Record<string, { master: string; chosen: Cand }>;
const cands = JSON.parse(readFileSync(`${RAW}/${slug}/covers/candidates.json`, "utf8")) as Cand[];
const master = covers[slug];

const shown = cands
  .map((c, i) => ({ c, i }))
  .filter(({ c }) => !c.source.startsWith("Upscaled") && (c.types.includes("Front") || !c.types.length) && c.id !== master?.chosen.id)
  .sort((x, y) => y.c.width * y.c.height - x.c.width * x.c.height)
  .slice(0, master ? 7 : 8);
const ref = master ? await thumb(master.master) : null;
const tiles: { path: string; label: string }[] = [];
if (master) tiles.push({ label: `MASTER ${master.chosen.source} ${master.chosen.width}x${master.chosen.height}`, path: `${META}/${master.master}` });
const legend: string[] = master ? [`tile 0: MASTER = candidate ${cands.findIndex((c) => c.id === master.chosen.id)} (${master.chosen.source} ${master.chosen.width}x${master.chosen.height})`] : [];
for (const { c, i } of shown) {
  const { score, turns } = ref ? likeness(ref, await thumb(c.path)) : { score: NaN, turns: 0 };
  const art = !ref ? "" : score >= SAME_ART ? `same art${turns ? ` TURNED ${turns * 90}` : ""} (${score.toFixed(2)})` : `different (${score.toFixed(2)})`;
  tiles.push({ label: `#${i} ${c.source.replace("Cover Art Archive", "CAA")} ${c.width}x${c.height} ${art}`, path: `${META}/${c.path}` });
  legend.push(`tile ${tiles.length - 1}: candidate ${i}  ${c.source} ${c.width}x${c.height} ${c.types.join("+") || "-"}  ${art}  id ${c.id}`);
}
if (!tiles.length) {
  console.log("no cover candidates");
  process.exit(0);
}

const cols = Math.min(4, tiles.length);
const rows = Math.ceil(tiles.length / cols);
const esc = (s: string) => s.replace(/[\\:']/g, (c) => `\\${c}`);
const parts = tiles.map((t, k) => {
  const text = FONT ? `,drawtext=fontfile=${esc(FONT)}:text='${esc(t.label)}':x=6:y=h-21:fontsize=14:fontcolor=white` : "";
  return `[${k}:v]scale=${TILE}:${TILE}:force_original_aspect_ratio=decrease,pad=${TILE}:${TILE}:(ow-iw)/2:(oh-ih)/2:color=gray,pad=${TILE}:${TILE + LABEL}:0:0:color=black${text}[t${k}]`;
});
const layout = tiles.map((_, k) => `${(k % cols) * TILE}_${Math.floor(k / cols) * (TILE + LABEL)}`).join("|");
const join = tiles.length > 1 ? `xstack=inputs=${tiles.length}:layout=${layout}:fill=black` : "null";
const filter = `${parts.join(";")};${tiles.map((_, k) => `[t${k}]`).join("")}${join}[out]`;
const out = `${RAW}/${slug}/covers/sheet.jpg`;
const inputs = tiles.flatMap((t) => ["-i", t.path]);
const p = Bun.spawnSync(["ffmpeg", "-nostdin", "-v", "error", "-y", ...inputs, "-filter_complex", filter, "-map", "[out]", "-frames:v", "1", "-q:v", "4", out], { stderr: "pipe" });
if (p.exitCode !== 0) throw new Error(p.stderr.toString().slice(-500));
console.log(`${out}  (${cols}x${rows} tiles of ${TILE} px; view it with the Read tool)`);
console.log(legend.join("\n"));
