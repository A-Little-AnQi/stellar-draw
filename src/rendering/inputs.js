import { decodeBytes } from "./renderer.js";
import { adaptSkyColors } from "./material-colors.js";
import { gpuDepthCompare, farClearDepth } from "./gpu-depth.js";
let rendererOrdering;
function sourceRendererAllowsHalfResolution(pointer) {
  const record = rendererOrdering?.get(pointer) ?? rendererOrdering?.get(pointer.split(":").at(-1));
  if (!record || ![0, 1, false, true].includes(record.m_AllowHalfResolution)) throw new Error("原Renderer半分辨率许可字段缺失");
  return Boolean(record.m_AllowHalfResolution);
}
function sourceRenderOrder(pointer, queue) {
  const record = rendererOrdering?.get(pointer) ?? rendererOrdering?.get(pointer.split(":").at(-1));
  if (!record || !Number.isInteger(record.m_SortingOrder) || !Number.isFinite(queue)) throw new Error("原 Renderer 排序记录或材质队列缺失");
  if (record.m_SortingLayerID !== 0 || record.m_SortingLayer !== 0) throw new Error("此原 Renderer 的非默认 SortingLayer 顺序尚未接入");
  return [record.m_SortingOrder, queue];
}
function hexBytes(hex) {
  if (!/^(?:[\da-f]{2})+$/i.test(hex)) throw new Error("原始常量缓冲区编码无效");
  return Uint8Array.from(hex.match(/../g), (byte) => parseInt(byte, 16));
}
function vectors(encoded, count, lanes, last = 0) {
  const source = encoded ? new Float32Array(decodeBytes(encoded).buffer) : null;
  if (source && source.length !== count * lanes) throw new Error("原始顶点通道长度不匹配");
  const output = new Float32Array(count * 4);
  for (let index = 0; index < count; index++) {
    if (source) output.set(source.subarray(index * lanes, (index + 1) * lanes), index * 4);
    output[index * 4 + 3] = lanes === 4 && source ? source[index * 4 + 3] : last;
  }
  return output;
}
function textureInput(texture) {
  const bytes = decodeBytes(texture.firstMip.base64);
  if (texture.name === "white" && bytes.length && bytes.every((byte) => byte === 255)) {
    return {
      name: texture.name,
      width: 1,
      height: 1,
      format: "rgba8unorm",
      mips: [new Uint8Array([255, 255, 255, 255])]
    };
  }
  const pixels = texture.width * texture.height;
  let rgba;
  if (texture.format.unity === 1) {
    if (bytes.length < pixels) throw new Error("原始 Alpha8 贴图不完整");
    rgba = new Uint8Array(pixels * 4);
    for (let index = 0; index < pixels; index++) {
      rgba[index * 4 + 3] = bytes[index];
    }
  } else if (texture.format.unity === 4) {
    if (bytes.length < pixels * 4) throw new Error("原始 RGBA32 贴图不完整");
    rgba = bytes.subarray(0, pixels * 4);
  } else if (texture.format.unity === 3) {
    if (bytes.length < pixels * 3) throw new Error("原始 RGB24 贴图不完整");
    rgba = new Uint8Array(pixels * 4);
    for (let index = 0; index < pixels; index++) {
      rgba.set(bytes.subarray(index * 3, index * 3 + 3), index * 4);
      rgba[index * 4 + 3] = 255;
    }
  } else throw new Error(`尚未接入原始贴图格式：${texture.format.name}`);
  return {
    name: texture.name,
    width: texture.width,
    height: texture.height,
    format: texture.colorSpace === 1 ? "rgba8unorm-srgb" : "rgba8unorm",
    mips: [rgba]
  };
}
function sampler(source) {
  const addresses = ["repeat", "clamp-to-edge", "mirror-repeat"];
  const u = addresses[source.wrapU];
  const v = addresses[source.wrapV];
  const w = source.wrapW === void 0 ? void 0 : addresses[source.wrapW];
  if (!u || !v || source.wrapW !== void 0 && !w || ![0, 1, 2].includes(source.filter)) throw new Error("原始采样状态尚未接入");
  return {
    addressModeU: u,
    addressModeV: v,
    ...w ? { addressModeW: w } : {},
    magFilter: source.filter ? "linear" : "nearest",
    minFilter: source.filter ? "linear" : "nearest",
    mipmapFilter: source.filter === 2 ? "linear" : "nearest",
    maxAnisotropy: source.aniso > 1 && source.filter === 2 ? Math.min(source.aniso, 16) : 1
  };
}
function adaptRenderInputs(packet, graphics, cutscene) {
  if (packet.format !== "stellar-draw/render-inputs/1") throw new Error("无法识别原始绘制输入版本");
  const sky = adaptSkyColors(packet.firstShot.skybox);
  const scene = cutscene.scenes[packet.firstShot.scene];
  rendererOrdering = new Map(Object.entries(scene.objects).filter(([, [kind]]) => kind.endsWith("Renderer")).flatMap(([id, [, value]]) => [[id, value], [scene.cab + ":" + id, value]]));
  const mesh = sky.mesh;
  const state = sky.renderState;
  if (state.cull !== 2 || state.srcBlend !== 5 || state.dstBlend !== 10 || state.zWrite !== 0 || state.zTest !== 4) throw new Error("首镜头渲染状态已变化");
  const camera = Object.values(graphics.cameras)[0];
  if (!camera || camera.m_ClearFlags !== 2) throw new Error("原始相机清屏方式尚未接入");
  const textureNames = ["_PattetMap", "_Noise", "_CloudMap"];
  const textures = textureNames.map((name) => textureInput(sky.textures[name]));
  const fragmentBuffers = sky.constantBuffers.fragment;
  const vertexBuffers = sky.constantBuffers.vertex;
  const vertex = [
    [0, vectors(mesh.positions, mesh.vertices, 3, 1)],
    [1, mesh.colors ? vectors(mesh.colors, mesh.vertices, 4) : new Float32Array(mesh.vertices * 4).fill(1)],
    [4, vectors(mesh.uv, mesh.vertices, 2)],
    [5, new Float32Array(mesh.vertices * 4)],
    [6, new Float32Array(mesh.vertices * 4)]
  ].map(([location, data]) => ({
    arrayStride: 16,
    attributes: [{ shaderLocation: location, offset: 0, format: "float32x4" }],
    data
  }));
  return {
    duration: cutscene.scenes[packet.firstShot.scene].timeline.fixedDuration,
    scope: "",
    source: {
      name: sky.material.name,
      vertex: sky.wgsl.vertexGroup1,
      fragment: sky.wgsl.fragment,
      vertexGroup: 1,
      vertexBuffers: vertex,
      textures,
      groups: [
        [
          { binding: 0, kind: "uniform", data: hexBytes(fragmentBuffers.slot0_Material) },
          {
            binding: 1,
            kind: "uniform",
            data: hexBytes(fragmentBuffers.slot1_Time),
            fields: sky.uniforms.fragment["1"][1]
          },
          ...[0, 2, 1].map((texture, index) => ({
            binding: index + 2,
            kind: "sampler",
            descriptor: sampler(sky.textures[textureNames[texture]].sampler)
          })),
          ...textures.map((_, texture) => ({ binding: texture + 5, kind: "texture", texture }))
        ],
        [
          { binding: 0, kind: "uniform", data: hexBytes(vertexBuffers.slot0_Globals) },
          { binding: 1, kind: "uniform", data: hexBytes(vertexBuffers.slot1_UnityPerDraw) },
          {
            binding: 2,
            kind: "uniform",
            data: hexBytes(vertexBuffers.slot2_UnityPerFrame),
            fields: sky.uniforms.vertex["2"][1]
          }
        ]
      ],
      indices: mesh.indices,
      indexFormat: "uint32",
      indexCount: mesh.submeshes.reduce((sum, submesh) => sum + submesh.indexCount, 0),
      primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: "back" },
      blend: {
        color: { operation: "add", srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
        alpha: { operation: "add", srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" }
      },
      clearColor: camera.m_BackGroundColor,
      depth: { depthWriteEnabled: false, depthCompare: gpuDepthCompare(state.zTest) },
      depthClearValue: farClearDepth(),
      linearColorSpace: graphics.playerSettings.m_ActiveColorSpace === 1,
      sortKey: sourceRenderOrder(sky.renderer, state.queue),
      background: true
    }
  };
}
export {
  adaptRenderInputs,
  hexBytes,
  sampler,
  sourceRenderOrder,
  sourceRendererAllowsHalfResolution,
  vectors
};
