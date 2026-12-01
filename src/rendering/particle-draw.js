import { decodeBytes } from "./renderer.js";
import { hexBytes, sampler, sourceRenderOrder, sourceRendererAllowsHalfResolution } from "./inputs.js";
import { particleRuntimeValue, writeParticleUniform } from "./particle-uniforms.js";
import { sourceCubemapTexture } from "./cube-texture.js";
import { adaptMaterialColors } from "./material-colors.js";
import { adaptParticleSpecialization } from "./particle-specializations.js";
import { withNativeUniformDefaults } from "./uniform-defaults.js";
import { gpuDepthCompare, farClearDepth } from "./gpu-depth.js";
function sourceMeshColorBytes(mesh) {
  if (!mesh.colors) return null;
  const values = new Float32Array(decodeBytes(mesh.colors).slice().buffer);
  if (values.length !== mesh.vertices * 4) throw new Error("原始网格颜色流长度无效");
  return Uint8Array.from(values, (component) => {
    const byte = Math.round(component * 255);
    if (!Number.isFinite(component) || byte < 0 || byte > 255 || Math.abs(component * 255 - byte) > 1e-5) {
      throw new Error("原始网格颜色超出已验证的 Color32 通道格式");
    }
    return byte;
  });
}
function fillParticleMeshColors(target, meshBytes, rgba) {
  if (!Number.isInteger(rgba) || rgba < 0 || rgba > 4294967295 || meshBytes && meshBytes.length !== target.length || target.length % 4) {
    throw new Error("原粒子网格颜色输入无效");
  }
  for (let index = 0; index < target.length; index++) {
    const channel = rgba >>> index % 4 * 8 & 255;
    target[index] = (((meshBytes ? meshBytes[index] : 255) + 1) * channel >>> 8) / 255;
  }
}
function sourceTexture(texture) {
  if (texture.dimension === "cube") return sourceCubemapTexture(texture);
  const format = texture.format;
  const bc7 = format.unity === 25 && format.name === "BC7";
  const bc5 = format.unity === 27 && format.name === "BC5";
  const rgb = format.unity === 3 && format.name === "RGB24";
  const rgba = format.unity === 4 && format.name === "RGBA32";
  if (!bc7 && !bc5 && !rgb && !rgba) {
    throw new Error(`原始纹理上传映射尚未证明：${texture.name} (${format.name})`);
  }
  if (bc5 && texture.colorSpace === 1) throw new Error(`BC5 的 sRGB 采样映射尚未接入：${texture.name}`);
  if ((bc7 || bc5) && format.webgpu !== (bc7 ? "bc7-rgba-unorm" : "bc5-rg-unorm")) {
    throw new Error(`原始压缩纹理格式反射冲突：${texture.name}`);
  }
  if (![0, 1].includes(texture.colorSpace) || ![texture.width, texture.height, texture.mipCount].every((n) => Number.isInteger(n) && n > 0) || texture.mipCount > 1 + Math.floor(Math.log2(Math.max(texture.width, texture.height)))) {
    throw new Error(`原始纹理尺寸或颜色空间无效：${texture.name}`);
  }
  const payload = decodeBytes(texture.fullStreamBase64);
  const mips = [];
  let offset = 0;
  for (let mip = 0; mip < texture.mipCount; mip++) {
    const width = Math.max(1, texture.width >> mip);
    const height = Math.max(1, texture.height >> mip);
    const size = bc7 || bc5 ? Math.ceil(width / 4) * Math.ceil(height / 4) * 16 : width * height * (rgb ? 3 : 4);
    if (offset + size > payload.length) throw new Error(`原始 mip 数据不完整：${texture.name}/${mip}`);
    let bytes = payload.subarray(offset, offset + size);
    if (rgb) {
      const expanded = new Uint8Array(width * height * 4);
      for (let pixel = 0; pixel < width * height; pixel++) {
        expanded.set(bytes.subarray(pixel * 3, pixel * 3 + 3), pixel * 4);
        expanded[pixel * 4 + 3] = 255;
      }
      bytes = expanded;
    }
    mips.push(bytes);
    offset += size;
  }
  if (offset !== payload.length || texture.payloadBytes !== void 0 && offset !== texture.payloadBytes) {
    throw new Error(`原始纹理未完整消费：${texture.name}`);
  }
  const base = bc7 ? "bc7-rgba-unorm" : bc5 ? "bc5-rg-unorm" : "rgba8unorm";
  return {
    name: texture.name,
    width: texture.width,
    height: texture.height,
    mips,
    format: texture.colorSpace === 1 && !bc5 ? base + "-srgb" : base,
    .../^[a-f0-9]{64}$/.test(texture.verifiedPayloadSha256 ?? "") ? {
      immutablePayloadSha256: texture.verifiedPayloadSha256
    } : {}
  };
}
function resources(code, group) {
  if (typeof code !== "string") throw new Error("缺少原始 WGSL 程序");
  const declarations = Array.from(code.matchAll(
    /@group\((\d+)\)\s*@binding\((\d+)\)\s*var(?:<\s*(uniform)\s*>)?\s+(\w+)\s*:\s*([^;]+);/g
  ));
  if (declarations.length !== (code.match(/@binding\s*\(/g) ?? []).length) {
    throw new Error("原始 WGSL 资源声明无法完整解析");
  }
  const seen = new Set();
  return declarations.map(([, actualGroup, binding, uniform, name, type]) => {
    binding = Number(binding);
    if (Number(actualGroup) !== group || seen.has(binding)) throw new Error("原始 WGSL 资源分组冲突");
    seen.add(binding);
    const slot = uniform ? /^cb(\d+)_\d+_$/.exec(name) : /^[st](\d+)_$/.exec(name);
    const kind = uniform ? "uniform" : type.trim() === "sampler" ? "sampler" : /^texture_(?:2d|cube)<f32>$/.test(type.trim()) ? "texture" : null;
    if (!slot || !kind) throw new Error(`尚未接入原始 WGSL 资源：${name}: ${type}`);
    if (!uniform && !name.startsWith(kind === "sampler" ? "s" : "t")) {
      throw new Error(`原始 WGSL 资源身份不符：${name}`);
    }
    return { binding, kind, slot: Number(slot[1]), name, type: type.trim() };
  });
}
function disabledExposureLoad(code, entry, packet, runtime) {
  if (runtime.exposureScale !== 0 || entry.kind !== "texture") return false;
  const field = packet.requiredRuntimeFields.find((f) => f.stage === "fragment" && f.name === "_AutoExposureScale");
  if (!field || field.shape[1] !== 1 || field.shape[2] !== 1 || field.byteOffset % 4) return false;
  const register = Math.floor(field.byteOffset / 16), lane = field.byteOffset % 16 / 4;
  const loaded = new RegExp(`let (\\w+) = cb${field.slot}_\\d+_\\.member\\[${register}u\\]\\[${lane}u\\];`).exec(code);
  if (!loaded) return false;
  const tail = code.slice(loaded.index + loaded[0].length);
  const references = (code.match(new RegExp(`\\b${entry.name}\\b`, "g")) ?? []).length;
  const direct = new RegExp(`\\bif \\(0f < ${loaded[1]}\\) \\{\\s*let \\w+ = textureLoad\\(${entry.name}, vec2<i32>\\(0i, 0i\\), 0i\\);`).exec(tail);
  if (direct && references === 2) return true;
  const predicate = new RegExp(`^\\s*(r\\d+_\\[\\du\\]) = bitcast<f32>\\(select\\(0u, 4294967295u, \\(0f < ${loaded[1]}\\)\\)\\);`).exec(tail);
  if (!predicate) return false;
  const escaped = predicate[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const branch = new RegExp(`^\\s*let (\\w+) = ${escaped};\\s*if \\(bitcast<u32>\\(\\1\\) != 0u\\) \\{\\s*let \\w+ = textureLoad\\(${entry.name}, vec2<i32>\\(0i, 0i\\), 0i\\);`).exec(tail.slice(predicate[0].length));
  return Boolean(branch && references === 2);
}
function vertexBuffers(packet, runtime) {
  const mesh = packet.mesh.geometry;
  const entry = /@vertex\s+fn\s+main\(([\s\S]*?)\)\s*->/.exec(packet.wgsl.vertexGroup1);
  if (!entry) throw new Error("无法读取原始顶点程序入口");
  const inputs = Array.from(entry[1].matchAll(/@location\((\d+)\)\s+\w+\s*:\s*vec([234])<f32>/g));
  if (inputs.length !== Object.keys(packet.mesh.vertexBindings).length || inputs.length !== (entry[1].match(/@location\s*\(/g) ?? []).length) {
    throw new Error("原始顶点输入反射不完整");
  }
  return inputs.map(([, location, lanes]) => {
    location = Number(location);
    lanes = Number(lanes);
    const semantic = packet.mesh.vertexBindings[location];
    const provided = runtime.vertexInputs?.[semantic] ?? (semantic === "COLOR0" ? runtime.vertexColors : void 0);
    let data;
    if (provided !== void 0) {
      if (!(provided instanceof Float32Array) || provided.length !== mesh.vertices * 4) {
        throw new Error(`运行时顶点输入形状不符：${semantic}，需要每顶点 float4`);
      }
      data = provided;
    } else {
      const channel = {
        POSITION0: ["positions", 3],
        NORMAL0: ["normals", 3],
        TEXCOORD0: ["uv", 2],
        TEXCOORD1: ["uv1", null],
        TEXCOORD2: ["uv2", null],
        TEXCOORD3: ["uv3", null],
        COLOR0: ["colors", 4],
        TANGENT0: ["tangents", 4]
      }[semantic];
      if (!channel || !mesh[channel[0]]) {
        const error = new Error(`缺少原生粒子顶点流：${semantic}`);
        error.requiredVertexInputs = [semantic];
        throw error;
      }
      const bytes = decodeBytes(mesh[channel[0]]);
      const sourceLanes = channel[1] ?? bytes.byteLength / (mesh.vertices * 4);
      if (![2, 3, 4].includes(sourceLanes) || bytes.byteLength !== mesh.vertices * sourceLanes * 4) throw new Error(`原始顶点通道长度不符：${semantic}`);
      const source = new Float32Array(bytes.slice().buffer);
      data = new Float32Array(mesh.vertices * 4);
      for (let i = 0; i < mesh.vertices; i++) {
        data.set(source.subarray(i * sourceLanes, (i + 1) * sourceLanes), i * 4);
        if (sourceLanes < 4) data[i * 4 + 3] = 1;
      }
    }
    if (!data.every(Number.isFinite)) throw new Error(`原始顶点流包含非有限值：${semantic}`);
    return {
      data,
      arrayStride: 16,
      attributes: [{ shaderLocation: location, offset: 0, format: `float32x${lanes}` }]
    };
  }).sort((a, b) => a.attributes[0].shaderLocation - b.attributes[0].shaderLocation);
}
function renderState(state) {
  const cull = ["none", "front", "back"][state.cull];
  const factors = [
    "zero",
    "one",
    "dst",
    "src",
    "one-minus-dst",
    "src-alpha",
    "one-minus-src",
    "dst-alpha",
    "one-minus-dst-alpha",
    "src-alpha-saturated",
    "one-minus-src-alpha"
  ];
  const compares = ["always", "never", "less", "equal", "less-equal", "greater", "not-equal", "greater-equal", "always"];
  if (![state.cull, state.srcBlend, state.dstBlend, state.zTest].every(Number.isInteger) || !cull || !factors[state.srcBlend] || !factors[state.dstBlend] || !compares[state.zTest] || ![0, 1].includes(state.zWrite)) throw new Error("原始材质渲染状态枚举未接入");
  const component = (alpha) => ({
    operation: "add",
    srcFactor: alpha && state.srcBlend === 9 ? "one" : factors[state.srcBlend],
    dstFactor: alpha && state.dstBlend === 9 ? "one" : factors[state.dstBlend]
  });
  return {
    primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: cull },
    blend: { color: component(false), alpha: component(true) },
    depth: { depthWriteEnabled: state.zTest === 0 ? false : Boolean(state.zWrite), depthCompare: gpuDepthCompare(state.zTest) }
  };
}
function createParticleDrawSource(packet, runtime) {
  if (packet.format !== "stellar-draw/particle-render-inputs/1") throw new Error("无法识别原始粒子绘制输入");
  const guardedSource = packet;
  runtime = withNativeUniformDefaults(packet, runtime);
  packet = adaptMaterialColors(adaptParticleSpecialization(packet, runtime));
  for (const [name, expected] of Object.entries(packet.uniformGuards ?? {})) {
    const override = particleRuntimeValue(name, runtime);
    if (override !== void 0 && (override.length !== expected.length || expected.some((v, i) => !Object.is(Math.fround(v), Math.fround(override[i]))))) throw new Error(`原专用化标量 ${name} 的初始覆盖不符`);
    let checked = false;
    for (const [stage, slots] of Object.entries(guardedSource.reflection.constantBuffers)) for (const [slot, layout] of Object.entries(slots)) {
      const field = layout.fields[name];
      if (!field) continue;
      const bytes = hexBytes(guardedSource.constantBuffers[stage][slot]);
      if (field.rawShape[0] !== 0 || field.rawShape[1] !== 1 || field.rawShape[2] !== expected.length || field.rawShape[4] || field.byteOffset + expected.length * 4 > bytes.length || expected.some((v, i) => !Object.is(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getFloat32(field.byteOffset + i * 4, true), Math.fround(v)))) {
        throw new Error(`原专用化标量 ${name} 的源常量守卫不符`);
      }
      checked = true;
    }
    if (!checked) throw new Error(`原专用化标量 ${name} 缺少源常量位置`);
  }
  if (packet.clearDepthProfile) {
    const property = packet.clearDepthProfile.name;
    runtime = {
      ...runtime,
      uniforms: { ...runtime.uniforms, _mhyForwardConfig: [0, 0, 0, 0] },
      textureInputs: { ...runtime.textureInputs, [property]: {
        name: "Current renderer unchanged clear depth",
        width: 1,
        height: 1,
        format: "rgba8unorm",
        mips: [new Uint8Array([farClearDepth() * 255, farClearDepth() * 255, farClearDepth() * 255, 255])]
      } },
      samplerInputs: { ...runtime.samplerInputs, [property]: {
        addressModeU: "clamp-to-edge",
        addressModeV: "clamp-to-edge",
        minFilter: "nearest",
        magFilter: "nearest",
        mipmapFilter: "nearest"
      } }
    };
  }
  const missing = [...new Set(packet.requiredRuntimeFields.filter((field) => particleRuntimeValue(field.name, runtime) === void 0).map((field) => field.name))];
  if (missing.length) {
    const error = new Error(`缺少已还原的粒子运行时输入：${missing.join("、")}`);
    error.requiredRuntimeNames = missing;
    throw error;
  }
  const buffers = vertexBuffers(packet, runtime);
  const textures = [];
  const textureIds = new Map();
  const textureFor = (property) => {
    if (!textureIds.has(property)) {
      if (!packet.textures[property] && !runtime.textureInputs?.[property]) throw new Error(`原始纹理输入缺失：${property}`);
      textureIds.set(property, textures.length);
      textures.push(runtime.textureInputs?.[property] ?? sourceTexture(packet.textures[property]));
    }
    return textureIds.get(property);
  };
  const groups = [[], []];
  for (const [stage, group] of [["fragment", 0], ["vertex", 1]]) {
    const code = stage === "vertex" ? packet.wgsl.vertexGroup1 : packet.wgsl.fragment;
    const reflected = packet.reflection.constantBuffers[stage];
    const declarations = resources(code, group);
    const cbSlots = declarations.filter((d) => d.kind === "uniform").map((d) => String(d.slot));
    if (cbSlots.length !== Object.keys(reflected).length || Object.keys(reflected).some((s) => !cbSlots.includes(s))) {
      throw new Error(`原始常量缓冲反射不完整：${stage}`);
    }
    for (const entry of declarations) {
      const { binding, kind, slot } = entry;
      if (kind === "uniform") {
        const reflection = reflected[slot];
        const data = hexBytes(packet.constantBuffers[stage][slot]);
        const struct = new RegExp(`struct\\s+${entry.type}\\s*\\{\\s*member:\\s*array<vec4<f32>,\\s*(\\d+)>\\s*,?\\s*\\}`).exec(code);
        if (!struct || Number(struct[1]) * 16 !== reflection.byteSize || data.byteLength !== reflection.byteSize) {
          throw new Error(`原始常量缓冲长度不符：${stage}/cb${slot}`);
        }
        for (const field of packet.requiredRuntimeFields.filter((f) => f.stage === stage && f.slot === slot)) {
          const original = reflection.fields[field.name];
          if (!original || original.byteOffset !== field.byteOffset || JSON.stringify(original.rawShape) !== JSON.stringify(field.shape)) throw new Error(`运行时常量反射冲突：${field.name}`);
          writeParticleUniform(data, field, particleRuntimeValue(field.name, runtime));
        }
        groups[group].push({ binding, kind, data, fields: reflection.fields });
        continue;
      }
      const slots = Object.entries(packet.reflection.textureSlots).filter(([, value]) => value[kind === "texture" ? "textureIndex" : "samplerIndex"] === slot);
      if (slots.length) {
        if (kind === "texture" && slots.length !== 1) throw new Error(`原始纹理槽反射冲突：${stage}/t${slot}`);
        if (kind === "texture") {
          const texture = textureFor(slots[0][0]);
          const viewDimension = entry.type === "texture_cube<f32>" ? "cube" : "2d";
          if ((textures[texture].dimension ?? "2d") !== viewDimension) throw new Error(`原始纹理维度冲突：${slots[0][0]}`);
          groups[group].push({ binding, kind, texture, viewDimension });
        } else {
          const descriptors = slots.map(([property]) => runtime.samplerInputs?.[property] ?? sampler(packet.textures[property].sampler));
          if (descriptors.some((d) => JSON.stringify(d) !== JSON.stringify(descriptors[0]))) throw new Error(`原始共享采样器状态冲突：s${slot}`);
          groups[group].push({ binding, kind, descriptor: descriptors[0] });
        }
        continue;
      }
      const exposureProof = stage === "fragment" && (disabledExposureLoad(code, entry, packet, runtime) || kind === "texture" && slot === 1 && runtime.exposureScale === 0 && packet.requiredRuntimeFields.some((f) => f.stage === stage && f.name === "_AutoExposureScale" && /t1.*(?:unused|不被消费)/.test(f.provider)));
      if (!exposureProof) throw new Error(`缺少原始 GPU 资源输入：${stage}/${entry.name}`);
      groups[group].push({ binding, kind, texture: textures.length });
      textures.push({
        name: "Unused exposure input",
        width: 1,
        height: 1,
        format: "rgba8unorm",
        mips: [new Uint8Array([255, 255, 255, 255])]
      });
    }
    groups[group].sort((a, b) => a.binding - b.binding);
  }
  const mesh = packet.mesh.geometry;
  if (mesh.submeshes.some((part) => part.topology !== 0) || mesh.submeshes.some((part, i) => part.firstByte !== mesh.submeshes.slice(0, i).reduce((n, p) => n + p.indexCount * 4, 0))) {
    throw new Error("原始网格子网格拓扑或索引范围尚未接入");
  }
  const indexCount = mesh.submeshes.reduce((sum, part) => sum + part.indexCount, 0);
  if (decodeBytes(mesh.indices).byteLength !== indexCount * 4) throw new Error("原始网格索引未完整消费");
  return {
    name: packet.material.record.name,
    sourceIdentity: {
      particleSystem: packet.system.particleSystem,
      renderer: packet.system.renderer,
      mesh: packet.mesh.pointer,
      material: packet.material.pointer,
      shader: packet.shader.pointer
    },
    uniformGuards: packet.uniformGuards ?? {},
    numericDomain: packet.numericDomain,
    vertex: packet.wgsl.vertexGroup1,
    fragment: "diagnostic(off, derivative_uniformity);\n" + packet.wgsl.fragment,
    vertexGroup: 1,
    textures,
    vertexBuffers: buffers,
    indices: mesh.indices,
    indexFormat: "uint32",
    indexCount,
    groups,
    ...renderState(packet.renderState),
    requiresUnchangedClearDepth: Boolean(packet.clearDepthProfile),
    halfResolutionEligible: Number.isInteger(packet.system.rendererFields.m_RenderMode) && ([0, 1, false, true].includes(packet.system.rendererFields.m_AllowHalfResolution) ? Boolean(packet.system.rendererFields.m_AllowHalfResolution) : sourceRendererAllowsHalfResolution(packet.system.renderer)),
    sortKey: runtime.sortKey ?? sourceRenderOrder(packet.system.renderer, packet.renderState.effectiveQueue ?? packet.renderState.materialQueue)
  };
}
export {
  createParticleDrawSource,
  fillParticleMeshColors,
  sourceMeshColorBytes
};
