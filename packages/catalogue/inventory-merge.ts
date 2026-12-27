import { Database } from "bun:sqlite";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";

import { INV } from "./lib/paths";

const [out, ...parts] = Bun.argv.slice(2);
if (!(out && parts.length)) {
  console.error("usage: inventory-merge <new inventory dir> <partial scan dir>...");
  process.exit(1);
}
mkdirSync(`${out}/blobs`, { recursive: true });
copyFileSync(`${INV}/inventory.sqlite`, `${out}/inventory.sqlite`);
if (existsSync(`${INV}/music-red.json`)) copyFileSync(`${INV}/music-red.json`, `${out}/music-red.json`);
cpSync(`${INV}/blobs`, `${out}/blobs`, { preserveTimestamps: true, recursive: true });

const db = new Database(`${out}/inventory.sqlite`);
const max = (table: string) => db.query<{ n: number }, []>(`select coalesce(max(id), 0) n from ${table}`).get()!.n;
const columns = (table: string) => db.query<{ name: string }, []>(`select name from pragma_table_info('${table}')`).all().map((c) => c.name);
for (const part of parts) {
  cpSync(`${part}/blobs`, `${out}/blobs`, { recursive: true });
  db.run("attach ? as part", [`${part}/inventory.sqlite`]);
  db.transaction(() => {
    const old = "select id from albums where path in (select path from part.albums)";
    for (const t of ["tags", "pictures"]) db.run(`delete from ${t} where file_id in (select id from files where album_id in (${old}))`);
    for (const t of ["files", "extras"]) db.run(`delete from ${t} where album_id in (${old})`);
    db.run("delete from albums where path in (select path from part.albums)");
    const shift: Record<string, number> = { album_id: max("albums"), file_id: max("files") };
    for (const t of ["albums", "files", "tags", "pictures", "extras"]) {
      const cols = columns(t);
      const values = cols.map((c) => (c === "id" ? `id + ${shift[t === "albums" ? "album_id" : "file_id"]}` : c in shift ? `${c} + ${shift[c]}` : c));
      db.run(`insert into ${t} (${cols.join(", ")}) select ${values.join(", ")} from part.${t}`);
    }
  })();
  db.run("detach part");
}
const n = (sql: string) => Object.values(db.query<Record<string, number>, []>(sql).get()!)[0];
console.log(`${n("select count(*) from albums where collection = 'Music'")} albums, ${n("select count(*) from files")} files, ${n("select count(*) from files where error is not null")} errors, ${readdirSync(`${out}/blobs`).length} blobs`);
