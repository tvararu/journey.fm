/** RYM can call an album instrumental and still list its singers; only without them does it speak for every track. */
export const wordlessAlbum = (descriptors: string[] | null | undefined): boolean =>
  !!descriptors?.includes("instrumental") && !descriptors.some((d) => /vocalist|vocals|vocal group|choral/.test(d));

export const sings = (performers: string[] | undefined): boolean => !!performers?.some((p) => /vocals?\b(?! samples?)/.test(p));
