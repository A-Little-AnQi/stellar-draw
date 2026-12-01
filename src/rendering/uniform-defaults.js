import { fetchAsset } from "../assets.js";
import { hasParticleRuntimeProvider, particleRuntimeValue } from "./particle-uniforms.js";
let defaults = new Map();
async function loadNativeUniformDefaults(client) {
  const response = await fetchAsset("/data/gpu-parameter-defaults.json");
  if (response.status === 404) return { loaded: false };
  if (!response.ok) throw new Error(`原参数缺省证明读取失败 (${response.status})`);
  const packet = await response.json();
  const exe = Object.entries(packet.client).filter(([name]) => /\.exe$/i.test(name));
  if (packet.format !== "stellar-draw/gpu-parameter-defaults/1" || exe.length !== 1 || exe[0][1] !== client.exeSha256 || packet.hostCondition !== "missing material/global/default overrides") {
    throw new Error("原参数缺省证明的客户端或条件不符");
  }
  const merged = { ...packet.values };
  const builtin = packet.builtinDefaults;
  if (builtin) {
    if (builtin.hostCondition !== "fresh builtin params/no overrides") throw new Error("原 builtin 初始条件不符");
    for (const [name, entry] of Object.entries(builtin.values)) {
      if (!entry.constructorWrittenBytesVerified) throw new Error(`原 builtin 参数没有完整初始化写入证明：${name}`);
      merged[name] = entry;
    }
  }
  defaults = new Map();
  for (const [name, entry] of Object.entries(merged)) {
    if (!entry.proof?.passesMatched || !Array.isArray(entry.value) || !entry.value.every(Number.isFinite)) {
      throw new Error(`原参数缺省未通过实际回放：${name}`);
    }
    defaults.set(name, entry);
  }
  return {
    loaded: true,
    values: defaults.size,
    actualGameGlobalsProven: false,
    scope: ""
  };
}
function withNativeUniformDefaults(packet, runtime) {
  const uniforms = { ...runtime.uniforms }, bindings = {};
  for (const field of packet.requiredRuntimeFields) {
    if (hasParticleRuntimeProvider(field.name)) continue;
    if (particleRuntimeValue(field.name, runtime) !== void 0) continue;
    const entry = defaults.get(field.name), shape = field.shape;
    if (!entry || shape[4]) continue;
    let value = entry.value;
    if (entry.kind === "matrix" && value.length === 16 && shape[1] <= 4 && shape[2] <= 4) {
      value = Array.from({ length: shape[1] }, (_, row) => value.slice(row * 4, row * 4 + shape[2])).flat();
    }
    if (value.length !== shape[1] * shape[2]) continue;
    uniforms[field.name] = value;
    bindings[field.name] = value;
  }
  return { ...runtime, uniforms, nativeDefaultBindings: bindings };
}
export {
  loadNativeUniformDefaults,
  withNativeUniformDefaults
};
