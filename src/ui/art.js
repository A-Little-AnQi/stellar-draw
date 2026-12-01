import { createUiTextureDecoder } from "./textures.js";
function createSourceArt(assets) {
  const decoder = createUiTextureDecoder(), cache = new Map();
  const state = { stage: "idle", pointer: null };
  async function render(pointer) {
    state.pointer = pointer;
    state.stage = "texture-decode";
    if (cache.has(pointer)) return cache.get(pointer);
    const sprite = assets.sprites[pointer];
    if (!sprite) throw new Error("原 Sprite 不存在：" + pointer);
    if (sprite.packingRotation !== 0 && sprite.packingRotation !== "None") throw new Error("原 Sprite 图集旋转尚未支持");
    const texture = assets.textures[sprite.texture];
    if (!texture) throw new Error("原 Sprite 贴图未导出：" + sprite.name);
    const raw = await decoder.decode(texture);
    state.stage = "sprite-crop";
    const r = sprite.textureRect, logical = sprite.rect, offset = sprite.textureRectOffset ?? [0, 0];
    const canvas = document.createElement("canvas");
    canvas.width = logical[2];
    canvas.height = logical[3];
    canvas.getContext("2d").drawImage(
      raw,
      r[0],
      texture.height - r[1] - r[3],
      r[2],
      r[3],
      offset[0],
      logical[3] - offset[1] - r[3],
      r[2],
      r[3]
    );
    cache.set(pointer, canvas);
    return canvas;
  }
  return { state, async image(pointer, className = "") {
    const canvas = await render(pointer);
    const image = document.createElement("canvas");
    image.width = canvas.width;
    image.height = canvas.height;
    image.className = className;
    image.getContext("2d").drawImage(canvas, 0, 0);
    image.dataset.sourceSprite = pointer;
    state.stage = "complete";
    return image;
  }, pointer(name) {
    const matches = Object.entries(assets.sprites).filter(([, sprite]) => sprite.name === name);
    if (matches.length !== 1) throw new Error("原 Sprite 名称不唯一：" + name);
    return matches[0][0];
  }, destroy() {
    decoder.destroy();
    cache.clear();
  } };
}
export {
  createSourceArt
};
