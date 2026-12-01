import { fetchAsset } from "../assets.js";
const pending = new Map();
async function originalPayload(texture) {
  if (!/^\/particle-textures\/[a-f0-9]{64}\.bin$/.test(texture.url ?? "") || !texture.url.includes(texture.payloadSha256) || !Number.isSafeInteger(texture.payloadBytes) || texture.payloadBytes <= 0) {
    throw new Error("原粒子纹理共享索引无效");
  }
  if (!pending.has(texture.url)) pending.set(texture.url, (async () => {
    const response = await fetchAsset(texture.url);
    if (!response.ok) throw new Error(`原粒子纹理读取失败 (${response.status})`);
    const bytes2 = new Uint8Array(await response.arrayBuffer());
    const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes2))].map((v) => v.toString(16).padStart(2, "0")).join("");
    if (bytes2.length !== texture.payloadBytes || sha !== texture.payloadSha256) throw new Error("原粒子纹理字节/SHA不符");
    return bytes2;
  })());
  const bytes = await pending.get(texture.url);
  if (bytes.length !== texture.payloadBytes) throw new Error("共享原纹理长度冲突");
  return bytes;
}
async function materializeParticleDraw(draw, packet) {
  if (!draw.programRef) return draw;
  const program = packet.programs?.[draw.programRef];
  if (!program?.wgsl || !program.reflection) throw new Error("原粒子程序共享索引缺失");
  const entries = await Promise.all(Object.entries(draw.textures).map(async ([name, texture]) => [name, {
    ...texture,
    [texture.dimension === "cube" ? "payloadBase64" : "fullStreamBase64"]: await originalPayload(texture),
    verifiedPayloadSha256: texture.payloadSha256
  }]));
  return { ...draw, ...program, textures: Object.fromEntries(entries) };
}
export {
  materializeParticleDraw
};
