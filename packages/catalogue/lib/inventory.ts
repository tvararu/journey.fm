import { Database } from "bun:sqlite";

import { INV } from "./paths";
import { durationNow } from "./trims";

export type InvFile = { relpath: string; duration: number; tags: Record<string, string> };

export const inventory = (): Database => new Database(`${INV}/inventory.sqlite`, { readonly: true });

export function files(path: string): InvFile[] {
  const db = inventory();
  const rows = db
    .query<{ id: number; relpath: string; duration: number; audio_md5: string | null }, [string]>(
      "select f.id, f.relpath, f.duration, f.audio_md5 from files f join albums a on a.id = f.album_id where a.path = ? order by f.relpath",
    )
    .all(path);
  const now = durationNow(path);
  const tagq = db.query<{ k: string; value: string }, [number]>("select upper(key) k, value from tags where file_id = ?");
  return rows.map((r) => ({
    relpath: r.relpath,
    duration: now(r),
    tags: Object.fromEntries(tagq.all(r.id).map((t) => [t.k, t.value])),
  }));
}

export function discOf(relpath: string, tag: string | null | undefined): number | null {
  const named = /^(\d)[.-]\d{2}[.\s_-]/.exec(relpath.split("/").pop() ?? "")?.[1];
  const tagged = /^\d+/.exec(tag ?? "")?.[0];
  return named ? Number(named) : tagged ? Number(tagged) : null;
}
