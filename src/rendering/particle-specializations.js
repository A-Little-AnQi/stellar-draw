import { fetchAsset } from "../assets.js";
import { particleRuntimeValue } from "./particle-uniforms.js";
import { hexBytes } from "./inputs.js";
let inputs;
const byMaterial = new Map();
let adapted = new WeakMap();
function verifyFiniteSources(entry) {
  if (!entry.profile.finiteTextureInputs) return;
  if (!entry.profile.zeroUniformSources?.length) throw new Error("有限纹理专用化缺少源零标量守卫");
  for (const source of entry.profile.zeroUniformSources) {
    const raw = entry.sourceConstantBuffers[source.stage]?.[source.slot];
    if (!["vertex", "fragment"].includes(source.stage) || !Number.isInteger(source.slot) || !Number.isInteger(source.byteOffset) || source.byteOffset < 0 || source.byteOffset % 4 || typeof source.name !== "string" || source.rawBits !== 0 || !Object.is(Math.fround(source.value), 0) || !raw) {
      throw new Error("有限纹理源零标量的原CB定位不完整");
    }
    const bytes = hexBytes(raw), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (source.byteOffset + 4 > bytes.length || view.getUint32(source.byteOffset, true) !== source.rawBits || !Object.is(view.getFloat32(source.byteOffset, true), 0)) throw new Error("有限纹理源标量并非原CB中的正零");
  }
}
async function loadParticleSpecializations(client) {
  const response = await fetchAsset("/particle-specializations.json.gz");
  if (!response.ok) throw new Error(`原程序编译输入读取失败 (${response.status})`);
  const packet = await new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
  if (packet.format !== "stellar-draw/particle-specializations/1" || packet.client.exeSha256 !== client.exeSha256) {
    throw new Error("原程序编译输入的客户端身份不符");
  }
  inputs = packet;
  adapted = new WeakMap();
  byMaterial.clear();
  const packets = [packet];
  const nativeResponse = await fetchAsset("/particle-native-default-specializations.json.gz");
  if (nativeResponse.ok) {
    const native = await new Response(nativeResponse.body.pipeThrough(new DecompressionStream("gzip"))).json();
    if (native.format !== packet.format || native.client.exeSha256 !== client.exeSha256) throw new Error("原缺省参数程序的客户端身份不符");
    packets.unshift(native);
    inputs = { ...packet, sourcePrograms: { ...packet.sourcePrograms, ...native.sourcePrograms } };
  } else if (nativeResponse.status !== 404) throw new Error(`原缺省参数程序读取失败 (${nativeResponse.status})`);
  for (const sourcePacket of packets) for (const entry of Object.values(sourcePacket.items)) {
    if (!sourcePacket.sourcePrograms[entry.sourceProgramRef]) throw new Error("原程序编译来源缺失");
    verifyFiniteSources(entry);
    const entries = byMaterial.get(entry.material) ?? [];
    entries.push(entry);
    byMaterial.set(entry.material, entries);
  }
  return {
    programs: packets.reduce((sum, p) => sum + Object.keys(p.items).length, 0),
    scope: ""
  };
}
function adaptParticleSpecialization(packet, runtime) {
  if (runtime.originalProgram) return packet;
  const entry = byMaterial.get(packet.material.pointer)?.find((entry2) => {
    const source = inputs.sourcePrograms[entry2.sourceProgramRef];
    const defaults = entry2.profile.nativeDefaults;
    if (entry2.profile.finiteTextureInputs) {
      if (runtime.finiteTextureInputs !== true) return false;
      if (!entry2.profile.zeroUniformSources?.length) throw new Error("有限纹理专用化缺少源零标量守卫");
      for (const source2 of entry2.profile.zeroUniformSources) {
        if (typeof source2.name !== "string" || source2.value !== 0) throw new Error("有限纹理源标量守卫格式不符");
        const value = particleRuntimeValue(source2.name, runtime);
        const field = packet.reflection.constantBuffers[source2.stage]?.[source2.slot]?.fields[source2.name];
        if (!field || field.byteOffset !== source2.byteOffset || field.rawShape[0] !== 0 || field.rawShape[1] !== 1 || field.rawShape[2] !== 1 || field.rawShape[4]) return false;
        if (value !== void 0 && (value.length !== 1 || !Object.is(Math.fround(value[0]), Math.fround(source2.value)))) return false;
      }
    }
    if (defaults && Object.entries(defaults.bindings).some(([name, expected]) => {
      const value = particleRuntimeValue(name, runtime);
      return !value || value.length !== expected.length || expected.some((v, i) => Math.fround(value[i]) !== Math.fround(v));
    })) return false;
    return entry2.shaderSha256 === packet.shader.rawSha256 && source.vertexGroup1 === packet.wgsl.vertexGroup1 && source.fragment === packet.wgsl.fragment && Object.entries(entry2.sourceConstantBuffers).every(([stage, slots]) => Object.entries(slots).every(([slot, value]) => packet.constantBuffers[stage]?.[slot] === value));
  });
  if (!entry) return packet;
  const cached = adapted.get(packet)?.get(entry);
  if (cached) return cached;
  if (runtime.exposureScale !== 0) throw new Error("原程序编译输入需要已验证的曝光关闭宿主配置");
  const mip = runtime.uniforms?._HalfResParticleSamplingMipBias?.[0];
  if (mip !== void 0 && mip !== 0) throw new Error("原程序编译输入需要当前全分辨率宿主配置");
  const result = {
    ...packet,
    wgsl: entry.wgsl,
    reflection: entry.reflection,
    constantBuffers: entry.constantBuffers,
    requiredRuntimeFields: entry.requiredRuntimeFields,
    clearDepthProfile: entry.clearDepthProfile,
    uniformGuards: entry.profile.finiteTextureInputs ? Object.fromEntries(entry.profile.zeroUniformSources.map((source) => [source.name, [source.value]])) : {},
    numericDomain: entry.profile.finiteTextureInputs ? "finite-texture-color; NaN/Inf excluded" : void 0,
    mesh: { ...packet.mesh, vertexBindings: entry.meshBindings, runtimeVertexInputs: entry.runtimeVertexInputs }
  };
  const variants = adapted.get(packet) ?? new Map();
  variants.set(entry, result);
  adapted.set(packet, variants);
  return result;
}
export {
  adaptParticleSpecialization,
  loadParticleSpecializations
};
