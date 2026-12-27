import { existsSync, readFileSync } from "node:fs";

import { RECORDS } from "./paths";

export const TRIMS = `${RECORDS}/trims.jsonl`;
export type Trimmed = { file: string; samples: number; was: string; md5: string; from: number; to: number };
export type Trim = { album: string; slug: string; at: string; by: string; why: string; pause: number; tracks: Trimmed[] };

const RATE = 44100;

export const trims = (): Trim[] =>
  existsSync(TRIMS) ? readFileSync(TRIMS, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Trim) : [];

/** The inventory keeps the audio as it was scanned, so a file trimmed since then is still listed at its old length. */
export function durationNow(path: string): (f: { audio_md5?: string | null; duration: number }) => number {
  const cut = new Map(trims().filter((t) => t.album === path).flatMap((t) => t.tracks.map((x) => [x.was, (x.to - x.from) / RATE])));
  return (f) => cut.get(f.audio_md5 ?? "") ?? f.duration;
}
