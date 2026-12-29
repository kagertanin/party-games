import { HideAudio } from "./audio";
import { SoundWalls } from "./acoustics";
import type { Point } from "../../shared/hide/shot";
import * as T from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import {
  cameraBoom,
  copyRange,
  rad,
  direction,
  type HideWorld,
  type Player,
  type Snapshot,
  type Input,
} from "../../shared/hide/world";

import { mapModelSets, type MapId } from "../../shared/hide/maps";
import { sceneryPalette, lightScene } from "./scenery";
import type { MoveBatch } from "../../shared/hide/movement";
import { FoundEffect, ShotEffects, foundView, pistolArm } from "./shots";
import { revealDuration, type Shot } from "../../shared/hide/shot";
import { LocalMotion, RemoteMotion } from "./motion";
import { createNameTag } from "./name-tag";
import { visibleName } from "./spectator";

export async function createScene(
  canvas: HTMLCanvasElement,
  id: string,
  send: (batch: MoveBatch) => void,
  use: (aim: Input, seen: number) => void,
  world: HideWorld,
  mapId: MapId,
  signal: AbortSignal,
) {
  const { level, models, eye, target, cameraDistance } = world;
  const templates = new Map<string, T.Object3D>();
  const data = await fetch(
    new URL(`../../shared/hide/${mapModelSets[mapId]}-models.bin`, import.meta.url), { signal },
  ).then((r) => {
    if (!r.ok) throw Error("Модели карты не загрузились");
    return r.arrayBuffer();
  });
  const loader = new GLTFLoader();
  await Promise.all(
    Array.from(new Set(level.props.map(prop => prop.id)), async key => {
      const meta = models[key];
      const { scene: g } = await loader.parseAsync(
        data.slice(meta.offset, meta.offset + meta.length),
        "",
      );
      const box = new T.Box3().setFromObject(g),
        size = box.getSize(new T.Vector3()),
        center = box.getCenter(new T.Vector3());
      const holder = new T.Group();
      holder.add(g);
      g.position.sub(new T.Vector3(center.x, box.min.y, center.z));
      holder.scale.set(
        meta.size[0] / size.x,
        meta.size[1] / size.y,
        meta.size[2] / size.z,
      );
      templates.set(key, holder);
    }),
  );
  signal.throwIfAborted();
  const audio = new HideAudio(new SoundWalls(level.boxes));
  signal.addEventListener("abort", () => audio.reset(), { once: true });
  const renderer = new T.WebGLRenderer({
    canvas,
    antialias: false,
    powerPreference: "high-performance",
  });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1));
  const scene = new T.Scene();
  scene.background = new T.Color(0xc1dbe6);
  const camera = new T.PerspectiveCamera(72, 1, 0.035, 175);
  camera.rotation.order = "YXZ";
  const resize = new ResizeObserver(([entry]) => {
    const { width, height } = entry.contentRect;
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  });
  resize.observe(canvas);
  signal.addEventListener("abort", () => { resize.disconnect(); renderer.dispose(); }, { once: true });
  const sky = new T.HemisphereLight(0xfff3e0, 0xc3cbd5, 2);
  scene.add(sky);
  const sun = new T.DirectionalLight(0xffefd7, 2);
  sun.position.set(-18, 32, 22);
  scene.add(sun);
  lightScene(mapId, scene, sky, sun);
  const firstPerson = pistolArm();
  firstPerson.arm.position.set(0.23, -0.26, 0.02);
  camera.add(firstPerson.arm);
  scene.add(camera);
  const effects = new ShotEffects(scene);
  const recoilAt = new Map<string, number>();
  const boxGeo = new T.BoxGeometry(1, 1, 1),
    actor = new T.Group();
  function part(
    w: number,
    h: number,
    d: number,
    y: number,
    color: number,
    x = 0,
    z = 0,
  ) {
    const m = new T.Mesh(boxGeo, new T.MeshStandardMaterial({ color }));
    m.scale.set(w, h, d);
    m.position.set(x, y, z);
    actor.add(m);
  }
  part(0.46, 0.66, 0.31, 0.97, 0x298983);
  part(0.34, 0.35, 0.33, 1.5, 0xedbf98);
  part(0.36, 0.1, 0.35, 1.7, 0x44445c);
  for (const x of [-0.13, 0.13]) part(0.19, 0.62, 0.23, 0.32, 0x354256, x);
  // Bake the level's static lighting into its vertices. Disguises reuse the same geometry.
  const sunlight = sun.position.clone().normalize();
  const normal = new T.Vector3();
  const vertexColor = new T.Color();
  const light = new T.Color();
  const batches = new Map<
    string,
    { pieces: T.BufferGeometry[]; material: T.MeshBasicMaterial }
  >();
  const disguises = new Map<string, T.Group>();
  const disguiseKey = (form: string, yaw: number) =>
    form + ":" + Math.round((yaw / rad) * 1000);
  function collect(obj: T.Object3D, disguise?: T.Group) {
    obj.updateMatrixWorld(true);
    obj.traverse((node) => {
      if (!(node instanceof T.Mesh) || !(node.material instanceof T.MeshStandardMaterial))
        return;
      const source = node.material;
      // Compact rooms of geometry can be culled independently by the camera.
      const key = [
        Math.floor(obj.position.x / 10), Math.floor(obj.position.z / 10),
        source.side, source.transparent, source.opacity, source.depthWrite,
      ].join(":");
      let batch = batches.get(key);
      if (!batch) {
        const material = new T.MeshBasicMaterial({
          vertexColors: true, side: source.side, transparent: source.transparent,
          opacity: source.opacity, depthWrite: source.depthWrite,
        });
        batch = { material, pieces: [] };
        batches.set(key, batch);
      }
      const geometry = node.geometry.clone().applyMatrix4(node.matrixWorld);
      const normals = geometry.getAttribute("normal");
      const sourceColors = geometry.getAttribute("color");
      const colors = new Float32Array(normals.count * 3);
      for (let i = 0; i < normals.count; i++) {
        normal.fromBufferAttribute(normals, i);
        const diffuseSun = Math.max(0, normal.dot(sunlight)) * sun.intensity;
        light.copy(sky.groundColor).lerp(sky.color, normal.y * 0.5 + 0.5)
          .multiplyScalar(sky.intensity);
        light.r += sun.color.r * diffuseSun;
        light.g += sun.color.g * diffuseSun;
        light.b += sun.color.b * diffuseSun;
        light.multiply(source.color).multiplyScalar((1 - 0.45 * source.metalness) / Math.PI);
        if (source.vertexColors && sourceColors) light.multiply(vertexColor.fromBufferAttribute(sourceColors, i));
        light.toArray(colors, i * 3);
      }
      geometry.setAttribute("color", new T.BufferAttribute(colors, 3));
      for (const name of Object.keys(geometry.attributes))
        if (name !== "position" && name !== "color") geometry.deleteAttribute(name);
      if (!geometry.index)
        geometry.setIndex(Array.from({ length: normals.count }, (_, i) => i));
      batch.pieces.push(geometry);
      if (disguise) disguise.add(new T.Mesh(geometry, batch.material));
    });
  }
  const materials = new Map<string, T.MeshStandardMaterial>();
  for (const b of level.boxes) {
    const key = b.mat + ":" + b.tint;
    if (!materials.has(key)) {
      const color = new T.Color(sceneryPalette[b.mat] ?? 0xeeeeee);
      if (b.tint) color.multiply(new T.Color().fromArray(b.tint));
      materials.set(
        key,
        new T.MeshStandardMaterial({
          color,
          transparent: b.mat === "glass" || b.mat === "water",
          opacity: b.mat === "glass" ? 0.28 : b.mat === "water" ? 0.62 : 1,
          depthWrite: b.mat !== "glass" && b.mat !== "water",
          roughness: 0.9,
        }),
      );
    }
    const mesh = new T.Mesh(boxGeo, materials.get(key));
    mesh.position.fromArray(b.at);
    mesh.rotation.y = (b.yaw ?? 0) * rad;
    mesh.scale.fromArray(b.size);
    collect(mesh);
  }
  for (const p of level.props) {
    const obj = new T.Group();
    obj.add(templates.get(p.id)!.clone());
    obj.position.fromArray(p.at);
    obj.rotation.y = (p.yaw ?? 0) * rad;
    const key = disguiseKey(p.id, obj.rotation.y);
    if (models[p.id].disguise && !disguises.has(key)) {
      const disguise = new T.Group();
      collect(obj, disguise);
      // The baked vertices are in world coordinates. Restore the prop's local
      // coordinate system before attaching this template to a moving player.
      disguise.matrix.copy(obj.matrixWorld).invert();
      disguise.matrixAutoUpdate = false;
      disguises.set(key, disguise);
    } else {
      collect(obj);
    }
  }
  for (const batch of batches.values()) {
    const geometry = mergeGeometries(batch.pieces);
    if (!geometry) throw Error("Не удалось объединить модели карты");
    scene.add(new T.Mesh(geometry, batch.material));
  }
  batches.clear();
  let view: Snapshot | undefined,
    self: Player | undefined,
    yaw = 0,
    pitch = 0,
    phase = "",
    renderedTime = 0;
  let jumpPress = 0;
  let watching = "";
  let skipReveal = false;
  let showingTarget = false;
  let canCopy = false;
  let nextGuideCheck = 0;
  let suggestedProp = -1;
  const guide = new T.LineSegments(new T.EdgesGeometry(boxGeo), new T.LineBasicMaterial({ color: 0xffc452 }));
  guide.visible = false;
  scene.add(guide);
  let boomLength = cameraBoom;
  let lastCameraFrame = 0;
  const reticle = canvas.parentElement!.querySelector<HTMLElement>(".hide-aim")!;
  const aimPoint = new T.Vector3();
  const viewDirection = new T.Vector3();
  let prediction: LocalMotion | undefined;
  const remotes = new RemoteMotion();
  type Actor = {
    obj: T.Group; form: string; name: string; tag: ReturnType<typeof createNameTag>; weapon?: ReturnType<typeof pistolArm>; found?: FoundEffect;
  };
  const actors = new Map<string, Actor>();
  let revealView: ReturnType<typeof foundView> | undefined;
  let lastHit: Shot | undefined;
  let receivedAt = performance.now();
  function shot(event: Shot) {
    audio.shot(event);
    const now = performance.now();
    if (event.hit === id) lastHit = event;
    const muzzle = event.shooter === id ? firstPerson.muzzle : actors.get(event.shooter)?.weapon?.muzzle;
    effects.show(event, muzzle, now);
    recoilAt.set(event.shooter, now);
  }
  const keys = new Set<string>();
  let touchX = 0,
    touchY = 0;
  const input = (): Input => ({
    side: T.MathUtils.clamp(Number(keys.has("KeyD")) - Number(keys.has("KeyA")) + touchX, -1, 1),
    forward: T.MathUtils.clamp(Number(keys.has("KeyW")) - Number(keys.has("KeyS")) + touchY, -1, 1),
    yaw,
    pitch,
    jump: jumpPress,
  });
  function flush() {
    let batch;
    while ((batch = prediction?.takeBatch())) send(batch);
  }
  function sample(now: number) {
    if (prediction && !document.hidden) prediction.advanceTo(input(), now);
  }
  // Rendering can stall on a slow GPU. Transmit accumulated input independently
  // and let render frames, key events and the sender all share one time cursor.
  const sender = window.setInterval(() => {
    sample(performance.now());
    flush();
  }, 50);
  signal.addEventListener("abort", () => clearInterval(sender), { once: true });
  function action() {
    sample(performance.now());
    flush();
    use(input(), renderedTime || view?.now || 0);
  }
  function jump(now = performance.now()) {
    if (!prediction) return;
    sample(now);
    jumpPress++;
    flush();
  }
  function stop() {
    sample(performance.now());
    keys.clear();
    touchX = touchY = 0;
    flush();
  }
  window.addEventListener("blur", stop, { signal });
  document.addEventListener("visibilitychange", () => {
    prediction?.resetClock(performance.now());
    if (document.hidden) { stop(); audio.reset(); }
  }, { signal });
  let pointerClickAt = -Infinity;
  document.addEventListener("pointerlockchange", () => {
    if (!document.pointerLockElement) stop();
  }, { signal });
  function looking(dx: number, dy: number, now: number) {
    sample(now);
    yaw -= dx * 0.0025;
    pitch = T.MathUtils.clamp(pitch - dy * 0.0025, -1.48, 1.48);
  }
  window.addEventListener("mousemove", (e) => {
    if (document.pointerLockElement !== canvas) return;
    // Chromium can report a click at the locked cursor as a move to (0, 0),
    // even before pointerlockchange. Preserve intentional flicks in either axis.
    if (Math.abs(e.timeStamp - pointerClickAt) < 120 &&
        Math.hypot(e.movementX, e.movementY) > 48 &&
        Math.abs(e.movementX + e.clientX) <= 1 && Math.abs(e.movementY + e.clientY) <= 1) return;
    looking(e.movementX, e.movementY, e.timeStamp);
  }, { signal });
  const movementKeys = new Set(["KeyW", "KeyA", "KeyS", "KeyD"]);
  window.addEventListener("keydown", (e) => {
    if (!prediction || e.repeat || e.target instanceof HTMLInputElement) return;
    if (movementKeys.has(e.code) && !keys.has(e.code)) {
      sample(e.timeStamp);
      keys.add(e.code);
    }
    if (e.code === "Space") {
      e.preventDefault();
      jump(e.timeStamp);
    }
    if (e.code === "KeyE") action();
  }, { signal });
  window.addEventListener("keyup", (e) => {
    if (!keys.has(e.code)) return;
    sample(e.timeStamp);
    keys.delete(e.code);
    flush();
  }, { signal });
  canvas.addEventListener("mousedown", (e) => {
    if (!prediction || e.button !== 0 || matchMedia("(pointer:coarse)").matches) return;
    pointerClickAt = e.timeStamp;
    if (document.pointerLockElement !== canvas) {
      canvas.requestPointerLock()?.catch(() => {});
      return;
    }
    if (self?.hunter) {
      action();
    }
  }, { signal });
  let touch: { id: number; x: number; y: number } | undefined;
  canvas.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "mouse") {
      canvas.setPointerCapture(e.pointerId);
      touch = { id: e.pointerId, x: e.clientX, y: e.clientY };
    }
  }, { signal });
  canvas.addEventListener("pointermove", (e) => {
    if (touch?.id === e.pointerId) {
      looking(e.clientX - touch.x, e.clientY - touch.y, e.timeStamp);
      touch.x = e.clientX;
      touch.y = e.clientY;
    }
  }, { signal });
  canvas.addEventListener("pointerup", () => (touch = undefined), { signal });
  function update(v: Snapshot) {
    const me = v.players.find((p) => p.id === id);
    if (!me) return;
    if (v.phase === "lobby" && phase !== "lobby") audio.reset();
    if (me.alive) {
      watching = "";
      skipReveal = false;
      revealView = undefined;
      lastHit = undefined;
    }
    const active = me.alive && (v.phase === "hunt" || (v.phase === "hide" && !me.hunter));
    if (!prediction || !active) {
      if (!self || v.phase === "lobby" || (v.phase === "hide" && phase !== "hide")) {
        yaw = me.yaw;
        pitch = me.pitch;
      }
      self = { ...me };
      prediction = active ? new LocalMotion(world, me, v.ack, v.players) : undefined;
      prediction?.resetClock(performance.now());
      jumpPress = me.lastJump ?? 0;
      if (me.alive || phase === "lobby") lastCameraFrame = 0;
      keys.clear();
      touchX = touchY = 0;
    } else {
      prediction.reconcile(me, v.ack, v.players);
      self = prediction.pose(input());
    }
    remotes.push(v, performance.now());
    receivedAt = performance.now();
    phase = v.phase;
    view = v;
  }
  let frameId = 0;
  function frame() {
    frameId = requestAnimationFrame(frame);
    const now = performance.now();
    if (
      !view || !self || document.hidden ||
      !(phase === "hunt" || phase === "results" || (phase === "hide" && !self.hunter))
    ) return;
    if (prediction) {
      const i = input();
      prediction.advanceTo(i, now);
      self = prediction.pose(i);
    }
    renderedTime = remotes.at(now);
    const serverNow = view.now + now - receivedAt;
    const canWatch = !self.alive && phase === "hunt" &&
      (skipReveal || self.hunter || serverNow - (self.foundAt ?? 0) >= revealDuration);
    const watched = canWatch && view.players.find(p => p.id === watching && p.alive && p.online);
    showingTarget = Boolean(watched);
    const follow = watched ? remotes.pose(watched, renderedTime) : self;
    guide.visible = false;
    canCopy = false;
    const angle = follow === self ? yaw : follow.yaw,
      tilt = follow === self ? pitch : follow.pitch;
    camera.rotation.set(tilt, angle, 0, "YXZ");
    camera.position.set(follow.x, eye(follow), follow.z);
    firstPerson.arm.visible = follow.hunter;
    const kick = (who: string) => Math.max(0, 1 - (now - (recoilAt.get(who) ?? -Infinity)) / 140);
    firstPerson.arm.rotation.x = 0.14 * kick(follow.id);
    if (!follow.alive && !follow.hunter) {
      revealView ??= foundView(world, follow, angle, lastHit);
      camera.position.copy(revealView.position);
      camera.lookAt(revealView.focus);
      reticle.style.translate = "";
    } else if (!follow.hunter) {
      const forward = direction(angle, tilt),
        at = camera.position.toArray();
      const offset = new T.Vector3(
        -forward[0] * cameraBoom + Math.cos(angle) * 0.65,
        -forward[1] * cameraBoom + 0.48,
        -forward[2] * cameraBoom - Math.sin(angle) * 0.65,
      );
      const back = offset.normalize().toArray();
      const clearance = cameraDistance(at, back);
      const elapsed = (now - lastCameraFrame) / 1000;
      // Pull in immediately to avoid clipping. Ease back out after passing a corner.
      boomLength = !lastCameraFrame || clearance < boomLength ? clearance :
        clearance + (boomLength - clearance) * Math.exp(-7 * elapsed);
      lastCameraFrame = now;
      camera.position.addScaledVector(offset, boomLength);
      // Keep the same orientation when a wall retracts the boom or the aim
      // passes over furniture. Project the actual interaction ray onto the HUD.
      viewDirection.fromArray(forward);
      aimPoint.copy(camera.position).addScaledVector(viewDirection, 4)
        .addScaledVector(offset, -cameraBoom);
      camera.lookAt(aimPoint);
      const aim = target({ ...follow, yaw: angle, pitch: tilt }, [], copyRange);
      canCopy = self.alive && aim.prop >= 0 && models[level.props[aim.prop].id].disguise;
      if (self.alive && !self.form) {
        if (now >= nextGuideCheck) {
          nextGuideCheck = now + 240;
          suggestedProp = -1;
          let nearest = copyRange;
          for (const [index, prop] of level.props.entries()) {
            const meta = models[prop.id];
            const dx = prop.at[0] - self.x, dz = prop.at[2] - self.z;
            const horizontal = Math.hypot(dx, dz);
            if (!meta.disguise || horizontal >= nearest) continue;
            const dy = prop.at[1] + meta.size[1] / 2 - eye(self);
            const towards = { ...self, yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(dy, horizontal) };
            if (target(towards, [], copyRange).prop !== index) continue;
            nearest = horizontal;
            suggestedProp = index;
          }
        }
        const marked = level.props[canCopy ? aim.prop : suggestedProp];
        if (marked) {
          const [w, h, d] = models[marked.id].size;
          guide.position.set(marked.at[0], marked.at[1] + h / 2, marked.at[2]);
          guide.scale.set(w + .035, h + .035, d + .035);
          guide.rotation.y = (marked.yaw ?? 0) * rad;
          guide.visible = true;
        }
      }
      if (aim.prop >= 0) {
        camera.updateMatrixWorld();
        aimPoint.fromArray(at).addScaledVector(viewDirection, aim.distance).project(camera);
        const pixelRatio = renderer.getPixelRatio();
        reticle.style.translate = (aimPoint.x * canvas.width / (2 * pixelRatio)) + "px " +
          (-aimPoint.y * canvas.height / (2 * pixelRatio)) + "px";
      } else if (reticle.style.translate) {
        reticle.style.translate = "";
      }
    } else if (reticle.style.translate) {
      reticle.style.translate = "";
    }
    reticle.classList.toggle("copyable", canCopy);
    audio.listener(follow.x, eye(follow), follow.z, camera.rotation.y, camera.rotation.x);
    for (const [key, a] of actors)
      if (!view.players.some((p) => p.id === key)) {
        a.found?.dispose();
        a.tag.dispose();
        scene.remove(a.obj);
        actors.delete(key);
      }
    for (const p of view.players) {
      let a = actors.get(p.id);
      const visual = p.form ? disguiseKey(p.form, p.copiedFacing ?? p.facing) : "";
      if (!a || a.form !== visual || a.name !== p.name || Boolean(a.weapon) !== p.hunter) {
        if (a) {
          a.found?.dispose();
          a.tag.dispose();
          scene.remove(a.obj);
        }
        const obj = new T.Group();
        obj.add((disguises.get(visual) ?? templates.get(p.form) ?? actor).clone());
        const weapon = p.hunter ? pistolArm() : undefined;
        if (weapon) {
          weapon.arm.position.set(0.26, 1.22, 0);
          obj.add(weapon.arm);
        }
        const tag = createNameTag(p.name);
        tag.sprite.position.y = (models[p.form]?.size[1] ?? 1.72) + .08;
        obj.add(tag.sprite);
        a = { obj, form: visual, name: p.name, tag, weapon };
        actors.set(p.id, a);
        scene.add(obj);
      }
      const local = !p.alive ? p : p.id === id ? self : remotes.pose(p, renderedTime);
      if (phase !== "results") audio.movement(local, now);
      a.obj.position.set(local.x, local.y ?? 0, local.z);
      a.obj.rotation.y = local.hunter ? local.yaw : local.facing;
      if (a.weapon) a.weapon.arm.rotation.x = local.pitch + 0.14 * kick(p.id);
      a.tag.sprite.visible = visibleName(watched ? follow : self, p) && (p.id !== id || !self.alive);
      if (!p.alive && !p.hunter) {
        a.found ??= new FoundEffect(a.obj, models[p.form]?.size[1] ?? 1.72);
        a.found.update(serverNow - (p.foundAt ?? 0));
      } else if (a.found) {
        a.found.dispose();
        a.found = undefined;
      }
      a.obj.visible =
        !(p.hunter && !p.alive) && !(follow.hunter && follow.id === p.id) &&
        !(
          p.id === follow.id && p.alive &&
          !p.hunter &&
          camera.position.distanceTo(new T.Vector3(follow.x, eye(follow), follow.z)) <
            0.45
        );
    }
    effects.update(now);
    renderer.render(scene, camera);
  }
  signal.addEventListener("abort", () => {
    cancelAnimationFrame(frameId);
    for (const actor of actors.values()) {
      actor.found?.dispose();
      actor.tag.dispose();
    }
    guide.geometry.dispose();
    guide.material.dispose();
    // Free every uploaded level buffer, including disguises used earlier in the round.
    const geometries = new Set<T.BufferGeometry>();
    const materials = new Set<T.Material>();
    function collectResources(root: T.Object3D) {
      root.traverse(node => {
        if (!(node instanceof T.Mesh)) return;
        geometries.add(node.geometry);
        for (const material of Array.isArray(node.material) ? node.material : [node.material])
          materials.add(material);
      });
    }
    collectResources(scene);
    for (const model of disguises.values()) collectResources(model);
    for (const geometry of geometries) geometry.dispose();
    for (const material of materials) material.dispose();
  }, { once: true });
  frame();
  return {
    cry: (point: Point) => audio.cry(point),
    jump,
    watch: (target: string, immediately = false) => {
      if (watching !== target) lastCameraFrame = 0;
      watching = target;
      if (immediately) skipReveal = true;
    },
    canCopy: () => canCopy,
    isWatching: () => showingTarget,
    update,
    shot,
    joystick: (x: number, y: number, now: number) => {
      sample(now);
      touchX = x;
      touchY = y;
      if (!x && !y) flush();
    },
    action,
  };
}
