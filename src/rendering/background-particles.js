import { fetchAsset } from "../assets.js";
import { createParticleDrawSource } from "./particle-draw.js";
import { materializeParticleDraw } from "./particle-assets.js";
import { hexBytes } from "./inputs.js";
import { coversTimelineTime } from "./timeline-clock.js";
const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
async function read(name) {
  const response = await fetchAsset("/" + name);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`原动态背景输入读取失败 (${response.status})`);
  return name.endsWith(".gz") ? new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json() : response.json();
}
function matchesClient(client, exe) {
  if (client?.exeSha256) return client.exeSha256 === exe;
  const entries = Object.entries(client ?? {}).filter(([name]) => /\.exe$/i.test(name));
  return entries.length === 1 && entries[0][1] === exe;
}
function attribute(record, vertices, semantic, frame) {
  if (record?.originalWrittenBytesVerified !== true || ![2, 3, 4].includes(record.components) || !["float32", "unorm8"].includes(record.storage)) {
    throw new Error(`原动态背景 ${semantic} 缺少已写入的原生属性格式`);
  }
  const width = record.storage === "float32" ? 4 : 1;
  const packed = Number.isInteger(record.byteOffset);
  const buffer = packed ? frame.nativeVertices.buffers.vertex : record;
  const bytes = hexBytes(buffer.rawBytes), mask = buffer.writtenMask ? hexBytes(buffer.writtenMask) : null;
  const stride = packed ? frame.mappedVertexLayout.strideBytes : record.components * width;
  const base = packed ? record.byteOffset : 0;
  if (!Number.isInteger(stride) || stride <= 0 || base < 0 || base + record.components * width > stride || bytes.length !== vertices * stride || mask && mask.length !== bytes.length) {
    throw new Error(`原动态背景 ${semantic} 字节数或原布局不符`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const values = new Float32Array(vertices * 4);
  for (let vertex = 0; vertex < vertices; vertex++) {
    if (record.components < 4) values[vertex * 4 + 3] = 1;
    for (let lane = 0; lane < record.components; lane++) {
      const offset = vertex * stride + base + lane * width;
      if (mask && mask.subarray(offset, offset + width).some((value2) => value2 !== 1)) {
        throw new Error(`原动态背景 ${semantic} 含未写入的原生字节`);
      }
      const value = record.storage === "float32" ? view.getFloat32(offset, true) : bytes[offset] / 255;
      if (!Number.isFinite(value)) throw new Error(`原动态背景 ${semantic} 含非有限输入`);
      values[vertex * 4 + lane] = value;
    }
  }
  return values;
}
function nativeIndices(record, vertices) {
  if (!record || ![2, 4].includes(record.elementBytes)) {
    throw new Error("原动态背景缺少原生索引格式和写入证明");
  }
  const bytes = hexBytes(record.rawBytes);
  const mask = record.writtenMask ? hexBytes(record.writtenMask) : null;
  if (!(record.originalWrittenBytesVerified === true || record.writtenBytes === bytes.length) || mask && (mask.length !== bytes.length || mask.some((value) => value !== 1))) {
    throw new Error("原动态背景索引没有完整的原写入证明");
  }
  if (bytes.length % record.elementBytes) throw new Error("原动态背景索引字节数不符");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const values = new Uint32Array(bytes.length / record.elementBytes);
  if (!values.length || values.length % 3) throw new Error("原动态背景没有完整的原三角形索引");
  for (let index = 0; index < values.length; index++) {
    const value = record.elementBytes === 2 ? view.getUint16(index * 2, true) : view.getUint32(index * 4, true);
    if (value >= vertices) throw new Error("原动态背景索引超出原顶点范围");
    values[index] = value;
  }
  return values;
}
const encode = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)));
async function verifyBuffer(record) {
  const bytes = hexBytes(record.rawBytes);
  const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((value) => value.toString(16).padStart(2, "0")).join("");
  if (sha !== record.sha256 || bytes.length !== record.bytes) throw new Error("原动态背景VB/IB内容SHA不符");
}
async function connectBackgroundParticles(renderer, cutscene, camera, isVisible) {
  const state = { layers: [], unresolved: [], count: 0, particleCount: 0, update() {
  } };
  const [resources, recording, rendererColors] = await Promise.all([
    read("scene-background-particle-inputs.json.gz"),
    read("scene-background-particle-frames.json.gz"),
    read("data/cloud-back-renderer-colors.json")
  ]);
  if (!resources) {
    state.unresolved.push({ reason: "" });
    return state;
  }
  if (resources.format !== "stellar-draw/scene-background-particle-inputs/1" || !matchesClient(resources.client, cutscene.client.exeSha256)) throw new Error("原动态背景资源客户端不符");
  if (!recording) {
    for (const item of resources.items) state.unresolved.push({
      source: item.source,
      path: item.path,
      reason: ""
    });
    return state;
  }
  if (recording.format !== "stellar-draw/scene-background-particle-frames/1" || !matchesClient(recording.client, cutscene.client.exeSha256)) {
    throw new Error("原动态背景录制格式或客户端不符");
  }
  if (recording.completeSamples !== true) {
    for (const item of resources.items) state.unresolved.push({
      source: item.source,
      path: item.path,
      reason: ""
    });
    return state;
  }
  const layers = [];
  for (const item of resources.items) {
    let index;
    try {
      if (recording.source !== item.source || recording.renderer !== item.renderer || recording.nativeParticleIdentity?.source !== item.source || recording.nativeParticleIdentity.sourceFrameObserver?.sourceRenderer !== item.renderer || JSON.stringify(recording.control) !== JSON.stringify(item.control)) {
        throw new Error("原动态背景录制与资源、控制片段不是同源");
      }
      const scene = cutscene.scenes[item.scene];
      const source = scene?.objects[item.source.split(":").at(-1)];
      const sourceRenderer = scene?.objects[item.renderer.split(":").at(-1)];
      if (scene?.cab !== item.source.split(":")[0] || source?.[0] !== "ParticleSystem" || sourceRenderer?.[0] !== "ParticleSystemRenderer" || JSON.stringify(source[1]) !== JSON.stringify(item.sourceFields) || JSON.stringify(sourceRenderer[1]) !== JSON.stringify(item.rendererFields)) {
        throw new Error("原动态背景粒子或Renderer字段身份不符");
      }
      let draw = await materializeParticleDraw(item.draw, resources);
      const program = recording.sourceProgram;
      if (program?.pointer !== draw.shader.pointer || program.rawSha256 !== draw.shader.rawSha256 || JSON.stringify(program.selectedVariant) !== JSON.stringify(draw.shader.selectedVariant)) {
        throw new Error("原动态背景最终顶点与当前Shader程序不符");
      }
      if (rendererColors?.format !== "stellar-draw/cloud-back-renderer-colors/1" || !matchesClient(rendererColors.client, cutscene.client.exeSha256) || rendererColors.receiver !== item.renderer || rendererColors.batch?.passesMatched !== true || !rendererColors.items?.length || rendererColors.items.some((color) => color.receiver !== item.renderer || color.material !== draw.material.pointer || color.sourceRoundtripMatched !== true)) throw new Error("原动态背景Renderer最终颜色链尚未闭合");
      const colors = rendererColors.items;
      for (const frame of recording.frames) {
        const emptyStartup = frame.time === 0 && frame.count === 0 && recording.motion?.startupEmpty === true && frame.nativeParticles?.copy === null;
        if (frame.nativeParticles?.count?.passesMatched !== true || !emptyStartup && frame.nativeParticles?.copy?.passesMatched !== true || frame.host?.proof?.consumer?.passesMatched !== true || frame.host?.proof?.matrix?.passesMatched !== true) {
          throw new Error("原动态背景粒子或自身静态宿主没有原生证明");
        }
        if (frame.count) {
          if (!frame.nativeVertices?.buffers?.vertex || !frame.nativeVertices.buffers.index) {
            throw new Error("原动态背景活跃样本缺少原最终VB/IB");
          }
          await Promise.all(Object.values(frame.nativeVertices.buffers).map(verifyBuffer));
        }
      }
      const frames = recording.frames.filter((frame) => frame.count > 0).map((frame) => {
        const render = frame.render;
        if (frame.nativeVertices?.proof?.passesMatched !== true || render?.accepted !== true || render.positionSpace !== "world" || !Number.isInteger(render.geometry?.vertices) || render.geometry.vertices <= 0) {
          throw new Error("原动态背景缺少已证明空间的最终原生顶点");
        }
        const vertices = render.geometry.vertices;
        const inputs = Object.fromEntries([...new Set(Object.values(draw.mesh.vertexBindings))].map((semantic) => [semantic, attribute(render.vertexInputs?.[semantic], vertices, semantic, frame)]));
        const indices = nativeIndices(render.geometry.indices ?? frame.nativeVertices.buffers.index, vertices);
        return { ...frame, vertices, inputs, indices };
      });
      if (!frames.length || frames.some((frame, ordinal) => ordinal && frame.time <= frames[ordinal - 1].time)) {
        throw new Error("原动态背景没有有序真实活跃几何样本");
      }
      const first = frames[0], motion = recording.motion, clip = item.control.clip;
      const endAge = (clip.duration * clip.timeScale + clip.clipIn) * item.sourceFields.simulationSpeed;
      if (motion?.accepted !== true || motion.kind !== "uniform-world-translation" || !Array.isArray(motion.velocity) || motion.velocity.length !== 3 || motion.velocity.some((value) => value !== 0) || motion.constantBasisColorAtlasSeedOrder !== true || motion.nativeFinalBuffersByteIdentical !== true || motion.positionSpace !== "world" || motion.sourceExplanation?.nativeModelZeroThirdColumn !== true || !Array.isArray(motion.validLocalWindow) || motion.validLocalWindow.length !== 2 || !motion.validLocalWindow.every(Number.isFinite) || motion.validLocalWindow[0] !== first.time || motion.firstAliveLocalTime !== first.time || motion.validLocalWindow[1] !== endAge || motion.validLocalWindow[0] >= motion.validLocalWindow[1] || motion.validLocalWindow[1] < frames.at(-1).time || motion.startupEmpty !== true || recording.frames[0].time !== 0 || recording.frames[0].count !== 0) {
        throw new Error("原动态背景连续运动尚无本源规则证明，拒绝静态保持出生样本");
      }
      const collapsed = motion.sourceExplanation.zeroScaleSourceTransform;
      if (!collapsed || scene.objects[collapsed.id]?.[0] !== "Transform" || JSON.stringify(scene.objects[collapsed.id][1]) !== JSON.stringify(collapsed.fields) || !item.transformChain.some((node) => node.id === collapsed.id) || collapsed.fields.m_LocalScale.z !== 0) {
        throw new Error("原动态背景零轴规则不属于本源原层级");
      }
      for (const frame of frames) {
        if (frame.count !== first.count || frame.vertices !== first.vertices || !Array.isArray(frame.models) || frame.models.length !== frame.count || frame.indices.length !== first.indices.length || frame.indices.some((value, slot) => value !== first.indices[slot]) || frame.nativeVertices.buffers.vertex.rawBytes !== first.nativeVertices.buffers.vertex.rawBytes || frame.nativeVertices.buffers.index.rawBytes !== first.nativeVertices.buffers.index.rawBytes || frame.models.some((model2) => {
          const raw = hexBytes(model2), view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
          return raw.length !== 64 || [8, 9, 10].some((lane) => view.getFloat32(lane * 4, true) !== 0);
        })) {
          throw new Error("原动态背景最终几何、图集或零模型轴并不恒定");
        }
      }
      const mesh = {
        ...draw.mesh.geometry,
        vertices: first.vertices,
        indices: encode(first.indices),
        submeshes: [{
          firstByte: 0,
          indexCount: first.indices.length,
          firstVertex: 0,
          vertexCount: first.vertices,
          topology: 0
        }]
      };
      draw = { ...draw, mesh: { ...draw.mesh, geometry: mesh } };
      const model = identity.slice();
      const runtime = {
        modelMatrix: model,
        inverseModelMatrix: identity,
        vertexInputs: first.inputs,
        vertexColors: first.inputs.COLOR0,
        worldTransformParams: [0, 0, 0, 1],
        uniforms: { _HalfResParticleSamplingMipBias: [0] },
        cameraMatrix: camera.matrix,
        viewMatrix: camera.view,
        inverseViewMatrix: camera.inverseView,
        cameraPosition: camera.cameraPosition,
        projectionParams: camera.projectionParams,
        zBufferParams: camera.zBufferParams,
        timeVector: camera.timeVector,
        exposureScale: 0
      };
      const submitted = createParticleDrawSource(draw, runtime);
      index = await renderer.addDraw(submitted);
      renderer.setDrawActive(index, false);
      const fields = new Map(submitted.groups.flat().filter((group) => group.kind === "uniform").flatMap((group) => Object.entries(group.fields)));
      for (const color of colors) {
        const field = fields.get(color.property), value = color.finalLinearRGBA;
        if (!field || field.rawShape[1] !== 1 || ![3, 4].includes(field.rawShape[2]) || field.rawShape[4] || !Array.isArray(value) || value.length !== 4 || !value.every(Number.isFinite)) {
          throw new Error("原动态背景颜色覆盖与Shader反射不符");
        }
        const bytes = hexBytes(color.finalLinearBytes), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (bytes.length !== 16 || value.some((entry, lane) => !Object.is(Math.fround(entry), view.getFloat32(lane * 4, true)))) {
          throw new Error("原动态背景最终线性颜色与原输出字节不符");
        }
        renderer.setUniform(color.property, value.slice(0, field.rawShape[2]), index);
      }
      const report = {
        source: item.source,
        path: item.path,
        material: draw.material.record.name,
        drawIndex: index,
        samples: frames.length,
        particles: first.count,
        vertexCount: first.vertices,
        activeCount: 0,
        selectedFrameTime: null,
        motionScope: motion.sourceExplanation.rule,
        originalEngineCadenceVerified: recording.nativeParticleIdentity.sourceFrameObserver.originalEngineCadenceVerified,
        scope: ""
      };
      state.layers.push(report);
      layers.push({ item, frames, motion, index, model, fields, report });
    } catch (error) {
      if (index !== void 0) renderer.setDrawActive(index, false);
      state.unresolved.push({ source: item.source, path: item.path, reason: error.message });
    }
  }
  state.update = (time, camera2) => {
    state.count = 0;
    state.particleCount = 0;
    for (const layer of layers) {
      const clip = layer.item.control.clip;
      const age = ((time - clip.start) * clip.timeScale + clip.clipIn) * layer.item.sourceFields.simulationSpeed;
      const active = coversTimelineTime(time, clip.start, clip.start + clip.duration) && isVisible(layer.item, time) && age >= layer.motion.validLocalWindow[0] && age < layer.motion.validLocalWindow[1];
      renderer.setDrawActive(layer.index, active);
      layer.report.activeCount = active ? layer.frames[0].count : 0;
      layer.report.selectedFrameTime = active ? layer.frames[0].time : null;
      if (!active) continue;
      const elapsed = age - layer.frames[0].time;
      for (let axis = 0; axis < 3; axis++) layer.model[12 + axis] = Math.fround(layer.motion.velocity[axis] * elapsed);
      for (const [name, value] of Object.entries({
        unity_ObjectToWorld: layer.model,
        unity_MatrixVP: camera2.matrix,
        unity_MatrixV: camera2.view,
        unity_MatrixInvV: camera2.inverseView,
        _WorldSpaceCameraPos: camera2.cameraPosition,
        _ProjectionParams: camera2.projectionParams,
        _ZBufferParams: camera2.zBufferParams
      })) {
        if (layer.fields.has(name)) renderer.setUniform(name, value, layer.index);
      }
      state.count++;
      state.particleCount += layer.frames[0].count;
    }
  };
  return state;
}
export {
  connectBackgroundParticles
};
