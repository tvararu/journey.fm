import { META } from "./paths";

export type Cover = { id: string; source: string; path: string; types: string[]; width: number; height: number; note?: string | null };

const TIERS = ["Cover Art Archive (release)", "Cover Art Archive (same catalogue number)", "Cover Art Archive (release group)", "iTunes", "Deezer", "files (embedded)", "files (folder)"];
const MARRED = ["Medium", "Sticker", "Obi", "Spine", "Back", "Tray"];
const OTHER_DISC = /\b(live|bonus|dvd|blu-?ray)\b/i;
const SIDE = 128;
const N = 32;
export const SAME_ART = 0.85;
const SAME_TURNED = 0.92;

const CROPS: [number, number, number][] = [0.96, 0.92, 0.88, 0.84].flatMap((s) =>
  [0, 0.5, 1].flatMap((x) => [0, 0.5, 1].map((y): [number, number, number] => [x * (1 - s), y * (1 - s), s])));

export async function thumb(path: string): Promise<Uint8Array> {
  const p = Bun.spawn(["ffmpeg", "-nostdin", "-v", "error", "-i", `${META}/${path}`, "-vf", `scale=${SIDE}:${SIDE}:flags=area,format=gray`, "-frames:v", "1", "-f", "rawvideo", "-"], { stdout: "pipe", stderr: "ignore" });
  return new Uint8Array(await new Response(p.stdout).arrayBuffer());
}

function grid(t: Uint8Array, [x0, y0, s]: [number, number, number], turns = 0): Float64Array {
  const out = new Float64Array(N * N);
  const half = (s * SIDE) / N / 2;
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      let u = (i + 0.5) / N;
      let v = (j + 0.5) / N;
      for (let r = 0; r < turns; r++) [u, v] = [v, 1 - u];
      const [cx, cy] = [(x0 + u * s) * SIDE, (y0 + v * s) * SIDE];
      let sum = 0;
      let n = 0;
      for (let y = Math.max(0, Math.floor(cy - half)); y < Math.min(SIDE, cy + half); y++) {
        for (let x = Math.max(0, Math.floor(cx - half)); x < Math.min(SIDE, cx + half); x++) {
          sum += t[y * SIDE + x]!;
          n++;
        }
      }
      out[j * N + i] = n ? sum / n : 0;
    }
  }
  const mean = out.reduce((a, b) => a + b, 0) / out.length;
  const sd = Math.sqrt(out.reduce((a, b) => a + (b - mean) ** 2, 0) / out.length) || 1;
  return out.map((x) => (x - mean) / sd);
}

const correlate = (a: Float64Array, b: Float64Array) => a.reduce((s, x, i) => s + x * b[i]!, 0) / a.length;

export function likeness(a: Uint8Array, b: Uint8Array): { score: number; turns: number } {
  if (a.length !== SIDE * SIDE || b.length !== SIDE * SIDE) return { score: 0, turns: 0 };
  const whole = grid(b, [0, 0, 1]);
  const crops = CROPS.map((c) => grid(b, c));
  let best = { score: -1, turns: 0 };
  for (let turns = 0; turns < 4; turns++) {
    const mine = grid(a, [0, 0, 1], turns);
    let score = correlate(mine, whole);
    if (!turns || score > 0.3) {
      for (const c of crops) score = Math.max(score, correlate(mine, c));
      for (const c of CROPS) score = Math.max(score, correlate(grid(a, c, turns), whole));
    }
    if (score > best.score + (turns ? 0.1 : 0)) best = { score, turns };
  }
  return best;
}

export async function pickCover(cands: Cover[]): Promise<{ cover: Cover; edition: Cover; why: string } | null> {
  const ratio = (c: Cover) => Math.max(c.width, c.height) / Math.min(c.width, c.height);
  const long = (c: Cover) => Math.max(c.width, c.height);
  const usable = cands.filter((c) => TIERS.includes(c.source) && (c.types.includes("Front") || !c.types.length) && ratio(c) <= 1.2);
  const square = usable.filter((c) => ratio(c) <= 1.05);
  const fronts = square.length ? square : usable;
  const typed = (c: Cover) => Number(!c.types.includes("Front"));
  const marred = (c: Cover) => Number(c.types.some((t) => MARRED.includes(t)) || (c.source.startsWith("Cover Art Archive") && OTHER_DISC.test(c.note ?? "")));
  const bySize = (x: Cover, y: Cover) => y.width * y.height - x.width * x.height;
  fronts.sort((x, y) => marred(x) - marred(y) || TIERS.indexOf(x.source) - TIERS.indexOf(y.source) || typed(x) - typed(y) || bySize(x, y));
  const edition = fronts[0];
  if (!edition) return null;
  const thumbs = new Map<string, Promise<Uint8Array>>();
  const seen = (c: Cover) => thumbs.get(c.id) ?? thumbs.set(c.id, thumb(c.path)).get(c.id)!;
  const firstLike = async (c: Cover, others: Cover[]) => {
    for (const x of others) {
      const { score, turns } = likeness(await seen(c), await seen(x));
      if (score >= (turns ? SAME_TURNED : SAME_ART)) return { x, how: `likeness ${score.toFixed(2)}${turns ? `, turned ${turns * 90} degrees` : ""}` };
    }
    return null;
  };
  const digital = (c: Cover) => c.source === "iTunes" || c.source === "Deezer";
  const reach = (c: Cover) => Math.min(long(c), 3000) * (digital(c) ? 1.25 : 1);
  let cover = edition;
  let why = `auto-picked: ${cover.source} front, ${cover.width}x${cover.height}`;
  if (!edition.source.startsWith("files")) {
    const own = fronts.filter((x) => x.source.startsWith("files") && Math.min(x.width, x.height) >= 500).sort(bySize);
    const hit = await firstLike(edition, own);
    if (hit) {
      cover = hit.x;
      why = `auto-picked: the files' own ${cover.source} image ${cover.width}x${cover.height}, the same art as the ${edition.source} front (${hit.how}); deity prefers the art already in the files over scans`;
    }
  }
  if (long(cover) < 2000) {
    const from = cover;
    const big = fronts.filter((x) => long(x) > long(from) && !marred(x) && (from === edition || digital(x))).sort((x, y) => reach(y) - reach(x) || bySize(x, y));
    const hit = await firstLike(from, big);
    if (hit) {
      cover = hit.x;
      why = `auto-picked: ${cover.source} ${cover.width}x${cover.height}, the same art as the ${from.source} front (${from.width}x${from.height}, ${hit.how}) at full resolution`;
    }
  }
  return { cover, edition, why };
}
