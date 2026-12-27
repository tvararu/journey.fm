import { existsSync, readFileSync } from "node:fs";

import { CATALOGUE, RECORDS } from "./paths";

export const TRIMS = `${RECORDS}/trims.jsonl`;
export type Trimmed = { file: string; samples: number; was: string; md5: string; from: number; to: number };
export type Trim = { album: string; slug: string; at: string; by: string; why: string; pause: number; tracks: Trimmed[] };

const RATE = 44100;

export const trims = (): Trim[] =>
  existsSync(TRIMS) ? readFileSync(TRIMS, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Trim) : [];

export function byDisc(slug: string): { path: string; discs: string[][] } {
  const rec = JSON.parse(readFileSync(`${CATALOGUE}/${slug}.json`, "utf8")) as { path: string; tracks: { file: string; fields: { disc?: { value: unknown } } }[] };
  const discs = new Map<number, string[]>();
  for (const t of rec.tracks) {
    const disc = Number(t.fields.disc?.value ?? 1) || 1;
    discs.set(disc, [...(discs.get(disc) ?? []), t.file]);
  }
  return { discs: [...discs].sort((a, b) => a[0] - b[0]).map(([, files]) => files), path: rec.path };
}

/** The inventory keeps the audio as it was scanned, so a file trimmed since then is still listed at its old length. */
export function durationNow(path: string): (f: { audio_md5?: string | null; duration: number }) => number {
  const cut = new Map(trims().filter((t) => t.album === path).flatMap((t) => t.tracks.map((x) => [x.was, (x.to - x.from) / RATE])));
  return (f) => cut.get(f.audio_md5 ?? "") ?? f.duration;
}
