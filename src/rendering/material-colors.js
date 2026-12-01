import { fetchAsset } from "../assets.js";
let inputs;
const adapted = new WeakMap();
async function loadMaterialColors(client) {
  const response = await fetchAsset("/material-color-inputs.json.gz");
  if (!response.ok) throw new Error(`原始材质颜色输入读取失败 (${response.status})`);
  const packet = await new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
  if (packet.format !== "stellar-draw/material-color-inputs/1" || !Object.entries(packet.identity.client).some(([path, sha]) => /\.exe$/i.test(path) && sha === client.exeSha256) || Object.values(packet.conversions).some((row) => !row.proof.passesMatched || !Number.isFinite(row.value))) {
    throw new Error("原始材质颜色转换的客户端或执行证明不符");
  }
  inputs = packet;
  return { materials: Object.keys(packet.materials).length, scope: packet.scope };
}
function patch(hex, fields, material) {
  const bytes = Uint8Array.from(hex.match(/../g), (value) => parseInt(value, 16));
  const view = new DataView(bytes.buffer);
  for (const [name, source] of Object.entries(material.colors)) {
    const field = fields[name];
    if (!field) continue;
    const shape = field.rawShape, lanes = shape?.[2];
    if (shape?.[1] !== 1 || ![1, 2, 3, 4].includes(lanes) || shape[4]) throw new Error(`原材质 Color 常量形状未接入：${name}`);
    const offset = field.byteOffset;
    if (offset % 4 || offset < 0 || offset + lanes * 4 > bytes.length) throw new Error(`原材质 Color 常量越界：${name}`);
    for (let lane = 0; lane < lanes; lane++) {
      if (view.getFloat32(offset + lane * 4, true) !== Math.fround(source.source[lane])) {
        throw new Error(`原材质 Color 常量与原件不一致：${material.name}/${name}`);
      }
      view.setFloat32(offset + lane * 4, source.linear[lane], true);
    }
  }
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}
function adaptMaterialColors(packet) {
  if (!inputs) throw new Error("原材质 Color 转换尚未加载");
  if (adapted.has(packet)) return adapted.get(packet);
  const material = inputs.materials[packet.material.pointer];
  if (!material || material.shader !== packet.shader.pointer || material.shaderSha256 !== packet.shader.rawSha256) {
    throw new Error(`原材质 Color 属性元数据未对应：${packet.material.record.name}`);
  }
  const buffers = {};
  for (const [stage, slots] of Object.entries(packet.constantBuffers)) {
    buffers[stage] = Object.fromEntries(Object.entries(slots).map(([slot, hex]) => [slot, patch(hex, packet.reflection.constantBuffers[stage][slot].fields, material)]));
  }
  const result = { ...packet, constantBuffers: buffers };
  adapted.set(packet, result);
  return result;
}
function adaptSkyColors(sky) {
  if (!inputs) throw new Error("原天空材质 Color 转换尚未加载");
  const material = inputs.materials[sky.materialPointer];
  if (!material || material.shader !== sky.shader.pointer || material.shaderSha256 !== sky.shader.rawSha256) {
    throw new Error("原天空材质 Color 属性元数据未对应");
  }
  const buffers = {};
  for (const [stage, slots] of Object.entries(sky.constantBuffers)) {
    buffers[stage] = Object.fromEntries(Object.entries(slots).map(([key, hex]) => {
      const slot = /^slot(\d+)_/.exec(key)?.[1];
      if (slot === void 0 || !sky.uniforms[stage][slot]) throw new Error("原天空常量缓冲反射未对应");
      return [key, patch(hex, sky.uniforms[stage][slot][1], material)];
    }));
  }
  return { ...sky, constantBuffers: buffers };
}
export {
  adaptMaterialColors,
  adaptSkyColors,
  loadMaterialColors
};
