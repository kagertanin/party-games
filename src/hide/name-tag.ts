import * as T from "three";

export function createNameTag(name: string) {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d")!;
  const font = "bold 27px system-ui, sans-serif";
  ctx.font = font;
  canvas.width = Math.ceil(ctx.measureText(name).width) + 24;
  canvas.height = 42;
  ctx.font = font;
  ctx.fillStyle = "#302546";
  ctx.beginPath();
  ctx.roundRect(0, 0, canvas.width, canvas.height, 12);
  ctx.fill();
  ctx.fillStyle = "#fff8e9";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(name, canvas.width / 2, canvas.height / 2);
  const texture = new T.CanvasTexture(canvas);
  texture.colorSpace = T.SRGBColorSpace;
  const material = new T.SpriteMaterial({ map: texture, depthWrite: false, transparent: true });
  const sprite = new T.Sprite(material);
  sprite.scale.set(canvas.width / 105, canvas.height / 105, 1);
  sprite.center.set(0.5, 0);
  return { sprite, dispose() { texture.dispose(); material.dispose(); } };
}
