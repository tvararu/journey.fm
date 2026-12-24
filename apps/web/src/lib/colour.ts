const FIT = 192;
const TERMS = 10;

const terms = (r: number, g: number, b: number): number[] => [1, r, g, b, r * r, g * g, b * b, r * g, r * b, g * b];

async function pixels(path: string, size?: [number, number]): Promise<Uint8Array> {
  const scale = size ? ["-vf", `scale=${size[0]}:${size[1]}:flags=area+accurate_rnd+full_chroma_int`] : [];
  const p = Bun.spawn(["ffmpeg", "-nostdin", "-v", "error", "-i", path, ...scale, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { stderr: "pipe", stdout: "pipe" });
  const out = new Uint8Array(await new Response(p.stdout).arrayBuffer());
  if (await p.exited) throw new Error(`cannot read ${path}: ${(await new Response(p.stderr).text()).slice(0, 200)}`);
  return out;
}

function solve(a: number[][], y: number[]): number[] {
  const m = a.map((row, i) => [...row, y[i]!]);
  for (let i = 0; i < m.length; i++) {
    const top = m.reduce((best, row, j) => (j >= i && Math.abs(row[i]!) > Math.abs(m[best]![i]!) ? j : best), i);
    [m[i], m[top]] = [m[top]!, m[i]!];
    for (let j = 0; j < m.length; j++) {
      if (j === i) continue;
      const k = m[j]![i]! / m[i]![i]!;
      for (let c = i; c <= m.length; c++) m[j]![c]! -= k * m[i]![c]!;
    }
  }
  return m.map((row, i) => row[m.length]! / row[i]!);
}

/** For each channel, how much to add to a colour of `made` to get the colour `source` has there. */
function fit(source: Uint8Array, made: Uint8Array): number[][] {
  const a = Array.from({ length: TERMS }, () => new Array<number>(TERMS).fill(0));
  const y = [0, 1, 2].map(() => new Array<number>(TERMS).fill(0));
  for (let i = 0; i < made.length; i += 3) {
    const t = terms(made[i]! / 255, made[i + 1]! / 255, made[i + 2]! / 255);
    for (let j = 0; j < TERMS; j++) {
      for (let k = 0; k < TERMS; k++) a[j]![k]! += t[j]! * t[k]!;
      for (let c = 0; c < 3; c++) y[c]![j]! += t[j]! * (source[i + c]! - made[i + c]!);
    }
  }
  for (let j = 0; j < TERMS; j++) a[j]![j]! += made.length / 3e4;
  return y.map((v) => solve(a, v));
}

const shift = (a: Uint8Array, b: Uint8Array) => a.reduce((s, x, i) => s + Math.abs(x - b[i]!), 0) / a.length;

/** Gives an upscale the colours of the image it was made from. Returns the mean difference before and after, or null when it is left alone. */
export async function matchColour(source: string, made: string, size: [number, number], out = made): Promise<{ before: number; after: number } | null> {
  const [want, have, full] = await Promise.all([pixels(source, [FIT, FIT]), pixels(made, [FIT, FIT]), pixels(made)]);
  if (full.length !== size[0] * size[1] * 3) throw new Error(`${made} is not ${size.join("x")}`);
  const k = fit(want, have).map((c) => Float64Array.from(c));
  const apply = (px: Uint8Array) => {
    const to = new Uint8Array(px.length);
    for (let i = 0; i < px.length; i += 3) {
      const r = px[i]! / 255;
      const g = px[i + 1]! / 255;
      const b = px[i + 2]! / 255;
      for (let c = 0; c < 3; c++) {
        const w = k[c]!;
        const add = w[0]! + r * (w[1]! + w[4]! * r + w[7]! * g + w[8]! * b) + g * (w[2]! + w[5]! * g + w[9]! * b) + b * (w[3]! + w[6]! * b);
        const v = px[i + c]! + add;
        to[i + c] = v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
      }
    }
    return to;
  };
  const before = shift(want, have);
  const after = shift(want, apply(have));
  if (after > before - 0.2) return null;
  const p = Bun.spawn(["ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", size.join("x"), "-i", "-", "-frames:v", "1", "-compression_level", "3", "-f", "image2", "-c:v", "png", out], { stderr: "pipe", stdin: "pipe" });
  p.stdin.write(apply(full));
  await p.stdin.end();
  if (await p.exited) throw new Error((await new Response(p.stderr).text()).slice(0, 300));
  return { after, before };
}
