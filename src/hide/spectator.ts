import type { Player } from "../../shared/hide/world";

export function watchablePlayers(viewer: Player, players: Player[]) {
  const playing = players.filter(p => p.id !== viewer.id && p.online && p.alive);
  const teammates = playing.filter(p => p.hunter === viewer.hunter);
  return viewer.hunter ? teammates : teammates.concat(playing.filter(p => p.hunter));
}

export function visibleName(viewer: Player, target: Player) {
  return target.id !== viewer.id && (target.hunter || !viewer.hunter || !target.form || !target.alive);
}
