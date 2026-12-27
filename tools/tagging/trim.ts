import { copyFileSync, cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type Cut = {
  file: string;
  samples: number;
  md5: string;
  from: number;
  to: number;
  silence?: number;
  lead?: number;
  click?: { plain: number; cut: number };
  loudest?: number;
};
export type Plan = { pause: number; silence: number; start: number; evidence: string[]; discs: Cut[][] };
export type Edge = { file: string; zeros: number; lead: number; before: number; after: number };
export type Scanned = { slug: string; discs: Edge[][]; skipped?: string };
type Job = {
  mode: "plan" | "apply" | "verify" | "scan";
  albums?: { slug: string; path: string; discs: string[][] }[];
  album: string;
  out: string;
  backup: string;
  discs?: string[][];
  plan?: Plan;
  end?: number;
  start?: number;
};
type Track = { file: string; samples: number; md5: string; zeros: number; lead: number; pcm: Int16Array };

const RATE = 44100;
const SECTOR = 588;
const FRAME = 1152;
const ORDER = 24;
const CONTEXT = 4096;
const END_REACH = RATE / 100;
const START_REACH = 88;

const at = (a: ArrayLike<number>, i: number): number => a[i] ?? 0;

async function run(cmd: string[]): Promise<Buffer> {
  const p = Bun.spawn(cmd, { stderr: "pipe", stdout: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text()]);
  if ((await p.exited) !== 0) throw new Error(`${cmd[0]}: ${err.trim()}`);
  return Buffer.from(out);
}

async function each<T, R>(xs: T[], fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < xs.length) {
      const i = next++;
      out[i] = await fn(xs[i] as T);
    }
  }));
  return out;
}

const decode = (path: string): Promise<Buffer> =>
  run(["flac", "-dcs", "--force-raw-format", "--endian=little", "--sign=signed", path]);
const md5 = async (path: string): Promise<string> => (await run(["metaflac", "--show-md5sum", path])).toString().trim();

async function read(album: string, file: string): Promise<Track> {
  const path = `${album}/${file}`;
  const info = (await run(["metaflac", "--show-sample-rate", "--show-bps", "--show-channels", path])).toString().trim().split("\n").join("/");
  if (info !== `${RATE}/16/2`) throw new Error(`${file} is ${info}; only 44100/16/2 can hold pauses from a CD`);
  const raw = await decode(path);
  const pcm = new Int16Array(raw.buffer, raw.byteOffset, raw.length / 2);
  let end = pcm.length;
  while (end > 0 && pcm[end - 1] === 0) end--;
  let start = 0;
  while (start < pcm.length && pcm[start] === 0) start++;
  const samples = pcm.length / 2;
  return { file, lead: start >> 1, md5: await md5(path), pcm, samples, zeros: samples - Math.ceil(end / 2) };
}

/** Some discs carry the same few loud lone samples at the end of every track. */
function findMarks(tracks: Track[]): number {
  const [first, ...rest] = tracks;
  if (!first || rest.length < 2) return 0;
  const from = (t: Track, i: number) => at(t.pcm, 2 * (t.samples - t.zeros) - 1 - i);
  let n = 0;
  while (n < 4 * RATE && rest.every((t) => from(t, n) === from(first, n))) n++;
  return n >> 1 >= 64 ? n >> 1 : 0;
}

function findPause(tracks: Track[]): { pause: number; offset: number; padded?: boolean } | null {
  const counts = new Map<number, number>();
  for (const t of tracks) if (t.zeros > RATE / 2) counts.set(t.zeros, (counts.get(t.zeros) ?? 0) + 1);
  const [zeros, n] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? [0, 0];
  const all = tracks.map((t) => t.zeros).sort((a, b) => a - b);
  const least = at(all, 0);
  if (n < 3) return all.length >= 5 && least > RATE / 2 && at(all, all.length - 1) - least < SECTOR ? { offset: 0, padded: true, pause: least } : null;
  for (const unit of [2 * RATE, RATE, SECTOR]) {
    const pause = Math.round(zeros / unit) * unit;
    if (pause && Math.abs(pause - zeros) <= 1500) return { offset: pause - zeros, pause };
  }
  return null;
}

function sharedLead(discs: Track[][], silence: number): number {
  const leads = discs.flatMap((d) => d.slice(1).filter((_, i) => d[i]?.zeros === silence)).map((t) => t.lead);
  const [lead, n] = [...new Set(leads)].map((x) => [x, leads.filter((y) => y === x).length] as const).sort((a, b) => b[1] - a[1])[0] ?? [0, 0];
  return n >= 3 ? lead : 0;
}

function jump(t: Track, skip: number): number | null {
  const peak = (i: number) => Math.max(Math.abs(at(t.pcm, 2 * (skip + i))), Math.abs(at(t.pcm, 2 * (skip + i) + 1)));
  for (let i = 500; i < 3000; i++) {
    let before = 0;
    let after = 0;
    for (let k = 1; k <= 64; k++) before = Math.max(before, peak(i - k));
    for (let k = 0; k < 8; k++) after = Math.max(after, peak(i + k));
    if (peak(i) > before && after >= 64 && after >= 4 * before) return i;
  }
  return null;
}

function findDelay(discs: Track[][], pause: number, offset: number, evidence: string[]): number {
  const followers = discs.flatMap((d) => d.slice(1));
  const ends = discs.flatMap((d) => d.slice(0, -1)).map((t) => t.samples - pause);
  const whole = ends.filter((n) => Math.ceil(n / FRAME) * FRAME - n < SECTOR).length;
  const lossy = ends.length >= 5 && whole === ends.length;
  evidence.push(`${whole} of ${ends.length} lengths are whole MP3 frames cut to a CD sector${lossy ? ": the disc was made from MP3s" : ""}`);
  const jumps = followers.map((t) => jump(t, offset)).filter((x) => x !== null).sort((a, b) => a - b);
  const groups = jumps.map((x) => jumps.filter((y) => y >= x && y - x <= 4)).sort((a, b) => b.length - a.length);
  const best = groups[0] ?? [];
  const delay = best.length >= 2 ? (best[best.length >> 1] as number) : 0;
  evidence.push(delay ? `${best.length} tracks start abruptly ${delay} samples in` : "no shared abrupt start");
  if (lossy && delay) return delay;
  if (lossy) evidence.push("the encoder's delay is still at the start of each track: give it with --start");
  return 0;
}

function predictor(x: Float64Array): { a: Float64Array; usual: number } {
  const w = x.map((v, i) => v * Math.sin((Math.PI * (i + 0.5)) / x.length));
  const r = new Float64Array(ORDER + 1);
  for (let l = 0; l <= ORDER; l++) for (let i = l; i < w.length; i++) r[l] = at(r, l) + at(w, i) * at(w, i - l);
  let e = at(r, 0) * 1.00001 + 1;
  const a = new Float64Array(ORDER + 1);
  a[0] = 1;
  for (let i = 1; i <= ORDER; i++) {
    let k = at(r, i);
    for (let j = 1; j < i; j++) k += at(a, j) * at(r, i - j);
    k = -k / e;
    const b = a.slice();
    for (let j = 1; j < i; j++) a[j] = at(b, j) + k * at(b, i - j);
    a[i] = k;
    e *= 1 - k * k;
  }
  const all: number[] = [];
  for (let i = ORDER; i < x.length; i++) all.push(surprise((k) => at(x, k), a, i));
  all.sort((p, q) => p - q);
  return { a, usual: Math.max(8, at(all, Math.floor(all.length * 0.99))) };
}

function surprise(x: (i: number) => number, a: Float64Array, i: number): number {
  let v = 0;
  for (let j = 0; j <= ORDER; j++) v += at(a, j) * x(i - j);
  return Math.abs(v);
}

/** 1 is about as sharp as the sharpest moments of the music either side. */
function seam(a: Track, end: number, b: Track, start: number): { plain: number; cut: number; end: number; start: number } {
  const sides = [0, 1].map((c) => {
    const x = Float64Array.from({ length: CONTEXT }, (_, i) => at(a.pcm, 2 * (end - CONTEXT + i) + c));
    const y = Float64Array.from({ length: CONTEXT }, (_, i) => at(b.pcm, 2 * (start + i) + c));
    return { px: predictor(x), py: predictor(y), x, y };
  });
  const click = (e: number, s: number) => {
    let worst = 0;
    for (const { px, py, x, y } of sides) {
      const joined = (i: number) => (i < 0 ? at(x, CONTEXT - e + i) : at(y, s + i));
      for (let i = -2; i < ORDER; i++) {
        const vy = surprise(joined, py.a, i) / py.usual;
        worst = Math.max(worst, i < ORDER / 2 ? Math.min(surprise(joined, px.a, i) / px.usual, vy) : vy);
      }
    }
    return worst;
  };
  const plain = click(0, 0);
  let silent = true;
  for (let i = 2 * (end - 64); i < 2 * end; i++) if (Math.abs(at(a.pcm, i)) > 2) silent = false;
  if (silent || plain <= 1) return { cut: plain, end, plain, start };
  let best = { cost: Infinity, cut: plain, e: 0, s: 0 };
  for (let e = 0; e <= END_REACH; e++) {
    for (let s = 0; s <= START_REACH; s++) {
      const cut = click(e, s);
      const cost = Math.max(1, cut) * (1 + (1000 * (e + s)) / RATE / 10);
      if (cost < best.cost) best = { cost, cut, e, s };
    }
  }
  return { cut: best.cut, end: end - best.e, plain, start: start + best.s };
}

async function picture(name: string, out: string, a: Track, cutA: Cut, b: Track, cutB: Cut): Promise<void> {
  const part = (t: Track, from: number, to: number) => t.pcm.subarray(2 * Math.max(0, from), 2 * Math.min(t.samples, to));
  const side = 3 * RATE;
  const clips = {
    after: [part(a, cutA.to - side, cutA.to), part(b, cutB.from, cutB.from + side)],
    before: [part(a, cutA.to - side, a.samples), part(b, 0, cutB.from + side)],
    close: [part(a, cutA.to - RATE / 50, cutA.to), part(b, cutB.from, cutB.from + RATE / 50)],
    listen: [part(a, cutA.to - 4 * side, cutA.to), part(b, cutB.from, cutB.from + 4 * side)],
  };
  const raw = (k: string) => `${out}/${name}.${k}.raw`;
  for (const [k, xs] of Object.entries(clips)) writeFileSync(raw(k), Buffer.concat(xs.map((x) => Buffer.from(x.buffer, x.byteOffset, x.byteLength))));
  const input = (k: string) => ["-f", "s16le", "-ar", String(RATE), "-ac", "2", "-i", raw(k)];
  const spectrum = "showspectrumpic=s=1500x400:legend=0:scale=log:drange=110:win_func=hann";
  await run(["ffmpeg", "-nostdin", "-v", "error", "-y", ...input("before"), ...input("after"), ...input("close"), "-filter_complex",
    `[0]${spectrum}[p];[1]${spectrum}[q];[2]showwavespic=s=1500x400:split_channels=1[r];[p][q][r]vstack=inputs=3`, "-frames:v", "1", `${out}/${name}.png`]);
  await run(["ffmpeg", "-nostdin", "-v", "error", "-y", ...input("listen"), `${out}/${name}.flac`]);
  for (const k of Object.keys(clips)) rmSync(raw(k));
}

async function plan(job: Job): Promise<Plan> {
  const discs = await Promise.all((job.discs ?? []).map((files) => each(files, (f) => read(job.album, f))));
  const inner = discs.flatMap((d) => d.slice(0, -1));
  const marks = findMarks(discs.flat());
  for (const t of discs.flat()) t.zeros += marks;
  const found = job.end === undefined ? findPause(inner) : { offset: 0, padded: false, pause: job.end };
  if (!found) throw new Error(`no pause of the same length after at least three tracks; nothing to trim\nzero samples at each end: ${inner.map((t) => t.zeros).join(" ")}`);
  const { offset, padded, pause } = found;
  const silence = pause - offset;
  const most = Math.max(...inner.map((t) => t.zeros));
  const evidence = [padded ? `all ${inner.length} tracks before the last end with ${silence} to ${most} zero samples, less than a CD sector apart: all of them go` : `${inner.filter((t) => t.zeros >= silence).length} of ${inner.length} tracks before the last end with ${silence} zero samples, ${inner.filter((t) => t.zeros === silence).length} with exactly that`];
  if (marks) evidence.push(`every track ends with the same ${marks} samples, a few of them loud, before its last zeros: cut and counted as silence`);
  const leads = discs.flatMap((d) => d.slice(1)).map((t) => t.lead);
  const own = padded && job.start === undefined && Math.max(...leads) - Math.min(...leads) <= 16;
  if (own) evidence.push(`the next starts all have ${Math.min(...leads)} to ${Math.max(...leads)} zero samples: cut too`);
  const lead = job.end === undefined && !padded ? sharedLead(discs, silence) : 0;
  if (lead) evidence.push(`the same tracks are followed by ${lead} more zero samples at the next start`);
  const start = job.start ?? (padded ? 0 : Math.max(lead, offset + findDelay(discs, pause, offset, evidence)));
  rmSync(job.out, { force: true, recursive: true });
  mkdirSync(job.out, { recursive: true });
  const out: Cut[][] = [];
  for (const [n, disc] of discs.entries()) {
    const cuts: Cut[] = disc.map((t) => ({ file: t.file, from: 0, md5: t.md5, samples: t.samples, to: t.samples }));
    for (let i = 0; i + 1 < disc.length; i++) {
      const [a, b, ca, cb] = [disc[i] as Track, disc[i + 1] as Track, cuts[i] as Cut, cuts[i + 1] as Cut];
      if (a.zeros < silence || b.lead < offset) {
        evidence.push(`${a.file}: no such pause after it, left alone`);
        continue;
      }
      ca.silence = padded ? a.zeros : silence;
      cb.lead = own ? b.lead : start;
      const s = seam(a, a.samples - ca.silence, b, cb.lead);
      ca.to = s.end;
      cb.from = s.start;
      ca.click = { cut: s.cut, plain: s.plain };
      cb.loudest = b.pcm.subarray(0, 2 * cb.lead).reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    }
    const [last, end] = [disc.at(-1), cuts.at(-1)];
    if (marks && last && end) {
      end.silence = last.zeros;
      end.to = last.samples - last.zeros;
    }
    const label = (i: number) => String(i + 1).padStart(2, "0");
    await each(cuts.slice(0, -1).map((_, i) => i).filter((i) => cuts[i]?.click), (i) =>
      picture(`${discs.length > 1 ? `${n + 1}-` : ""}${label(i)}-${label(i + 1)}`, job.out, disc[i] as Track, cuts[i] as Cut, disc[i + 1] as Track, cuts[i + 1] as Cut));
    out.push(cuts);
  }
  return { discs: out, evidence, pause, silence, start };
}

const cutsOf = (job: Job): Cut[] => (job.plan?.discs ?? []).flat().filter((c) => c.from > 0 || c.to < c.samples);

async function sliced(original: string, cut: Cut, trimmed: string): Promise<string | null> {
  const [was, is] = await Promise.all([decode(original), decode(trimmed)]);
  if (was.length !== 4 * cut.samples) return `${cut.file}: the original has ${was.length / 4} samples, not ${cut.samples}`;
  return was.subarray(4 * cut.from, 4 * cut.to).equals(is) ? null : `${cut.file}: not the planned slice of the original`;
}

async function apply(job: Job): Promise<{ file: string; md5: string }[]> {
  const cuts = cutsOf(job);
  await each(cuts, async (c) => {
    if ((await md5(`${job.album}/${c.file}`)) !== c.md5) throw new Error(`${c.file} changed since the plan; nothing written`);
  });
  if (!existsSync(job.backup)) {
    mkdirSync(dirname(job.backup), { recursive: true });
    cpSync(job.album, job.backup, { preserveTimestamps: true, recursive: true });
  }
  await each(cuts, async (c) => {
    if ((await md5(`${job.backup}/${c.file}`)) !== c.md5) throw new Error(`${job.backup} holds other audio; nothing written`);
  });
  const fresh = (c: Cut) => `${job.out}/new/${c.file}`;
  rmSync(`${job.out}/new`, { force: true, recursive: true });
  const tags = (p: string) => run(["metaflac", "--export-tags-to=-", p]);
  const art = (p: string) => run(["metaflac", "--list", "--block-type=PICTURE", "--data-format=binary-headerless", p]);
  const done = await each(cuts, async (c) => {
    const source = `${job.album}/${c.file}`;
    mkdirSync(dirname(fresh(c)), { recursive: true });
    await run(["flac", "-8", "-V", "-s", `--skip=${c.from}`, `--until=${c.to}`, source, "-o", fresh(c)]);
    const wrong = await sliced(`${job.backup}/${c.file}`, c, fresh(c));
    if (wrong) throw new Error(`${wrong}; nothing written`);
    for (const part of [tags, art]) if (!(await part(source)).equals(await part(fresh(c)))) throw new Error(`${c.file}: tags or art differ; nothing written`);
    return { file: c.file, md5: await md5(fresh(c)) };
  });
  for (const c of cuts) {
    const near = `${job.album}/${dirname(c.file)}/.trim.tmp`;
    copyFileSync(fresh(c), near);
    renameSync(near, `${job.album}/${c.file}`);
  }
  rmSync(`${job.out}/new`, { force: true, recursive: true });
  return done;
}

const verify = async (job: Job): Promise<string[]> =>
  (await each(cutsOf(job), (c) => sliced(`${job.backup}/${c.file}`, c, `${job.album}/${c.file}`))).filter((x) => x !== null);

function level(x: Int16Array): number {
  let sum = 0;
  for (const v of x) sum += v * v;
  return sum ? Math.round(20 * Math.log10(Math.sqrt(sum / x.length) / 32768)) : -120;
}

async function edges(path: string, file: string): Promise<Edge | string> {
  const lines = (await run(["metaflac", "--show-sample-rate", "--show-bps", "--show-channels", "--show-total-samples", path])).toString().trim().split("\n");
  const samples = Number(lines[3]);
  if (lines.slice(0, 3).join("/") !== `${RATE}/16/2`) return lines.slice(0, 3).join("/");
  const pcm = async (...range: string[]) => {
    const raw = await run(["flac", "-dcs", "--force-raw-format", "--endian=little", "--sign=signed", ...range, path]);
    return new Int16Array(raw.buffer, raw.byteOffset, raw.length / 2);
  };
  const [tail, head] = await Promise.all([pcm(`--skip=${Math.max(0, samples - 10 * RATE)}`), pcm(`--until=${Math.min(samples, RATE)}`)]);
  let end = tail.length;
  while (end > 0 && tail[end - 1] === 0) end--;
  let start = 0;
  while (start < head.length && head[start] === 0) start++;
  const block = 2 * (RATE / 20);
  return { after: level(head.subarray(start, start + 2 * block)), before: level(tail.subarray(Math.max(0, end - block), end)), file, lead: start >> 1, zeros: (tail.length >> 1) - Math.ceil(end / 2) };
}

const scan = (job: Job): Promise<Scanned[]> => {
  let n = 0;
  return each(job.albums ?? [], async ({ discs, path, slug }) => {
    if (++n % 100 === 0) console.error(`${n} of ${job.albums?.length} albums`);
    try {
      const out: Edge[][] = [];
      for (const files of discs) {
        const row: Edge[] = [];
        for (const f of files) {
          const e = await edges(`${job.album}/${path}/${f}`, f);
          if (typeof e === "string") return { discs: [], skipped: e, slug };
          row.push(e);
        }
        out.push(row);
      }
      return { discs: out, slug };
    } catch (e) {
      return { discs: [], skipped: (e as Error).message.slice(0, 200), slug };
    }
  });
};

const job = (await Bun.stdin.json()) as Job;
try {
  console.log(JSON.stringify(await { apply, plan, scan, verify }[job.mode](job)));
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
