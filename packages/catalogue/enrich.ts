import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { fetchJson, mb, REL_INC } from "./lib/fetch";
import { CATALOGUE, NO_RELEASE } from "./lib/paths";
import { py, truthy, updateJson } from "./lib/py";
import { load, save } from "./lib/raw";

type Relation = { url?: { resource: string } | null };
type Release = { "release-group": { id: string }; relations?: Relation[] };

const CHOICES = `${CATALOGUE}/editions.json`;
export const CREDITS_INC = "recordings+artist-credits+artist-rels+recording-level-rels+work-rels+work-level-rels";

export async function credits(slug: string, release: string): Promise<void> {
  save(slug, `mb_credits_${release}`, await mb(`release/${release}`, { inc: CREDITS_INC }));
}

export async function enrich(slug: string, path: string, release: string, how: string): Promise<string> {
  const cached = load(slug, `mb_release_${release}`) as Release | null;
  const rel = truthy(cached)
    ? cached!
    : save(slug, `mb_release_${release}`, await mb<Release>(`release/${release}`, { inc: REL_INC }))!;
  const rgid = rel["release-group"].id;
  const rgInc = "genres+tags+url-rels+artist-credits+ratings";
  const [rg] = await Promise.all([
    mb<Release>(`release-group/${rgid}`, { inc: rgInc }).then((d) => save(slug, `mb_rg_${rgid}`, d)!),
    credits(slug, release),
    fetchJson(`https://coverartarchive.org/release/${release}`, 0.5).then((d) => save(slug, `caa_release_${release}`, d)),
    fetchJson(`https://coverartarchive.org/release-group/${rgid}`, 0.5).then((d) => save(slug, `caa_rg_${rgid}`, d)),
  ]);
  const urls = [...(rel.relations ?? []), ...(rg.relations ?? [])].filter((r) => truthy(r.url)).map((r) => r.url!.resource);
  const first = (needle: string, re: RegExp) => {
    const u = urls.find((x) => x.includes(needle));
    return u === undefined ? null : re.exec(u)![1]!;
  };
  const dr = first("discogs.com/release/", /release\/(\d+)/);
  const dm = first("discogs.com/master/", /master\/(\d+)/);
  await Promise.all([
    dr && fetchJson(`https://api.discogs.com/releases/${dr}`, 2.6).then((d) => d && save(slug, `discogs_release_${dr}`, d)),
    dm && fetchJson(`https://api.discogs.com/masters/${dm}`, 2.6).then((d) => d && save(slug, `discogs_master_${dm}`, d)),
  ]);
  mkdirSync(dirname(CHOICES), { recursive: true });
  updateJson(CHOICES, (all) => {
    all[slug] = { path, release, release_group: rgid, discogs_release: dr, discogs_master: dm, how };
  });
  return [slug, rgid, "discogs", py(dr), py(dm), "urls", urls.length].join(" ");
}

/** An album MusicBrainz does not have: its fields come from the files, RED and RYM, and only the artist has an ID. */
async function withoutRelease(slug: string, path: string, how: string, artist: string | undefined): Promise<string> {
  const a = artist ? await mb<{ id: string; name: string; "sort-name": string }>(`artist/${artist}`, {}) : null;
  if (artist && !a) throw new Error(`no MusicBrainz artist ${artist}`);
  updateJson(CHOICES, (all) => {
    all[slug] = {
      path, release: NO_RELEASE, release_group: NO_RELEASE, discogs_release: null, discogs_master: null, how,
      artist_credit: a ? [{ name: a.name, artist: { id: a.id, name: a.name, "sort-name": a["sort-name"] } }] : [],
    };
  });
  return `${slug} no release, artist ${a?.name ?? "from the files"}`;
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  if (args[2] === NO_RELEASE && (args.length === 4 || (args.length === 5 && uuid.test(args[4]!)))) {
    console.log(await withoutRelease(args[0]!, args[1]!, args[3]!, args[4]));
    process.exit(0);
  }
  if (args.length !== 4 || !uuid.test(args[2]!)) {
    console.error("usage: enrich <slug> <path> <release-id (full MusicBrainz UUID)> <why> | enrich <slug> <path> none <why> [<artist-id>]");
    process.exit(1);
  }
  const [slug, path, release, how] = args as [string, string, string, string];
  console.log(await enrich(slug, path, release, how));
}
