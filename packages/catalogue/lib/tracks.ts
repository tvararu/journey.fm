type Track = { file: string; fields: Record<string, { value?: unknown } | null> };

/** One track by its file, its number, or disc/number; a number that is on several discs is refused. */
export function oneTrack<T extends Track>(tracks: T[], which: string): T {
  const found = tracks.filter((t) => {
    const n = String(t.fields["track"]?.value);
    return t.file === which || n === which || `${t.fields["disc"]?.value}/${n}` === which;
  });
  if (found.length > 1) throw new Error(`track ${which} is on several discs; use disc/number or the file`);
  if (!found[0]) throw new Error(`no track ${which}`);
  return found[0];
}
