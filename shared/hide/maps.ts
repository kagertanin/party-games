export const mapNames = {
  office: "Офис",
  house: "Дом",
  school: "Школа",
  woods: "Лес",
  market: "Рынок",
  theatre: "Театр",
} as const;
export type MapId = keyof typeof mapNames;
export const isMapId = (id: unknown): id is MapId =>
  typeof id === "string" && Object.hasOwn(mapNames, id);

/** Levels with the same model set share a single cacheable download. */
export const mapModelSets = {
  office: "office",
  house: "house",
  school: "school",
  woods: "woods",
  market: "house",
  theatre: "school",
} as const satisfies Record<MapId, MapId>;
