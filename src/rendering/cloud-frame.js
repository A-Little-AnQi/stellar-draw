import { fetchAsset } from "../assets.js";
import { decodeBytes } from "./renderer.js";
import { createParticleDrawSource } from "./particle-draw.js";
import { inverse, multiply, trs } from "./camera-animation.js";
import { reconstructTangents } from "./mesh-tangents.js";
async function packet(url) {
  const response = await fetchAsset(url);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`云层输入读取失败 (${response.status})`);
  return url.endsWith(".gz") ? new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json() : response.json();
}
const cameraFields = new Set([
  "unity_ObjectToWorld",
  "unity_WorldToObject",
  "unity_MatrixVP",
  "unity_MatrixV",
  "unity_MatrixInvV",
  "_WorldSpaceCameraPos",
  "_Time",
  "_ProjectionParams",
  "_ZBufferParams",
  "unity_WorldTransformParams",
  "_AutoExposureScale"
]);
function inputGaps(draw) {
  const requiredGPUResources = [];
  for (const stage of ["vertex", "fragment"]) {
    const code = stage === "vertex" ? draw.wgsl.vertexGroup1 : draw.wgsl.fragment;
    for (const [, group, binding, resource, slot, type] of code.matchAll(
      /@group\((\d+)\)\s*@binding\((\d+)\)\s*var\s+([st])(\d+)_\s*:\s*([^;]+);/g
    )) {
      const field = resource === "s" ? "samplerIndex" : "textureIndex";
      const properties = Object.entries(draw.reflection.textureSlots).filter(([, value]) => value[field] === Number(slot));
      if (properties.length && properties.every(([property]) => draw.textures[property])) continue;
      if (stage === "fragment" && resource === "t" && slot === "1" && draw.requiredRuntimeFields.some((f) => f.name === "_AutoExposureScale" && /t1.*unused/.test(f.provider))) continue;
      requiredGPUResources.push({
        stage,
        group: Number(group),
        binding: Number(binding),
        resource: `${resource}${slot}`,
        type: type.trim(),
        producer: "native engine GPU resource binding",
        properties: properties.map(([property]) => property),
        consumer: `${stage}/group${group}/binding${binding}`
      });
    }
  }
  return {
    material: draw.material.record.name,
    shader: draw.shader.pointer,
    pass: draw.shader.passName,
    requiredRuntimeFields: draw.requiredRuntimeFields.filter((field) => !cameraFields.has(field.name)).map((field) => {
      const code = field.stage === "vertex" ? draw.wgsl.vertexGroup1 : draw.wgsl.fragment;
      const structure = new RegExp(`var<uniform>\\s+cb${field.slot}_\\d+_:\\s*(\\w+)`).exec(code)?.[1];
      return {
        ...field,
        structure,
        bufferByteSize: draw.reflection.constantBuffers[field.stage][field.slot].byteSize,
        producer: "native engine constant provider",
        consumer: `${field.stage}/cb${field.slot}@${field.byteOffset}`
      };
    }),
    requiredVertexInputs: [...new Set([
      ...draw.mesh.runtimeVertexInputs,
      ...Object.values(draw.mesh.vertexBindings).filter((semantic) => {
        const key = {
          POSITION0: "positions",
          NORMAL0: "normals",
          TEXCOORD0: "uv",
          COLOR0: "colors",
          TEXCOORD1: "uv1",
          TEXCOORD2: "uv2",
          TEXCOORD3: "uv3",
          TANGENT0: "tangents"
        }[semantic];
        return !key || !draw.mesh.geometry[key];
      })
    ])].filter((semantic) => semantic !== "COLOR0").map((semantic) => ({ semantic, consumer: `vertex/location${Object.entries(draw.mesh.vertexBindings).find(([, value]) => value === semantic)?.[0]}`, producer: "native particle renderer vertex stream" })),
    requiredGPUResources
  };
}
async function connectCloudBirth(renderer, renderInputs, cameraState, cutscene, streamPacking = null) {
  const [primaryDraw, frames, batch, births, evolution, composition] = await Promise.all([
    packet("/particle-render-inputs.json.gz"),
    packet("/particle-frame-inputs.json.gz"),
    packet("/particle-render-batch.json.gz"),
    packet("/particle-birth-inputs.json.gz"),
    packet("/cloud-evolution-inputs.json.gz"),
    packet("/data/cloud-preview-composition.json")
  ]);
  if (!primaryDraw || !frames) return null;
  if (frames.format !== "particle-frame-inputs/1" || !frames.frames.length) throw new Error("云层原生初态输入版本不符");
  if (batch && batch.format !== "stellar-draw/particle-render-batch/1" || births && births.format !== "particle-birth-inputs/1") throw new Error("云层批量输入版本不符");
  const layers = [];
  const scene = cutscene.scenes[renderInputs.firstShot.scene];
  const qualify = (value) => String(value).includes(":") ? String(value) : `${scene.cab}:${value}`;
  const draw = { ...primaryDraw, system: {
    ...primaryDraw.system,
    particleSystem: qualify(primaryDraw.system.particleSystem),
    renderer: qualify(primaryDraw.system.renderer),
    gameObject: qualify(primaryDraw.system.gameObject)
  } };
  const cameraWindows = Object.values(scene.timeline.tracksById).filter((track) => track.class === "CinemachineTrack" && !track.muted).flatMap((track) => track.clips).filter((slot) => slot.start === 0 && scene.timeline.assetsById[slot.asset]?.virtualCamera?.sceneBinding === renderInputs.firstShot.camera.vcam);
  if (cameraWindows.length !== 1) throw new Error("首镜头原始可见时间窗无法唯一绑定");
  const visibleWindow = [cameraWindows[0].start, cameraWindows[0].start + cameraWindows[0].duration];
  if (composition && (composition.format !== "stellar-draw/cloud-preview-composition/1" || composition.userDirectedCorrection !== true || !Array.isArray(composition.layers) || composition.client?.exeSha256 !== cutscene.client.exeSha256)) {
    throw new Error("云洞参考合成配置与当前客户端不符");
  }
  const unresolved = [];
  if (evolution && evolution.format !== "stellar-draw/cloud-evolution/1") throw new Error("云层原生演化输入版本不符");
  const evolved = new Map((evolution?.items ?? []).filter((row) => row.complete && row.frames?.at(-1)?.time >= visibleWindow[1] && row.restart?.passesMatched && Object.entries(row.identity.client).some(([path, sha]) => /\.exe$/i.test(path) && sha === cutscene.client.exeSha256)).map((row) => [row.source.cab + ":" + row.source.pathId, row]));
  const connected = new Set();
  async function connect(material, sequence, source, bindings, closure) {
    const description = {
      source,
      name: material.system.gameObjectPath?.at(-1) ?? sequence[0]?.source.name,
      ...inputGaps(material)
    };
    try {
      const referenceRule = composition?.layers.find((rule) => rule.source === source);
      if (referenceRule && (!["exclude-overlay", "limit-instances"].includes(referenceRule.action) || referenceRule.action === "limit-instances" && (!Number.isInteger(referenceRule.maximumInstances) || referenceRule.maximumInstances < 1) || referenceRule.shader.pointer !== material.shader.pointer || referenceRule.shader.rawSha256 !== material.shader.rawSha256 || referenceRule.window.some((value, slot) => value !== visibleWindow[slot]))) {
        throw new Error("云洞参考合成层与原始资源身份不符");
      }
      const instanceLimit = referenceRule?.action === "limit-instances" ? referenceRule.maximumInstances : null;
      const layer = await connectSequence(
        renderer,
        material,
        sequence,
        renderInputs,
        cameraState,
        cutscene,
        bindings,
        closure,
        streamPacking,
        instanceLimit
      );
      if (layer) layers.push({
        ...layer,
        source,
        name: description.name,
        material: description.material,
        referenceSuppressed: referenceRule?.action === "exclude-overlay",
        previewInstanceLimit: instanceLimit
      });
      connected.add(source);
    } catch (error) {
      unresolved.push({
        ...description,
        reason: error.message,
        ...error.requiredRuntimeNames ? { requiredRuntimeNames: error.requiredRuntimeNames } : {},
        ...error.requiredGPUResources ? { requiredGPUResources: error.requiredGPUResources } : {}
      });
    }
  }
  const primary = evolved.get(draw.system.particleSystem);
  const primaryFrames = primary ? primary.frames.map((frame) => ({
    ...frame,
    emitterChain: primary.emitterChain,
    checkpoint: { stage: "original-full-play-evolution", key: primary.checkpoint }
  })) : frames.frames;
  await connect(
    draw,
    primaryFrames,
    draw.system.particleSystem,
    primary?.bindings,
    primary ? { evolution: { frames: primary.frames }, rotationSource: "Quaternion.INTERNAL_CALL_Internal_FromEulerRad; original two-pass replay" } : void 0
  );
  const availableBirths = [...births?.items ?? []];
  for (const row of evolved.values()) {
    if (!availableBirths.some((b) => b.source.cab === row.source.cab && b.source.pathId === row.source.pathId)) {
      availableBirths.push({
        source: row.source,
        frame: row.frames[0],
        emitterChain: row.emitterChain,
        bindings: row.bindings,
        checkpoint: { stage: "original-reset-and-evolution", key: row.checkpoint }
      });
    }
  }
  for (const birth of availableBirths) {
    const key = birth.source.cab + ":" + birth.source.pathId;
    if (key === draw.system.particleSystem) continue;
    const updated = evolved.get(key);
    if (birth.criteria?.shapeGap && !updated?.moduleApplication.ShapeModule?.sourceEnabled) {
      unresolved.push({
        source: key,
        name: birth.source.name,
        reason: birth.criteria.shapeGap,
        producer: "native ShapeModule activation and sampling",
        consumer: "source-faithful particle position"
      });
      continue;
    }
    const material = batch?.items.find((item) => item.system.particleSystem === key);
    if (!material) {
      const evidence = batch?.unresolved.find((item) => item.system === birth.source.name);
      unresolved.push({
        source: key,
        name: birth.source.name,
        reason: evidence?.reason ?? "原始绘制输入仍待还原",
        producer: "original shader variant / reflection exporter",
        consumer: "createParticleDrawSource",
        evidence: evidence ?? null
      });
      continue;
    }
    const recorded = updated?.frames ?? birth.gpuClosure?.evolution?.frames;
    if (recorded !== void 0 && (!Array.isArray(recorded) || !recorded.length)) {
      unresolved.push({ source: key, name: birth.source.name, reason: "" });
      continue;
    }
    const sequence = (recorded ?? [birth.frame]).map((frame) => ({
      ...frame,
      emitterChain: updated?.emitterChain ?? birth.emitterChain,
      checkpoint: frame.checkpoint ?? (recorded && birth.recordedEvolution?.checkpoint ? {
        stage: "birth-checkpoint-plus-recorded-evolution",
        key: birth.recordedEvolution.checkpoint,
        source: "retained two-pass native event streams; see recordedEvolution evidence"
      } : birth.checkpoint)
    }));
    await connect(
      material,
      sequence,
      key,
      updated?.bindings ?? birth.bindings,
      updated ? {
        evolution: { frames: recorded },
        rotationSource: "Quaternion.INTERNAL_CALL_Internal_FromEulerRad; original two-pass replay",
        quaternionConvention: updated.identity.play === true ? "Original Play, module activation and Simulate; complete renderer/culling closure remains unverified" : "Original reset, module activation, source burst and Simulate; emitterChainTRS composer remains unverified"
      } : birth.gpuClosure
    );
  }
  for (const material of batch?.items ?? []) {
    if (connected.has(material.system.particleSystem) || (births?.items ?? []).some((b) => b.source.cab + ":" + b.source.pathId === material.system.particleSystem)) continue;
    unresolved.push({
      source: material.system.particleSystem,
      name: material.system.gameObjectPath.at(-1),
      ...inputGaps(material),
      reason: "",
      producer: "native particle state recorder",
      consumer: "connectSequence"
    });
  }
  if (composition?.layers.some((rule) => !layers.some((layer) => layer.source === rule.source && (rule.action === "exclude-overlay" ? layer.referenceSuppressed : layer.previewInstanceLimit === rule.maximumInstances)))) {
    throw new Error("云洞参考合成配置没有对应的已加载源图层");
  }
  return {
    layerCount: layers.length,
    drawCount: layers.reduce((sum, layer) => sum + layer.drawIndices.length, 0),
    count: layers.reduce((sum, layer) => sum + layer.count, 0),
    initialStateOnly: layers.every((layer) => layer.initialStateOnly),
    unresolved,
    layers: layers.map((layer) => ({
      source: layer.source,
      name: layer.name,
      material: layer.material,
      referenceSuppressed: layer.referenceSuppressed,
      previewInstanceLimit: layer.previewInstanceLimit,
      checkpoint: layer.checkpoint,
      initialStateOnly: layer.initialStateOnly,
      sampleCount: layer.sampleCount,
      drawCount: layer.drawIndices.length,
      visibleWindow: layer.visibleWindow,
      drawIndices: [...layer.drawIndices],
      compositionScope: layer.compositionScope,
      rotationSource: layer.rotationSource,
      streamGaps: layer.streamGaps ?? [],
      streamNotes: layer.streamNotes ?? [],
      programIdentity: layer.programIdentity ?? null,
      rendererClosureProven: false,
      rendererScope: "Native particle states and source program transported through the composer; complete renderer model/space binding remains unverified",
      get count() {
        return layer.count;
      },
      get selectedFrameTime() {
        return layer.selectedFrameTime;
      },
      get particles() {
        return layer.particles;
      }
    })),
    visibleWindow,
    update(time, camera) {
      for (const layer of layers) {
        if (layer.referenceSuppressed || time < visibleWindow[0] || time > visibleWindow[1]) {
          layer.setActive(false);
          layer.count = 0;
          continue;
        }
        try {
          layer.update(time, camera);
        } catch (error) {
          layer.setActive(false);
          layer.count = 0;
          if (!unresolved.some((item) => item.source === layer.source && item.reason === error.message)) {
            unresolved.push({ source: layer.source, name: layer.name, material: layer.material, reason: error.message });
          }
        }
      }
      this.count = layers.reduce((sum, layer) => sum + layer.count, 0);
    }
  };
}
async function connectSequence(renderer, draw, frames, renderInputs, cameraState, cutscene, bindings, closure, streamPacking = null, instanceLimit = null) {
  const sequence = frames.slice().sort((a, b) => a.time - b.time);
  for (const item of sequence) {
    if (!Number.isFinite(item.time) || !Number.isInteger(item.count) || item.count < 0 || item.source.pathId !== draw.system.particleSystem.split(":").at(-1) || !item.proof.count?.passesMatched || item.count && !item.proof.copy?.passesMatched) {
      throw new Error("云层原生状态与源组件不匹配");
    }
  }
  const frame = sequence.find((item) => item.count > 0);
  if (!frame) return null;
  let chain = frame.emitterChain;
  if (!chain) {
    const objects = cutscene.scenes[renderInputs.firstShot.scene].objects;
    const source = objects[frame.source.pathId][1];
    const transforms = Object.entries(objects).filter(([, [kind]]) => kind === "Transform");
    let id = transforms.find(([, [, value]]) => value.m_GameObject.m_PathID === source.m_GameObject.m_PathID)?.[0];
    chain = [];
    while (id && id !== "0") {
      const value = objects[id][1];
      chain.push({ local: value });
      id = value.m_Father.m_PathID;
    }
    if (!chain.length) throw new Error("原生云层所属层级缺失");
  }
  if (bindings && (bindings.scalingMode !== 1 || bindings.moveWithTransform !== 0 || bindings.moveWithCustomTransform?.m_PathID !== "0")) throw new Error("此粒子系统的空间绑定尚未验证");
  let emitter = trs([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
  for (const [depth, node] of chain.entries()) {
    const p = node.local.m_LocalPosition, q = node.local.m_LocalRotation, s = node.local.m_LocalScale;
    if (depth > 0 && [s.x, s.y, s.z].some((value) => value !== 1)) throw new Error("此云层初态的缩放空间尚未验证");
    emitter = multiply(trs([p.x, p.y, p.z], [q.x, q.y, q.z, q.w], [s.x, s.y, s.z]), emitter);
  }
  const mesh = draw.mesh.geometry;
  const sourceSystem = cutscene.scenes[renderInputs.firstShot.scene].objects[frame.source.pathId]?.[1];
  if (typeof sourceSystem?.InitialModule?.size3D !== "boolean") throw new Error("原始云层尺寸模式缺失");
  const streamLayer = streamPacking?.forRenderer(draw.system.renderer, draw.mesh.pointer, mesh.vertices, draw) ?? null;
  const streamGaps = [], streamNotes = [];
  let probeUniforms = null;
  const staticInputs = {};
  if (Object.values(draw.mesh.vertexBindings).includes("TANGENT0") && !mesh.tangents) {
    staticInputs.TANGENT0 = reconstructTangents(mesh);
    streamGaps.push("UV-reconstructed tangent frame; native TANGENT stream producer remains unverified");
  }
  const requiresInverse = draw.requiredRuntimeFields.some((field) => field.name === "unity_WorldToObject");
  const originalColors = mesh.colors ? new Float32Array(decodeBytes(mesh.colors).slice().buffer) : null;
  if (originalColors && originalColors.length !== mesh.vertices * 4) throw new Error("原始网格颜色流长度无效");
  function particleValues(particle, item, slot) {
    if (instanceLimit !== null && slot >= instanceLimit) return null;
    const position = particle.m_Position, rotation = particle.m_Rotation, size = particle.current.currentSize;
    if (![position.x, position.y, position.z, rotation.x, rotation.y, rotation.z, size].every(Number.isFinite) || size < 0) {
      throw new Error("此云层原生变换包含缺失、非有限或负尺寸输入");
    }
    if (size === 0) return null;
    const scale = sourceSystem.InitialModule.size3D ? ["x", "y", "z"].map((axis) => particle.current.currentSize3D?.[axis]) : [size, size, size];
    if (!scale.every(Number.isFinite)) throw new Error("缺少原始云层三维尺寸输出");
    let quaternion;
    if (particle.rotationQuaternion) {
      const q = particle.rotationQuaternion;
      const proven = q.proof?.passesMatched || typeof closure?.rotationSource === "string" && closure.rotationSource.includes("Quaternion.INTERNAL_CALL_Internal_FromEulerRad") && closure.rotationSource.includes("two-pass replay");
      quaternion = [q.x, q.y, q.z, q.w];
      if (!proven || !quaternion.every(Number.isFinite) || Math.abs(quaternion.reduce((sum, value) => sum + value * value, 0) - 1) > 1e-3) {
        throw new Error("缺少已验证的原生粒子 rotationQuaternion 输入");
      }
    } else {
      if (rotation.x !== 0 || rotation.y !== 0) throw new Error("原生粒子含 X/Y 旋转但缺少原始 Quaternion 转换输出");
      const half = rotation.z / 2;
      quaternion = [0, 0, Math.sin(half), Math.cos(half)];
    }
    const modelMatrix = multiply(emitter, trs([position.x, position.y, position.z], quaternion, scale));
    const rgba = particle.current.currentColor;
    if (!Number.isInteger(rgba) || rgba < 0 || rgba > 4294967295) throw new Error("云层原生 RGBA32 输入无效");
    const color = [rgba & 255, rgba >>> 8 & 255, rgba >>> 16 & 255, rgba >>> 24];
    const colors = new Float32Array(mesh.vertices * 4);
    for (let i = 0; i < colors.length; i++) colors[i] = (originalColors ? originalColors[i] : 1) * color[i % 4] / 255;
    const determinant = modelMatrix[0] * (modelMatrix[5] * modelMatrix[10] - modelMatrix[9] * modelMatrix[6]) - modelMatrix[4] * (modelMatrix[1] * modelMatrix[10] - modelMatrix[9] * modelMatrix[2]) + modelMatrix[8] * (modelMatrix[1] * modelMatrix[6] - modelMatrix[5] * modelMatrix[2]);
    const packed = streamLayer ? streamLayer.inputsFor(particle, item) : null;
    if (packed) {
      for (const gap of packed.gaps) if (!streamGaps.includes(gap)) streamGaps.push(gap);
    }
    if (packed) {
      for (const note of packed.notes ?? []) if (!streamNotes.includes(note)) streamNotes.push(note);
    }
    const vertexInputs = { ...staticInputs, ...packed?.inputs ?? {} };
    return {
      modelMatrix,
      inverseModelMatrix: requiresInverse ? inverse(modelMatrix) : void 0,
      vertexColors: colors,
      ...probeUniforms ? { uniforms: probeUniforms } : {},
      ...Object.keys(vertexInputs).length ? { vertexInputs } : {},


      worldTransformParams: [0, 0, 0, determinant < 0 ? -1 : 1]
    };
  }
  const layer = await createParticleSequence(renderer, draw, sequence, cameraState, {
    valuesForParticle: particleValues,
    ...closure?.evolution ? { visibleWindow: [sequence[0].time, sequence.at(-1).time] } : {}
  });
  layer.rotationSource = closure?.rotationSource ?? "Original Z-only particle rotation";
  layer.compositionScope = closure?.quaternionConvention ?? "Existing emitterChainTRS * particle TRS adapter";
  layer.streamGaps = [...streamGaps];
  layer.streamNotes = [...streamNotes];
  return layer;
}
async function createParticleSequence(renderer, draw, frames, cameraState, { valuesForFrame, valuesForParticle, visibleWindow } = {}) {
  const sequence = frames.slice().sort((a, b) => a.time - b.time);
  if (!sequence.length || typeof valuesForFrame !== "function" && typeof valuesForParticle !== "function") {
    throw new Error("原生粒子序列输入缺失");
  }
  for (const [i, item] of sequence.entries()) {
    if (!Number.isFinite(item.time) || i && item.time <= sequence[i - 1].time || !Number.isInteger(item.count) || item.count < 0 || item.count > 1 << 20 || !Array.isArray(item.particles) || item.particles.length !== item.count || item.pendingDeferredUpdate || item.source.pathId !== draw.system.particleSystem.split(":").at(-1) || !item.proof.count?.passesMatched || item.count && !item.proof.copy?.passesMatched) {
      throw new Error("原生粒子序列与源组件或回放证明不匹配");
    }
    if (item.count > 1 && typeof valuesForParticle !== "function") {
      throw new Error("多粒子序列缺少逐粒子原生状态 provider");
    }
  }
  if (visibleWindow && (visibleWindow.length !== 2 || !visibleWindow.every(Number.isFinite) || visibleWindow[0] > visibleWindow[1] || sequence.some((frame) => frame.time < visibleWindow[0] || frame.time > visibleWindow[1]))) {
    throw new Error("原生粒子序列可见时间窗无效");
  }
  const prepared = new Map();
  function values(item) {
    if (!item?.count) return [];
    if (!prepared.has(item)) {
      const items = item.particles.map((particle, index) => typeof valuesForParticle === "function" ? valuesForParticle(particle, item, index) : valuesForFrame(item));
      prepared.set(item, items.map((value) => value ? { ...value, vertexColors: value.vertexColors?.slice() } : null));
    }
    return prepared.get(item);
  }
  const firstBySlot = [];
  for (const frame of sequence) {
    for (const [slot, value] of values(frame).entries()) {
      if (value && !firstBySlot[slot]) firstBySlot[slot] = { value, frame };
    }
  }
  if (!firstBySlot.some(Boolean)) throw new Error("原生粒子序列没有可绘制状态");
  function runtime(camera, particle) {
    return {
      ...particle,
      cameraMatrix: camera.matrix ?? camera,
      viewMatrix: camera.view,
      inverseViewMatrix: camera.inverseView,
      cameraPosition: camera.cameraPosition,
      projectionParams: camera.projectionParams,
      zBufferParams: camera.zBufferParams,
      timeVector: camera.timeVector,
      exposureScale: 0
    };
  }
  const sources = firstBySlot.map((entry) => entry ? createParticleDrawSource(draw, runtime(cameraState, entry.value)) : null);
  const draws = [];
  try {
    for (const [slot, source] of sources.entries()) {
      if (!source) continue;
      const index = await renderer.addDraw(source);
      renderer.setDrawActive(index, false);
      const uniformNames = new Set(source.groups.flat().filter((entry) => entry.kind === "uniform").flatMap((entry) => Object.keys(entry.fields ?? {})));
      const colorSlot = source.vertexBuffers.findIndex((buffer) => buffer.attributes.some((attribute) => draw.mesh.vertexBindings[attribute.shaderLocation] === "COLOR0"));
      const inputSlots = new Map(source.vertexBuffers.map((buffer, bufferIndex) => [
        draw.mesh.vertexBindings[buffer.attributes[0].shaderLocation],
        bufferIndex
      ]));
      draws.push({ slot, index, uniformNames, colorSlot, inputSlots });
    }
  } catch (error) {
    for (const entry of draws) renderer.setDrawActive(entry.index, false);
    throw error;
  }
  const set = (entry, name, value) => {
    if (entry.uniformNames.has(name)) renderer.setUniform(name, value, entry.index);
  };
  let previous = null;
  const first = firstBySlot.find(Boolean).frame;
  let programIdentity = null;
  {
    const firstSource = sources.find(Boolean);
    if (firstSource) {
      const digest = async (text) => [...new Uint8Array(await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(text)
      ))].map((v) => v.toString(16).padStart(2, "0")).join("");
      programIdentity = {
        vertexBytes: firstSource.vertex.length,
        fragmentBytes: firstSource.fragment.length,
        vertexSha256: await digest(firstSource.vertex),
        fragmentSha256: await digest(firstSource.fragment)
      };
    }
  }
  return {
    drawIndex: draws[0].index,
    drawIndices: draws.map((entry) => entry.index),
    count: 0,
    checkpoint: first.checkpoint,
    programIdentity,
    initialStateOnly: sequence.length === 1,
    sampleCount: sequence.length,
    visibleWindow: visibleWindow ?? [sequence[0].time, sequence.at(-1).time],
    selectedFrameTime: null,
    particles: [],
    setActive(active) {
      for (const entry of draws) renderer.setDrawActive(entry.index, active);
      if (!active) {
        this.count = 0;
        this.selectedFrameTime = null;
        this.particles = [];
      }
    },
    update(time, camera) {
      let selected = null;
      const inWindow = !visibleWindow || time >= visibleWindow[0] && time <= visibleWindow[1];
      if (inWindow) for (const item of sequence) {
        if (item.time > time) break;
        selected = item;
      }
      const current = values(selected);
      let count = 0;
      for (const entry of draws) {
        const value = current[entry.slot];
        set(entry, "unity_MatrixVP", camera.matrix ?? camera);
        set(entry, "unity_MatrixV", camera.view);
        set(entry, "unity_MatrixInvV", camera.inverseView);
        set(entry, "_WorldSpaceCameraPos", camera.cameraPosition);
        set(entry, "_ProjectionParams", camera.projectionParams);
        set(entry, "_ZBufferParams", camera.zBufferParams);
        set(entry, "_Time", [time / 20, time, time * 2, time * 3]);
        renderer.setDrawActive(entry.index, Boolean(value));
        if (!value) continue;
        count++;
        if (selected !== previous) {
          set(entry, "unity_ObjectToWorld", value.modelMatrix);
          set(entry, "unity_WorldToObject", value.inverseModelMatrix);
          set(entry, "unity_WorldTransformParams", value.worldTransformParams);
          if (entry.colorSlot >= 0) renderer.setVertexData(entry.index, entry.colorSlot, value.vertexColors);
          for (const [semantic, bufferIndex] of entry.inputSlots) {
            if (semantic === "COLOR0") continue;
            const data = value.vertexInputs?.[semantic];
            if (data) renderer.setVertexData(entry.index, bufferIndex, data);
          }
        }
      }
      this.count = count;
      this.selectedFrameTime = selected?.time ?? null;
      this.particles = selected?.particles.map((particle, slot) => ({
        slot,
        randomSeed: particle.m_RandomSeed,
        position: particle.m_Position,
        rotation: particle.m_Rotation,
        quaternion: particle.rotationQuaternion,
        size: particle.current.currentSize,
        color: particle.current.currentColor
      })) ?? [];
      previous = selected;
    }
  };
}
export {
  connectCloudBirth,
  createParticleSequence,
  inputGaps
};
