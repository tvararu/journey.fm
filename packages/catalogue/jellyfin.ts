import { existsSync, readdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";

import { CATALOGUE } from "./lib/paths";

const base = process.env["JELLYFIN_URL"];
if (!base) throw new Error("JELLYFIN_URL is not set");
const device = hostname();
const auth = `MediaBrowser Client="journey", Device="${device}", DeviceId="journey-${device}", Version="1"`;
const login = await fetch(`${base}/Users/AuthenticateByName`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: auth },
  body: JSON.stringify({ Username: process.env["JELLYFIN_USERNAME"], Pw: process.env["JELLYFIN_PASSWORD"] }),
}).then((r) => r.json());
const H = { Authorization: `${auth}, Token="${login.AccessToken}"`, "Content-Type": "application/json" };

async function call(path: string, init: RequestInit = {}): Promise<any> {
  const r = await fetch(`${base}${path}`, { ...init, headers: H });
  if (!r.ok) throw new Error(`${init.method ?? "GET"} ${path}: ${r.status} ${await r.text()}`);
  return r.status === 204 ? null : r.json();
}

type Folder = { Name: string; ItemId: string; RefreshStatus?: string; RefreshProgress?: number; LibraryOptions: Record<string, unknown> };
const music = async () => ((await call("/Library/VirtualFolders")) as Folder[]).find((f) => f.Name === "Music")!;

async function refresh(): Promise<void> {
  const lib = await music();
  await call(`/Items/${lib.ItemId}/Refresh?Recursive=true&MetadataRefreshMode=Default&ImageRefreshMode=Default&ReplaceAllMetadata=true&ReplaceAllImages=false`, { method: "POST" });
  await Bun.sleep(5000);
  for (;;) {
    const f = await music();
    if (f.RefreshStatus !== "Active") break;
    console.log(`refreshing ${Math.round(f.RefreshProgress ?? 0)}%`);
    await Bun.sleep(30000);
  }
  console.log("refreshed");
  const { Items } = await call(`/Artists/AlbumArtists?userId=${login.User.Id}&ParentId=${lib.ItemId}`);
  for (const a of Items) {
    await call(`/Items/${a.Id}/Refresh?MetadataRefreshMode=Default&ImageRefreshMode=None&ReplaceAllMetadata=false&ReplaceAllImages=false`, { method: "POST" });
  }
  console.log(`queued ${Items.length} album artists`);
}

type Item = {
  Id: string; Name: string; Path?: string; AlbumArtist?: string; Genres?: string[]; PremiereDate?: string; CommunityRating?: number; Tags?: string[];
};
type Field = { value?: unknown } | null;
type Rec = { path: string; album: Record<string, Field> & { ratings?: { RYM?: { value: number } } } };

const record = (slug: string): Rec => {
  const p = `${CATALOGUE}/${slug}.json`;
  if (!existsSync(p)) throw new Error(`no catalogue record for ${slug}`);
  return JSON.parse(readFileSync(p, "utf8")) as Rec;
};
const everySlug = () => {
  const editions = JSON.parse(readFileSync(`${CATALOGUE}/editions.json`, "utf8")) as Record<string, unknown>;
  return readdirSync(CATALOGUE).map((n) => n.replace(/\.json$/, "")).filter((s) => s in editions);
};

async function albums(): Promise<Item[]> {
  const lib = await music();
  const q = "IncludeItemTypes=MusicAlbum&Recursive=true&Fields=Path,Genres,PremiereDate,CommunityRating,Tags";
  return (await call(`/Users/${login.User.Id}/Items?ParentId=${lib.ItemId}&${q}`)).Items;
}
const itemsOf = (rec: Rec, all: Item[]) => all.filter((a) => `${a.Path}/`.includes(`/${rec.path}/`));

/** What Jellyfin shows for an album that differs from its record. */
function differences(rec: Rec, items: Item[]): string[] {
  if (!items.length) return ["not in Jellyfin"];
  const value = (k: string) => rec.album[k]?.value;
  const list = (v: unknown) => (v == null ? [] : Array.isArray(v) ? v : [v]).map(String);
  const rating = rec.album.ratings?.RYM?.value;
  const out: string[] = [];
  const same = (what: string, shown: unknown, ours: unknown) => {
    if (JSON.stringify(shown) !== JSON.stringify(ours)) out.push(`${what}: ${JSON.stringify(shown)}, catalogue ${JSON.stringify(ours)}`);
  };
  for (const i of items) {
    if (items.length === 1) same("title", i.Name, value("title"));
    same("artist", i.AlbumArtist, value("album_artist"));
    same("genres", [...(i.Genres ?? [])].sort(), list(value("genre")).sort());
    same("first release", i.PremiereDate?.slice(0, String(value("original_date") ?? "").length), value("original_date") ?? undefined);
    same("rating", i.CommunityRating, rating === undefined ? undefined : Math.round(rating * 200) / 100);
  }
  return [...new Set(out)];
}

async function check(slugs: string[]): Promise<string[]> {
  const all = await albums();
  const wrong: string[] = [];
  for (const slug of slugs) {
    const rec = record(slug);
    const found = differences(rec, itemsOf(rec, all));
    if (found.length) wrong.push(slug);
    for (const d of found) console.log(`${slug}  ${d}`);
  }
  console.log(`${slugs.length - wrong.length} of ${slugs.length} albums match the catalogue`);
  return wrong;
}

async function refreshAlbums(slugs: string[]): Promise<void> {
  const all = await albums();
  for (const slug of slugs) {
    const items = itemsOf(record(slug), all);
    if (!items.length) console.log(`${slug}  not in Jellyfin`);
    for (const i of items) {
      await call(`/Items/${i.Id}/Refresh?Recursive=true&MetadataRefreshMode=FullRefresh&ImageRefreshMode=Default&ReplaceAllMetadata=true&ReplaceAllImages=false`, { method: "POST" });
    }
  }
  let left = slugs;
  for (let quiet = 0, before = -1; left.length && quiet < 6; ) {
    await Bun.sleep(5000);
    const now = await albums();
    left = left.filter((s) => differences(record(s), itemsOf(record(s), now)).length);
    quiet = left.length === before ? quiet + 1 : 0;
    before = left.length;
  }
  if ((await check(slugs)).length) process.exitCode = 1;
}

async function clear(): Promise<void> {
  const lib = await music();
  const user = login.User.Id;
  const { Items } = await call(`/Users/${user}/Items?ParentId=${lib.ItemId}&IncludeItemTypes=MusicAlbum&Recursive=true&Fields=Overview,Tags,ProviderIds`);
  let n = 0;
  for (const a of Items) {
    const stale = Object.keys(a.ProviderIds ?? {}).filter((k) => k.startsWith("AudioDb"));
    if (!a.Overview && !a.Tags?.length && !stale.length) continue;
    const item = await call(`/Users/${user}/Items/${a.Id}`);
    item.Overview = "";
    item.Tags = [];
    for (const k of stale) delete item.ProviderIds[k];
    await call(`/Items/${a.Id}`, { method: "POST", body: JSON.stringify(item) });
    n++;
  }
  console.log(`cleared ${n} of ${Items.length} albums`);
}

const HIDE_TAGS = ".itemTags { display: none !important; }";

async function options(): Promise<void> {
  const lib = await music();
  if (lib.LibraryOptions["PreferNonstandardArtistsTag"] === true) {
    console.log("PreferNonstandardArtistsTag already on");
  } else {
    await call("/Library/VirtualFolders/LibraryOptions", {
      method: "POST",
      body: JSON.stringify({ Id: lib.ItemId, LibraryOptions: { ...lib.LibraryOptions, PreferNonstandardArtistsTag: true } }),
    });
    console.log("PreferNonstandardArtistsTag on");
  }
  const branding = await call("/System/Configuration/branding");
  const css: string = branding.CustomCss ?? "";
  if (css.includes(HIDE_TAGS)) {
    console.log("tags already hidden in the web UI");
    return;
  }
  await call("/System/Configuration/branding", {
    method: "POST",
    body: JSON.stringify({ ...branding, CustomCss: css ? `${css}\n${HIDE_TAGS}` : HIDE_TAGS }),
  });
  console.log("tags hidden in the web UI");
}

const [cmd, ...slugs] = Bun.argv.slice(2);
if (cmd === "refresh") await (slugs.length ? refreshAlbums(slugs) : refresh());
else if (cmd === "check") process.exitCode = (await check(slugs.length ? slugs : everySlug())).length ? 1 : 0;
else if (cmd === "clear") await clear();
else if (cmd === "options") await options();
else {
  console.error("usage: jellyfin refresh [<slug>...] | check [<slug>...] | clear | options | test | plugin");
  process.exit(1);
}
