import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { matchMaker } from "@colyseus/core";
import { Client, type Room } from "colyseus.js";
import { startServer } from "../server/index.js";
import type { Snapshot } from "../shared/hide/world.js";

test("two clients agree on a completed walk when input is delayed and repeated", { timeout: 10000 }, async (t) => {
  const server = await startServer(0);
  const address = server.transport.server!.address();
  assert.ok(address && typeof address !== "string");
  const client = new Client("http://127.0.0.1:" + address.port);
  const rooms: Room[] = [];
  t.after(async () => {
    await Promise.allSettled(rooms.map(room => room.leave()));
    await server.gracefullyShutdown(false);
  });

  function observe(room: Room) {
    rooms.push(room);
    let latest: Snapshot | undefined;
    room.onMessage("view", (view: Snapshot) => { latest = view; });
    room.send("sync");
    return async (matches: (s: Snapshot) => boolean) => {
      for (let i = 0; i < 200; i++) {
        if (latest && matches(latest)) return latest;
        await wait(10);
      }
      return assert.fail("Timed out waiting for the expected movement snapshot");
    };
  }

  const hunter = await client.create("hide");
  assert.match(hunter.roomId, /^H[0-9A-F]{6}$/);
  const hunterView = observe(hunter);
  const hider = await client.joinById(hunter.roomId);
  const hiderView = observe(hider);
  await hunterView(v => v.players.length === 2);
  hunter.send("start");
  await hunterView(v => v.phase === "hide");
  // Skip the two-minute hiding period in this test server only.
  const game = matchMaker.getLocalRoomById(hunter.roomId) as unknown as { until: number };
  game.until = Date.now();
  const start = await hunterView(v => v.phase === "hunt");
  const player = (s: Snapshot) => s.players.find(p => p.id === hunter.sessionId)!;
  const command = { forward: 1, side: 0, yaw: player(start).yaw, pitch: 0 };
  const walk = { first: 1, inputs: Array(6).fill(command) };
  const stop = { ...command, forward: 0 };

  await wait(120);
  hunter.send("move", walk);
  hunter.send("move", walk);
  await wait(60);
  hunter.send("move", { first: 7, inputs: [stop] });
  const done = await hunterView(v => v.ack === 7);
  const distance = Math.hypot(player(done).x - player(start).x, player(done).z - player(start).z);
  assert.ok(Math.abs(distance - 0.46) < 1e-5, "six simulated steps at 4.6 m/s");
  const observed = await hiderView(v => v.now >= done.now + 200);
  assert.equal(player(observed).x, player(done).x);
  assert.equal(player(observed).z, player(done).z);
  assert.equal(observed.ack, 0, "each player receives only their own acknowledgement");
});

test("Hide lobby renames survive reconnect and disconnected seats can be kicked or skipped at start", { timeout: 10000 }, async (t) => {
  const server = await startServer(0);
  const address = server.transport.server!.address();
  assert.ok(address && typeof address !== "string");
  const api = new Client("http://127.0.0.1:" + address.port);
  const rooms = new Set<Room>();
  const views = new Map<Room, Snapshot>();
  t.after(async () => {
    await Promise.allSettled([...rooms].map(room => room.leave()));
    await server.gracefullyShutdown(false);
  });
  function follow(room: Room) {
    rooms.add(room);
    room.onLeave(() => rooms.delete(room));
    room.onMessage("view", (v: Snapshot) => views.set(room, v));
    room.send("sync");
    return room;
  }
  async function until(room: Room, check: (v: Snapshot) => boolean) {
    for (let n = 0; n < 200; n++) {
      const v = views.get(room);
      if (v && check(v)) return v;
      await wait(10);
    }
    assert.fail("No expected Hide lobby snapshot");
  }

  const host = follow(await api.create("hide", { name: "Шам" }));
  const guest = follow(await api.joinById(host.roomId, { name: "Шам" }));
  await until(guest, v => v.players.length === 2);
  guest.send("kick", { id: host.sessionId });
  host.send("rename", { name: "Ведущий Шам" });
  guest.send("rename", { name: "Второй Шам", id: host.sessionId });
  const names = await until(host, v => v.players.some(p => p.name === "Второй Шам")
    && v.players.some(p => p.name === "Ведущий Шам"));
  assert.equal(names.host, host.sessionId);
  assert.equal(names.players.find(p => p.id === guest.sessionId)?.hunter, false);

  async function disconnect(room: Room) {
    const token = room.reconnectionToken;
    room.connection.close();
    await until(host, v => v.players.some(p => p.id === room.sessionId && !p.online));
    return token;
  }
  const back = follow(await api.reconnect(await disconnect(guest)));
  await until(back, v => v.players.some(p => p.id === guest.sessionId && p.name === "Второй Шам" && p.online));

  const absent = follow(await api.joinById(host.roomId, { name: "Отключён" }));
  const removedToken = await disconnect(absent);
  host.send("kick", { id: absent.sessionId });
  await until(host, v => !v.players.some(p => p.id === absent.sessionId));
  await assert.rejects(api.reconnect(removedToken));

  const online = follow(await api.joinById(host.roomId));
  const expelled = new Promise<number>(resolve => online.onLeave(resolve));
  host.send("kick", { id: online.sessionId });
  assert.equal(await expelled, 4005);

  const late = follow(await api.joinById(host.roomId));
  const skippedToken = await disconnect(late);
  host.send("start");
  const started = await until(back, v => v.phase === "hide");
  assert.equal(started.players.length, 2);
  assert.equal(started.players.find(p => p.id === back.sessionId)?.name, "Второй Шам");
  await assert.rejects(api.reconnect(skippedToken));
});
