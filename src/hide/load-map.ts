import { mapModelSets, type MapId } from "../../shared/hide/maps";
import { createWorld } from "../../shared/hide/world";

// Request just the chosen level and its shared set of models.
export async function loadWorld(id: MapId) {
  const set = mapModelSets[id];
  const [level, catalogue] = await Promise.all([
    import(`../../shared/hide/${id}.json`),
    set === "office" ? import("../../shared/hide/models.json") : import(`../../shared/hide/${set}-models.json`),
  ]);
  return createWorld(level.default, catalogue.default);
}
