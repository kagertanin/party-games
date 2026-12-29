import assert from "node:assert/strict";
import { randomFillSync } from "node:crypto";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { matchMaker } from "@colyseus/core";
import { Client, type Room } from "colyseus.js";
import { PNG } from "pngjs";
import { startServer } from "../server/index.js";
import {
  DRAW_PICTURE_WAIT,
  DRAW_ROOM,
  DRAW_TIMES,
  drawIntro,
  type DrawView,
} from "../shared/draw.js";

test("picture delivery and the shared caption clock", { timeout: 15000 }, async t => {
  const server = await startServer(0);
  const address = server.transport.server!.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = "http://127.0.0.1:" + address.port;
  const sdk = new Client(endpoint);
  const clients: Room[] = [];
  t.after(async () => {
    await Promise.allSettled(clients.filter(r => r.connection.isOpen).map(r => r.leave()));
    await server.gracefullyShutdown(false);
  });

  const canvas = new PNG({ width: 640, height: 480 });
  randomFillSync(canvas.data, 0, 32768);
  const png = PNG.sync.write(canvas);
  assert.ok(png.length > 16384);

  function watch(room: Room) {
    clients.push(room);
    let view: DrawView;
    const copies: { path: string; bytes: Uint8Array }[] = [];
    room.onMessage("view", (v: DrawView) => { view = v; });
    room.onMessage("picture", message => copies.push(message));
    room.send("sync", { pictureGate: true });
    return {
      room, copies, get view() { return view; },
      play(type: string) { room.send("play", { type, epoch: view.epoch }); },
      async sync() {
        const before = view;
        room.send("sync", { pictureGate: true });
        await until(() => view !== before);
      },
    };
  }
  async function until(ready: () => boolean) {
    for (let i = 0; i < 300; i++) {
      if (ready()) return;
      await wait(10);
    }
    assert.fail("Timed out waiting for a drawing room update");
  }
  async function upload(path: string) {
    const response = await fetch(endpoint + path + "?v=1", {
      method: "POST", headers: { "Content-Type": "image/png" }, body: new Uint8Array(png),
    });
    assert.equal(response.status, 204);
  }
  async function startTurn() {
    const host = watch(await sdk.create(DRAW_ROOM, { name: "Host" }));
    const players = [host];
    for (const name of ["One", "Two"])
      players.push(watch(await sdk.joinById(host.room.roomId, { name })));
    await until(() => players.every(p => !!p.view?.avatarUpload));
    for (const p of players) {
      await upload(p.view.avatarUpload!);
      p.play("avatar");
    }
    await until(() => host.view.players.length === 3 && host.view.players.every(p => !!p.avatar));
    host.play("start");
    await until(() => players.every(p => p.view.phase === "drawing"));
    for (const p of players) {
      await upload(p.view.upload!);
      p.play("ready");
    }
    await until(() => players.every(p => p.view.phase === "captions"));
    assert.ok(players.every(p => p.view.picture && p.view.pictureFallback && p.view.deadline === 0));
    assert.deepEqual(new Set(host.view.loadingPlayers), new Set(players.map(p => p.view.you)));
    assert.ok(players.slice(1).every(p => p.view.loadingPlayers === undefined));
    const artist = players.find(p => p.view.you === p.view.artist)!;
    artist.room.send("pictureReady", artist.view.picture);
    await artist.sync();
    return { host, players, guessers: players.filter(p => p !== artist) };
  }

  await t.test("only the requester gets a copy, and slow decoding costs no answer time", async () => {
    const { guessers: [first, slow], players, host } = await startTurn();
    const path = first.view.picture!;
    const stale = first.view.players[0].avatar!;
    first.room.send("pictureReady", path);
    first.room.send("pictureReady", path);
    first.room.send("play", {
      type: "caption", text: "Слишком ранняя подпись", epoch: first.view.epoch,
    });
    await first.sync();
    slow.room.send("pictureReady", stale);
    slow.room.send("picture", stale);
    slow.room.send("picture", path);
    slow.room.send("picture", path);
    await until(() => slow.copies.length > 0);
    await slow.sync();
    assert.equal(slow.copies.length, 1);
    assert.equal(slow.copies[0].path, path);
    assert.deepEqual(Buffer.from(slow.copies[0].bytes), png);
    await wait(drawIntro("captions") + 50);
    assert.ok(players.every(p => p === slow || p.copies.length === 0));
    assert.equal(first.view.phase, "captions");
    assert.equal(first.view.done, false);
    assert.equal(first.view.ready, 0);
    assert.equal(slow.view.deadline, 0);
    assert.deepEqual(host.view.loadingPlayers, [slow.view.you]);
    const confirmedAt = Date.now();
    slow.room.send("pictureReady", path);
    await until(() => slow.view.deadline > 0 && first.view.deadline > 0);
    const deadline = slow.view.deadline;
    assert.ok(deadline >= confirmedAt + DRAW_TIMES.captions);
    assert.equal(first.view.deadline, deadline);
    first.room.send("pictureReady", path);
    await first.sync();
    assert.equal(first.view.deadline, deadline);
  });

  await t.test("an unconfirmed guesser leaving releases the clock", async () => {
    const { guessers: [first, leaving] } = await startTurn();
    first.room.send("pictureReady", first.view.picture);
    await first.sync();
    assert.equal(first.view.deadline, 0);
    await leaving.room.leave();
    await until(() => first.view.deadline > 0);
  });

  await t.test("only the current host can release the clock after the waiting period", async () => {
    const { host, players } = await startTurn();
    host.play("startClock");
    await host.sync();
    assert.equal(host.view.deadline, 0);
    const live = matchMaker.getLocalRoomById(host.room.roomId) as unknown as { startedAt: number };
    live.startedAt -= DRAW_PICTURE_WAIT + 1;
    const guest = players[1];
    guest.play("startClock");
    await guest.sync();
    assert.equal(guest.view.deadline, 0);
    await host.room.leave();
    await until(() => guest.view.host === guest.view.you);
    assert.ok(guest.view.loadingPlayers?.length);
    guest.play("startClock");
    await until(() => players.slice(1).every(p => p.view.deadline > 0));
  });
});
