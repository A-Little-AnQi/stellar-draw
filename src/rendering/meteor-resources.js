import { decodeBytes } from "./renderer.js";
const sha256 = async (bytes) => Array.from(
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  (value) => value.toString(16).padStart(2, "0")
).join("");
const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function matched(proof) {
  return proof?.passesMatched === true && Number.isInteger(proof.instructions) && proof.instructions > 0 && digest(proof.traceSha256);
}
function clientHash(client, filename) {
  const matches = Object.entries(client ?? {}).filter(([path]) => path.replaceAll("\\", "/").split("/").at(-1).toLowerCase() === filename);
  if (matches.length !== 1 || !digest(matches[0][1])) throw new Error(`原生默认纹理客户端身份缺失：${filename}`);
  return matches[0][1];
}
function mergeMeteorResources(draw, supplement, drawSha256) {
  if (!supplement) return draw;
  if (supplement.format !== "stellar-draw/meteor-resource-inputs/1" || supplement.generator.meteorInputSha256 !== drawSha256 || supplement.mesh.pointer !== draw.mesh.pointer || supplement.generator.identity.shader.pointer !== draw.shader.pointer) {
    throw new Error("流星补充资源与原始绘制包身份不符");
  }
  const textures = { ...draw.textures };
  const textureSlots = { ...draw.reflection.textureSlots };
  for (const [property, source] of Object.entries(supplement.textures)) {
    const binding = supplement.bindings[property];
    if (binding?.status !== "material-pointer" || binding.texture !== source.pointer || source.reader?.consumed !== source.objectBytes) throw new Error(`流星原始资源关联不完整：${property}`);
    if (textures[property] && textures[property].pointer !== source.pointer) throw new Error(`流星纹理指针冲突：${property}`);
    textures[property] = { ...source, sampler: { ...source.sampler, aniso: source.sampler.anisotropy } };
    textureSlots[property] = binding.reflection;
  }
  const mesh = { ...draw.mesh, geometry: { ...draw.mesh.geometry } };
  if (supplement.mesh.tangent.status === "source-channel") {
    if (!supplement.mesh.tangent.data || supplement.mesh.tangent.count !== mesh.geometry.vertices) {
      throw new Error("流星原始切线流长度不符");
    }
    mesh.geometry.tangents = supplement.mesh.tangent.data;
  }
  return {
    ...draw,
    mesh,
    textures,
    reflection: { ...draw.reflection, textureSlots },
    resourceEvidence: {
      mesh: supplement.mesh.objectSha256,
      gaps: supplement.gaps,
      cubeUploadOrientationVerified: supplement.textures._CubeMap?.layout.clientUploadOrientationVerified
    }
  };
}
async function bindMeteorDefaultWhite(draw, supplement, record, cutscene) {
  const property = "_Matcap02";
  const capture = record?.packet;
  const binding = supplement?.bindings?.[property];
  const material = draw.material.record.textures.filter((entry) => entry.property === property);
  const shader = binding?.shaderProperty;
  if (material.length !== 1 || material[0].texture !== null || binding?.status !== "shader-default-native-capture" || binding.materialValue !== null || binding.sourcePacket !== "default-texture-inputs.json.gz" || shader?.name !== property || shader.type !== 4 || shader.textureDimension !== 2 || shader.textureDefault !== "white" || supplement.generator.identity.shader.objectSha256 !== draw.shader.rawSha256) {
    throw new Error("流星 Matcap02 未闭合到原始 Shader 的 2D white 默认声明");
  }
  if (capture?.format !== "stellar-draw/default-texture-inputs/2" || !digest(record.sha256) || record.sha256 !== binding.sourcePacketSha256 || record.sha256 !== supplement.generator.identity.nativeDefaultTextureSha256) {
    throw new Error("原生默认纹理捕获包与流星默认资源索引身份不符");
  }
  const exe = Object.entries(capture.client ?? {}).filter(([path]) => /\.exe$/i.test(path));
  if (exe.length !== 1 || exe[0][1] !== cutscene.client?.exeSha256 || clientHash(capture.client, "global-metadata.dat") !== cutscene.metadata?.["global-metadata.dat"] || clientHash(capture.client, "startup-metadata.dat") !== cutscene.metadata?.["startup-metadata.dat"]) {
    throw new Error("原生默认纹理的 EXE 或 metadata 与当前演出客户端不符");
  }
  const post = capture.postFactoryProof;
  if (!matched(capture.factoryProof) || post?.passesMatched !== true || !matched(post.publisher) || !matched(post.pointerGetter) || !["get_filterMode", "get_anisoLevel", "get_mipMapBias", "get_wrapMode"].every((name2) => matched(post.samplerGetters?.[name2])) || !digest(capture.postFactoryCheckpoint?.key) || capture.sourceJournals?.length !== 2 || !capture.sourceJournals.every((journal) => digest(journal.sha256))) {
    throw new Error("原生默认纹理缺少整厂、原发布槽或 getter 的双回放证明");
  }
  const pixels = capture.pixels;
  if (!pixels || pixels.format !== "rgba8unorm" || pixels.mipLevelCount !== 1 || ![pixels.width, pixels.height].every((value) => Number.isInteger(value) && value > 0) || pixels.width * pixels.height * 4 !== pixels.payloadBytes || pixels.payloadBytes !== 64 || !digest(pixels.sha256) || pixels.sha256 !== binding.payloadSha256) {
    throw new Error("原生默认纹理尺寸、格式或64字节载荷身份不符");
  }
  const payload = decodeBytes(pixels.payloadBase64);
  if (payload.byteLength !== pixels.payloadBytes || await sha256(payload) !== pixels.sha256) {
    throw new Error("原生默认纹理完整载荷 SHA-256 不符");
  }
  const uploads = capture.gpuIo?.filter((event) => event.kind === "gpu-texture-upload");
  const samplers = capture.gpuIo?.filter((event) => event.kind === "gpu-texture-sampler");
  if (uploads?.length !== 1 || samplers?.length !== 1 || uploads[0].dimensionRaw !== 2 || uploads[0].resource !== samplers[0].resource || uploads[0].payloadBytes !== payload.byteLength || uploads[0].payloadSha256 !== pixels.sha256 || uploads[0].payloadBase64 !== pixels.payloadBase64 || JSON.stringify(uploads[0].stackArguments32.slice(0, 3)) !== JSON.stringify([payload.byteLength, pixels.width, pixels.height]) || uploads[0].stackArguments32[3] !== pixels.gpuFormatRaw || uploads[0].stackArguments32[4] !== pixels.mipLevelCount || samplers[0].descriptorHex?.length !== 80) {
    throw new Error("原生默认纹理的实际 GPU 上传和 sampler 描述未闭合");
  }
  const sourceSampler = capture.sampler;
  const sameSampler = ["filter", "anisotropy", "mipBias", "wrapU", "wrapV", "wrapW"].every((name2) => Number.isFinite(sourceSampler?.[name2]) && sourceSampler[name2] === binding.sampler?.[name2]);
  if (!sameSampler || ![0, 1, 2].includes(sourceSampler.filter) || ![sourceSampler.wrapU, sourceSampler.wrapV, sourceSampler.wrapW].every((value) => [0, 1, 2].includes(value)) || !Number.isInteger(sourceSampler.anisotropy) || sourceSampler.anisotropy < 0 || sourceSampler.mipBias !== 0) {
    throw new Error("原生默认纹理采样参数不符或超出已接入范围");
  }
  const slots = draw.reflection.textureSlots[property];
  if (!slots || !Number.isInteger(slots.textureIndex) || !Number.isInteger(slots.samplerIndex) || !new RegExp(`var\\s+t${slots.textureIndex}_\\s*:\\s*texture_2d<f32>`).test(draw.wgsl.fragment) || !new RegExp(`var\\s+s${slots.samplerIndex}_\\s*:\\s*sampler`).test(draw.wgsl.fragment)) {
    throw new Error("原始流星程序的 Matcap02 纹理或 sampler 槽反射不符");
  }
  if (draw.textures[property]) throw new Error("流星 Matcap02 已存在另一份纹理输入");
  const nameEvent = capture.gpuIo.find((event) => event.kind === "gpu-texture-name" && event.resource === uploads[0].resource);
  const name = nameEvent ? new TextDecoder().decode(decodeBytes(
    Uint8Array.from(nameEvent.nameBytes.match(/../g) ?? [], (value) => parseInt(value, 16))
  )) : "Native default texture";
  const texture = {
    name,
    pointer: null,
    width: pixels.width,
    height: pixels.height,
    mipCount: pixels.mipLevelCount,
    format: { unity: 4, name: "RGBA32", webgpu: pixels.format },

    colorSpace: pixels.format === "rgba8unorm" ? 0 : void 0,
    fullStreamBase64: pixels.payloadBase64,
    payloadBytes: payload.byteLength,
    sampler: { ...sourceSampler, aniso: sourceSampler.anisotropy },
    sourceSpan: `native factory ${capture.factoryProof.traceSha256}, publisher ${post.publisher.traceSha256}`
  };
  return {
    ...draw,
    textures: { ...draw.textures, [property]: texture },
    resourceEvidence: { ...draw.resourceEvidence, nativeDefaultWhite: {
      sourcePacketSha256: record.sha256,
      payloadSha256: pixels.sha256,
      bytes: payload.byteLength,
      sourceShaderDefault: shader.textureDefault,
      textureIndex: slots.textureIndex,
      samplerIndex: slots.samplerIndex,
      sampler: sourceSampler,
      factoryTraceSha256: capture.factoryProof.traceSha256,
      publisherTraceSha256: post.publisher.traceSha256,
      pointerGetterTraceSha256: post.pointerGetter.traceSha256,
      managedUnwrapExecuted: post.managedUnwrapExecuted,
      runtimeMaterialResolverExecuted: binding.runtimeMaterialResolverExecuted,
      sourceBoundaries: capture.gaps
    } }
  };
}
export {
  bindMeteorDefaultWhite,
  mergeMeteorResources
};
