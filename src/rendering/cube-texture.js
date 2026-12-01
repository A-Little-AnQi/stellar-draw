import { decodeBytes } from "./renderer.js";
function sourceCubemapTexture(source) {
  if (source.class !== "Cubemap" || source.dimension !== "cube" || source.arrayLayerCount !== 6 || source.unityFormat !== 4 || source.format !== "rgba8unorm" || ![0, 1].includes(source.colorSpace) || source.width !== source.height || !Number.isInteger(source.width) || source.width <= 0 || !Number.isInteger(source.mipLevelCount) || source.mipLevelCount < 1 || source.mipLevelCount > 1 + Math.floor(Math.log2(source.width)) || !source.layout?.coverageVerified || source.faces?.length !== 6) {
    throw new Error(`原始 Cubemap 格式或布局不完整：${source.name}`);
  }
  const payload = decodeBytes(source.payloadBase64);
  if (payload.byteLength !== source.payloadBytes) throw new Error("原始 Cubemap 载荷长度不符");
  const names = ["+X", "-X", "+Y", "-Y", "+Z", "-Z"];
  let consumed = 0;
  const faces = source.faces.map((face, layer) => {
    if (face.layer !== layer || face.face !== names[layer] || face.mips.length !== source.mipLevelCount) {
      throw new Error("原始 Cubemap 面顺序或 mip 数量不符");
    }
    return face.mips.map((mip, level) => {
      const width = Math.max(1, source.width >> level);
      const height = Math.max(1, source.height >> level);
      const size = width * height * 4;
      if (mip.level !== level || mip.width !== width || mip.height !== height || mip.bytesPerRow !== width * 4 || mip.byteLength !== size || mip.byteOffset !== consumed || consumed + size > payload.byteLength) throw new Error("原始 Cubemap mip 字节范围不符");
      const bytes = payload.subarray(consumed, consumed + size);
      consumed += size;
      return bytes;
    });
  });
  if (consumed !== payload.byteLength) throw new Error("原始 Cubemap 载荷未完整消费");
  return {
    name: source.name,
    width: source.width,
    height: source.height,
    dimension: "cube",
    format: source.colorSpace === 1 ? "rgba8unorm-srgb" : "rgba8unorm",
    mips: faces[0],
    faces
  };
}
export {
  sourceCubemapTexture
};
