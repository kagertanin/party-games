import assert from "node:assert/strict";
import { test } from "node:test";
import type { Player } from "../shared/hide/world.js";
import { visibleName, watchablePlayers } from "../src/hide/spectator.js";

const hider: Player = { id: "h", name: "Шам", hunter: false, alive: true, online: true,
  x: 0, z: 0, yaw: 0, pitch: 0, form: "chair", facing: 0, ammo: 6 };
const hunter = { ...hider, id: "a", hunter: true, form: "" };

test("spectators follow live connected players and eliminated hunters cannot scout disguises", () => {
  const other = { ...hider, id: "h2" };
  const offline = { ...other, id: "old", online: false };
  const dead = { ...other, id: "found", alive: false };
  assert.deepEqual(watchablePlayers(dead, [hunter, other, offline, dead]), [other, hunter]);
  const eliminated = { ...hunter, id: "out", alive: false, ammo: 0 };
  assert.deepEqual(watchablePlayers(eliminated, [other, hunter, offline, eliminated]), [hunter]);
});

test("names identify exposed avatars and teammates without giving away disguised opponents", () => {
  assert.equal(visibleName(hunter, hider), false);
  assert.equal(visibleName(hunter, { ...hider, form: "" }), true);
  assert.equal(visibleName(hunter, { ...hider, alive: false }), true);
  assert.equal(visibleName(hider, { ...hider, id: "ally" }), true);
  assert.equal(visibleName(hider, hunter), true);
  assert.equal(visibleName(hider, hider), false);
});
