import { Room, type Client } from "@colyseus/core";
import { randomBytes } from "node:crypto";
import {
  copyRange,
  rad,
  type Player,
  type Input,
  type Phase,
  type Snapshot,
} from "../shared/hide/world.js";
import { isMapId, type MapId } from "../shared/hide/maps.js";
import { roomWorld, roundSpawn } from "./hide-worlds.js";
import { shotPath } from "../shared/hide/shot.js";
import { MAX_BATCH_STEPS, STEP_SECONDS } from "../shared/hide/movement.js";

import { nameError, normalizePlayerName } from "../shared/player-name.js";
import { HIDE_KICKED, defaultHideSettings, isHideSetting, validSetting } from "../shared/hide/settings.js";

const activeCodes = new Set<string>();

interface InputStream {
  ack: number;
  received: number;
  queue: Input[];
  credit: number;
  lastBatchAt: number;
}
function inputStream(): InputStream {
  return { ack: 0, received: 0, queue: [], credit: 0, lastBatchAt: 0 };
}
function readInput(v: Input | undefined): Input | undefined {
  if (!v || ![v.forward, v.side, v.yaw, v.pitch].every(Number.isFinite)) return;
  return { jump: Number.isSafeInteger(v.jump) && v.jump! > 0 ? v.jump : 0,
    forward: clamp(v.forward, -1, 1), side: clamp(v.side, -1, 1),
    yaw: v.yaw % (2 * Math.PI), pitch: clamp(v.pitch, -1.48, 1.48) };
}
const idle = (): Input => ({ forward: 0, side: 0, yaw: 0, pitch: 0 });
const clamp = (n: number, min: number, max: number) =>
  Math.max(min, Math.min(max, n));
export class HideRoom extends Room {
  maxClients = 12;
  private players = new Map<string, Player>();
  private reservations = new Map<string, ReturnType<Room["allowReconnection"]>>();
  private inputs = new Map<string, Input>();
  private streams = new Map<string, InputStream>();
  private shotAt = new Map<string, number>();
  private tauntAt = new Map<string, number>();
  private mapId: MapId = "office";
  private world = roomWorld(this.mapId);
  private settings = { ...defaultHideSettings };
  private history: { at: number; players: Player[] }[] = [];
  private phase: Phase = "lobby";
  private host = "";
  private until = 0;
  private winner = "";
  private ticks = 0;
  onCreate() {
    let code: string;
    do {
      code = "H" + randomBytes(3).toString("hex").toUpperCase();
    } while (activeCodes.has(code));
    this.roomId = code;
    activeCodes.add(code);
    this.onMessage("sync", (c) => this.sendView(c));
    this.onMessage("rename", (client, message) => {
      const member = this.players.get(client.sessionId);
      if (this.phase !== "lobby" || !member?.online) return;
      const name = normalizePlayerName(message?.name);
      if (!name) return client.send("feedback", nameError);
      member.name = name;
      this.publish();
    });
    this.onMessage("kick", (client, message) => {
      if (this.phase !== "lobby" || client.sessionId !== this.host || message?.id === this.host) return;
      if (typeof message?.id !== "string" || !this.players.has(message.id)) return;
      this.removePlayer(message.id);
      this.clients.find(other => other.sessionId === message.id)?.leave(HIDE_KICKED);
      this.publish();
    });
    this.onMessage("map", (client, choice) => {
      if (this.phase !== "lobby" || client.sessionId !== this.host || !isMapId(choice?.id)) return;
      this.mapId = choice.id;
      this.world = roomWorld(this.mapId);
      this.publish();
    });
    this.onMessage("settings", (client, change) => {
      if (this.phase !== "lobby" || client.sessionId !== this.host) return;
      const key = change?.key;
      if (!isHideSetting(key) || !validSetting(key, change.value)) return;
      this.settings[key] = change.value;
      this.publish();
    });
    this.onMessage("role", (c, v) => {
      if (this.phase !== "lobby" || typeof v?.hunter !== "boolean") return;
      if (v.id !== c.sessionId && this.host !== c.sessionId) return;
      const p = this.players.get(v.id);
      if (p) p.hunter = v.hunter;
      this.publish();
    });
    this.onMessage("start", (c) => {
      if (this.host !== c.sessionId || this.phase !== "lobby") return;
      const all = [...this.players.values()].filter(p => p.online);
      if (
        !all.some((p) => p.hunter) ||
        !all.some((p) => !p.hunter)
      )
        return;
      void this.lock();
      for (const member of this.players.values()) {
        if (!member.online) this.removePlayer(member.id);
      }
      let hunters = 0,
        hiders = 0;
      const placed: Player[] = [];
      for (const p of all) {
        const i = p.hunter ? hunters++ : hiders++;
        const spawn = roundSpawn(this.world, { ...p, form: "", y: 0 }, i, placed);
        Object.assign(p, {
          x: spawn.x,
          y: 0, vy: 0, lastJump: 0,
          z: spawn.z,
          yaw: spawn.yaw * rad,
          pitch: 0,
          facing: 0,
          form: "",
          alive: true,
          foundAt: 0,
          ammo: this.settings.shotsPerHunter,
        });
        placed.push(p);
        this.inputs.set(p.id, { ...idle(), yaw: p.yaw });
        this.streams.set(p.id, inputStream());
      }
      this.history = [];
      this.shotAt.clear();
      this.tauntAt.clear();
      this.phase = "hide";
      this.until = Date.now() + this.settings.hideSeconds * 1000;
      this.publish();
    });
    this.onMessage("again", (c) => {
      if (c.sessionId !== this.host || this.phase !== "results") return;
      const members = [...this.players.values()];
      const previous = members.map((p) => p.hunter),
        shift = Math.max(1, previous.filter(Boolean).length);
      members.forEach(
        (p, i) =>
          (p.hunter = previous[(i - shift + members.length) % members.length]),
      );
      this.phase = "lobby";
      this.winner = "";
      this.until = 0;
      void this.unlock();
      this.publish();
    });
    this.onMessage("input", (c, v) => {
      const p = this.players.get(c.sessionId);
      const input = readInput(v);
      if (!p || !this.active(p) || !input || this.streams.get(p.id)?.received) return;
      this.inputs.set(p.id, input);
    });
    this.onMessage("taunt", (c) => {
      const p = this.players.get(c.sessionId);
      const now = Date.now();
      if (!p || p.hunter || !this.active(p) || now - (this.tauntAt.get(p.id) ?? 0) < 2500) return;
      this.tauntAt.set(p.id, now);
      const location = [p.x, this.world.eye(p), p.z];
      for (const listener of this.clients) {
        if (this.phase === "hunt" || !this.players.get(listener.sessionId)?.hunter)
          listener.send("taunt", location);
      }
    });
    this.onMessage("move", (c, batch) => {
      const p = this.players.get(c.sessionId);
      if (!p || !this.active(p) || !Array.isArray(batch?.inputs) ||
          !batch.inputs.length || batch.inputs.length > MAX_BATCH_STEPS) return;
      const stream = this.streams.get(p.id)!;
      if (batch.first !== stream.received + 1) return;
      const inputs: Input[] = [];
      for (const raw of batch.inputs) {
        const input = readInput(raw);
        if (!input) return;
        inputs.push(input);
      }
      stream.lastBatchAt = Date.now();
      stream.received += inputs.length;
      stream.queue.push(...inputs);
      // Discard stale motion following a long WebSocket stall. The next ack
      // retires the skipped samples too; an old key press cannot run for seconds.
      if (stream.queue.length > 18) stream.queue.splice(0, stream.queue.length - 18);
    });
    this.onMessage("rotate", (client, step) => {
      const p = this.players.get(client.sessionId);
      if (!p || !this.active(p) || p.hunter || !p.form || (step !== 1 && step !== -1)) return;
      if (!this.world.turnDisguise(p, step, this.players.values()))
        client.send("feedback", "Для поворота отойдите от препятствия");
    });
    this.onMessage("use", (c, v) => {
      const p = this.players.get(c.sessionId);
      if (!p || !this.active(p)) return;
      const input = readInput(v?.aim) ?? this.inputs.get(p.id)!;
      p.yaw = input.yaw;
      p.pitch = input.pitch;
      if (p.hunter) {
        const now = Date.now();
        if (!p.ammo || now - (this.shotAt.get(p.id) ?? 0) < 240) return;
        this.shotAt.set(p.id, now);
        const at = clamp(
          Number.isFinite(v?.seen) ? v.seen : now,
          now - 300,
          now,
        );
        const past = [...this.history]
          .reverse()
          .find((h) => h.at <= at)?.players;
        const ray = this.world.target(p, past ?? [...this.players.values()]);
        const hit = this.players.get(ray.id);
        const found = Boolean(hit?.alive);
        const wrongProp = ray.prop >= 0 && this.world.models[this.world.level.props[ray.prop].id].disguise;
        let feedback = "Промах";
        if (hit && found) {
          hit.alive = false;
          hit.foundAt = now;
          feedback = "Найден игрок!";
        } else if (wrongProp) {
          p.ammo--;
          if (!p.ammo) {
            p.alive = false;
            p.foundAt = now;
          }
          feedback = "Обычный предмет · −1 жизнь";
        }
        const shot = shotPath(p, ray.distance, found ? ray.id : "", this.world.eye(p));
        if (wrongProp) shot.penalty = true;
        this.broadcast("shot", shot);
        c.send("feedback", feedback);
        this.checkEnd();
      } else {
        const t = this.world.target(p, [], copyRange);
        if (t.prop < 0)
          return c.send("feedback", "Подойдите и наведитесь на предмет");
        const prop = this.world.level.props[t.prop];
        if (!this.world.models[prop.id].disguise)
          return c.send("feedback", "Этот предмет нельзя скопировать. Наведитесь на другой.");
        const facing = (prop.yaw ?? 0) * rad;
        const next = { ...p, form: prop.id, facing, copiedFacing: facing };
        if (!this.world.fits(next, p.x, p.z, this.world.hiderColliders(next, this.players.values())))
          return c.send("feedback", "Для этого облика нужно другое место");
        Object.assign(p, next);
        c.send("feedback", "Облик скопирован");
      }
      this.publish();
    });
    this.setSimulationInterval((dt) => this.step(Math.min(dt, 100) / 1000), 50);
  }
  onDispose() {
    activeCodes.delete(this.roomId);
  }
  onJoin(c: Client, opts: { name?: unknown }) {
    if (this.phase !== "lobby") throw Error("Раунд уже начался.");
    const id = c.sessionId;
    const hunter = this.players.size === 0;
    this.players.set(id, {
      id,
      name:
        String(opts?.name ?? "Игрок")
          .trim()
          .slice(0, 24) || "Игрок",
      hunter,
      alive: true,
      online: true,
      x: 0,
      z: 0,
      yaw: 0,
      pitch: 0,
      facing: 0,
      form: "",
      ammo: this.settings.shotsPerHunter,
    });
    this.inputs.set(id, idle());
    this.streams.set(id, inputStream());
    if (!this.players.get(this.host)?.online) this.host = id;
    this.publish();
  }
  async onLeave(c: Client, consented: boolean) {
    const p = this.players.get(c.sessionId);
    if (!p) return;
    p.online = false;
    if (this.phase === "lobby" && this.host === p.id) {
      this.host = [...this.players.values()].find(other => other.online)?.id ?? p.id;
    }
    const stream = this.streams.get(p.id)!;
    stream.queue.length = 0;
    stream.ack = stream.received;
    stream.credit = 0;
    this.inputs.set(p.id, { ...idle(), yaw: p.yaw, pitch: p.pitch });
    this.publish();
    if (!consented) {
      const reservation = this.allowReconnection(c, "manual");
      this.reservations.set(p.id, reservation);
      const expiry = setTimeout(() => reservation.reject(new Error("Место освободилось.")), 90000);
      try {
        const resumed = await reservation;
        if (this.players.get(p.id) !== p) {
          resumed.leave(HIDE_KICKED);
          return;
        }
        p.online = true;
        if (!this.players.get(this.host)?.online) this.host = p.id;
        this.publish();
        return;
      } catch {
        if (this.players.get(p.id) !== p) return;
      } finally {
        clearTimeout(expiry);
        if (this.reservations.get(p.id) === reservation) this.reservations.delete(p.id);
      }
    }
    this.removePlayer(p.id);
    this.checkEnd();
    this.publish();
  }
  private removePlayer(id: string) {
    this.players.delete(id);
    this.inputs.delete(id);
    this.streams.delete(id);
    this.shotAt.delete(id);
    this.tauntAt.delete(id);
    this.reservations.get(id)?.reject(new Error("Место освободилось."));
    if (this.host === id) {
      this.host = [...this.players.values()].find(p => p.online)?.id ?? this.players.keys().next().value ?? "";
    }
  }
  private active(p: Player) {
    return (
      p.alive &&
      p.online &&
      (this.phase === "hunt" || (this.phase === "hide" && !p.hunter))
    );
  }
  private checkEnd() {
    if (this.phase !== "hunt" && this.phase !== "hide") return;
    const all = [...this.players.values()];
    if (!all.some((p) => !p.hunter && p.alive)) this.finish("Водящие");
    else if (!all.some((p) => p.hunter && p.ammo > 0)) this.finish("Прячущиеся");
  }
  private finish(winner: string) {
    this.winner = winner;
    this.phase = "results";
    this.until = 0;
  }
  private step(dt: number) {
    if (this.phase !== "hunt" && this.phase !== "hide") return;
    const now = Date.now();
    if (now >= this.until) {
      if (this.phase === "hide") {
        this.phase = "hunt";
        this.until = now + this.settings.huntSeconds * 1000;
      } else {
        this.finish("Прячущиеся");
        this.publish();
        return;
      }
    }
    for (const p of this.players.values()) {
      // Earlier movers already occupy their new positions for this server tick.
      const colliders = this.world.hiderColliders(p, this.players.values());
      if (this.active(p)) {
        const stream = this.streams.get(p.id)!;
        // Budget steps from elapsed SERVER time. Jitter may spend a small
        // accumulated budget, but sending more packets cannot increase speed.
        stream.credit = Math.min(12, stream.credit + dt / STEP_SECONDS);
        if (stream.received) {
          const count = Math.min(stream.queue.length, Math.floor(stream.credit + 1e-8));
          for (const input of stream.queue.splice(0, count)) {
            this.world.walk(p, input, STEP_SECONDS, colliders);
            this.inputs.set(p.id, input);
          }
          stream.credit = Math.max(0, stream.credit - count);
          stream.ack = stream.received - stream.queue.length;
          // A suspended tab stops producing inputs. Keep gravity authoritative
          // without extrapolating the player's last WASD or jump press.
          if (!count && ((p.y ?? 0) > 0 || p.vy) && now - stream.lastBatchAt > 250)
            this.world.walk(p, { ...idle(), yaw: p.yaw, pitch: p.pitch }, dt, colliders);
        } else {
          this.world.walk(p, this.inputs.get(p.id)!, dt, colliders);
        }
      } else if (!p.online && p.alive && (p.y ?? 0) > 0 && (this.phase === "hide" || this.phase === "hunt")) {
        this.world.walk(p, { ...idle(), yaw: p.yaw, pitch: p.pitch }, dt, colliders);
      }
    }
    this.history.push({
      at: now,
      players: [...this.players.values()].map((p) => ({ ...p })),
    });
    while (this.history[0].at < now - 500) this.history.shift();
    if (++this.ticks % 2 === 0) this.publish();
  }
  private sendView(c: Client) {
    const all = [...this.players.values()];
    const concealed =
      this.phase === "hide" && this.players.get(c.sessionId)?.hunter;
    const view: Snapshot = {
      settings: this.settings,
      mapId: this.mapId,
      ack: this.streams.get(c.sessionId)?.ack ?? 0,
      phase: this.phase,
      host: this.host,
      until: this.until,
      now: Date.now(),
      winner: this.winner,
      remaining: all.filter((p) => !p.hunter && p.alive).length,
      players: concealed ? all.filter((p) => p.hunter) : all,
    };
    c.send("view", view);
  }
  private publish() {
    for (const c of this.clients) this.sendView(c);
  }
}
