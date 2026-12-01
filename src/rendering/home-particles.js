import { fetchAsset } from "../assets.js";
import { createParticleDrawSource, sourceMeshColorBytes, fillParticleMeshColors } from "./particle-draw.js";
import { materializeParticleDraw } from "./particle-assets.js";
import { hexBytes } from "./inputs.js";
import { multiply, inverse } from "./camera-animation.js";
const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const read = async (url) => {
  const response = await fetchAsset(url);
  if (!response.ok) throw new Error(`原首页粒子读取失败：${url} (${response.status})`);
  return new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
};
const floats = (bytes) => new Float32Array(bytes.slice().buffer);
const base64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)));
const rotateZ = (angle) => new Float32Array([Math.cos(angle), Math.sin(angle), 0, 0, -Math.sin(angle), Math.cos(angle), 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
function decodeFrame(frame, record, vertices) {
  if (!frame.count) return [];
  const geometry = frame.nativeGeometry, bytes = hexBytes(geometry.vertices);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: frame.count }, (_, particle) => {
    const inputs = {};
    for (const mapping of record.mappings) {
      const width = mapping.formatCode === 2 ? 1 : 4;
      if (![0, 2].includes(mapping.formatCode) || mapping.alignedByteOffset + mapping.components * width > geometry.definedBytes) {
        throw new Error("原首页粒子声明读取了对齐填充");
      }
      const output = inputs[mapping.semantic] ??= new Float32Array(vertices * 4);
      for (let vertex = 0; vertex < vertices; vertex++) {
        output[vertex * 4 + 3] = mapping.padding?.w ?? 1;
        for (let lane = 0; lane < mapping.components; lane++) {
          const offset = (particle * vertices + vertex) * geometry.stride + mapping.alignedByteOffset + lane * width;
          output[vertex * 4 + mapping.lane + lane] = width === 1 ? view.getUint8(offset) / 255 : view.getFloat32(offset, true);
        }
      }
    }
    return inputs;
  });
}
function particleRecords(frame, stride, fields) {
  const bytes = hexBytes(frame.rawParticles), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offsets = new Map(fields.map((f) => [f.name, f.offset]));
  const scalar = (index, name, lane = 0) => view.getFloat32(index * stride + offsets.get(name) + lane * 4, true);
  return Array.from({ length: frame.count }, (_, index) => ({
    rotation: [0, 1, 2].map((lane) => scalar(index, "m_Rotation", lane)),
    angular: [0, 1, 2].map((lane) => scalar(index, "m_AngularVelocity", lane) + scalar(index, "m_AngularVelocityModifier", lane)),
    size: [0, 1, 2].map((lane) => scalar(index, "m_StartSize", lane)),
    remaining: scalar(index, "m_Lifetime"),
    lifetime: scalar(index, "m_StartLifetime"),
    startColor: view.getUint32(index * stride + offsets.get("m_StartColor"), true)
  }));
}
function gradientAlpha(gradient, normalized) {
  const time = Math.min(65535, Math.max(0, Math.round(normalized * 65535)));
  const count = gradient.m_NumAlphaKeys;
  for (let i = 1; i < count; i++) {
    const end = gradient["atime" + i];
    if (time > end) continue;
    const start = gradient["atime" + (i - 1)], a = gradient["key" + (i - 1)].a, b = gradient["key" + i].a;
    return a + (b - a) * (end === start ? 0 : Math.max(0, (time - start) / (end - start)));
  }
  return gradient["key" + (count - 1)].a;
}
async function connectHomeParticles(renderer, resources, camera) {
  const [recording, abi] = await Promise.all([read("/home-particle-frames.json.gz"), read("/particle-frame-inputs.json.gz")]);
  if (!recording.complete || recording.format !== "stellar-draw/home-particle-frames/1" || recording.client.exeSha256 !== resources.client.exeSha256 || recording.items.length !== resources.items.length) {
    throw new Error("原首页粒子录制或客户端身份不符");
  }
  const ambientClouds = [], sceneEffects = [];
  for (const item of resources.items) {
    const name = item.path.at(-1).trim();
    if (name.startsWith("Cloud_Float_") || name.startsWith("Cloud_Blur_") || name.startsWith("Cloud_Ring_") || name.startsWith("Aura_Ring_")) ambientClouds.push(item);
    else if (name === "Ring_Par" || name === "StarSky_BG") sceneEffects.push(item);
    else throw new Error(`首页源图层缺少显示分类：${item.path.join("/")}`);
  }
  if (!ambientClouds.length) throw new Error("首页源场景缺少浮云图层");
  const state = {
    layers: [],
    excludedLayers: sceneEffects.map((item) => ({
      source: item.source,
      renderer: item.renderer,
      path: item.path,
      reason: ""
    })),
    count: 0,
    samples: 0,
    time: 0,
    error: null,
    scope: ""
  };
  const layers = [];
  for (const item of ambientClouds) {
    try {
      const record = recording.items.find((v) => v.source === item.source && v.renderer === item.renderer);
      if (!record) throw new Error("原首页粒子缺少同源回放");
      const frame = record.frames.find((f) => f.count), geometry = frame.nativeGeometry;
      const vertices = geometry.corners, firstInputs = decodeFrame(frame, record, vertices);
      const particles = particleRecords(frame, record.stride, abi.abi.fields);
      const source = await materializeParticleDraw(item.draw, resources);
      if (source.mesh.pointer !== record.sourceMesh.source || source.mesh.geometry.vertices !== vertices) {
        throw new Error("原首页粒子网格与原 CPU 输出不符");
      }
      const n = geometry.indicesPerParticle, nativeIndices = hexBytes(geometry.indices).slice(0, n * 2);
      const topology = new Uint16Array(nativeIndices.slice().buffer), indices = Uint32Array.from(topology);
      if ([...indices].some((i) => i >= vertices)) throw new Error("原首页粒子索引越界");
      const mesh = { ...source.mesh, geometry: {
        ...source.mesh.geometry,
        vertices,
        indices: base64(indices),
        submeshes: [{ firstByte: 0, indexCount: indices.length, firstVertex: 0, vertexCount: vertices, topology: 0 }]
      } };
      const draw = { ...source, mesh };
      const meshColors = sourceMeshColorBytes(source.mesh.geometry);
      const positions = floats(Uint8Array.from(atob(source.mesh.geometry.positions), (c) => c.charCodeAt(0)));
      const positionLanes = positions.length / vertices;
      const firstModel = floats(hexBytes(geometry.modelMatrixBytes));
      const controls = item.sourceFields;
      const motionModules = Object.entries(controls).filter(([name, value]) => name.endsWith("Module") && value?.enabled);
      const allowed = new Set(["InitialModule", "EmissionModule", "ShapeModule", "RotationModule", "ColorModule", "UVModule", "CustomDataModule"]);
      if (motionModules.some(([name]) => !allowed.has(name)) || controls.InitialModule.startSpeed.scalar !== 0 || controls.InitialModule.gravityModifier.scalar !== 0 || particles.some((p) => p.angular[0] !== 0 || p.angular[1] !== 0)) {
        throw new Error("原首页粒子包含尚未绑定的运动模块");
      }
      const entries = [];
      for (const [slot, particle] of particles.entries()) {
        if (slot && (particle.rotation[0] !== particles[0].rotation[0] || particle.rotation[1] !== particles[0].rotation[1])) {
          throw new Error("原首页粒子的独立 XY 姿态需要自己的原模型记录");
        }
        const base = multiply(firstModel, rotateZ(particle.rotation[2] - particles[0].rotation[2]));
        if (slot) for (let column = 0; column < 3; column++) for (let row = 0; row < 3; row++) {
          base[column * 4 + row] *= particle.size[column] / particles[0].size[column];
        }
        for (let row = 0; row < 3; row++) {
          base[12 + row] = firstInputs[slot].POSITION0[row];
          for (let column = 0; column < 3; column++) base[12 + row] -= base[column * 4 + row] * positions[column];
        }
        const uniforms = { _HalfResParticleSamplingMipBias: [0] };
        const toon = draw.requiredRuntimeFields.find((f) => f.name === "_ToonPerspectiveRootPosWSArray");
        if (toon) {
          if (new Map(draw.material.record.floats).get("_ToonPerspectiveEnable") !== 0) throw new Error("原首页 Toon 分支缺少原运行时输入");
          uniforms[toon.name] = new Float32Array(toon.shape[1] * toon.shape[2] * (toon.shape[4] || 1));
        }
        const src = createParticleDrawSource(draw, {
          modelMatrix: identity,
          inverseModelMatrix: identity,
          vertexInputs: firstInputs[slot],
          cameraMatrix: camera.matrix,
          viewMatrix: camera.view,
          inverseViewMatrix: camera.inverseView,
          cameraPosition: camera.position,
          projectionParams: camera.projectionParams,
          zBufferParams: camera.zBufferParams,
          timeVector: [0, 0, 0, 0],
          exposureScale: 0,
          worldTransformParams: [0, 0, 0, 1],
          uniforms,
          sortKey: [item.rendererFields.m_SortingOrder, draw.renderState.effectiveQueue]
        });
        const index = await renderer.addDraw(src);
        const inputs = src.vertexBuffers.map((buffer, slot2) => ({ slot: slot2, semantic: draw.mesh.vertexBindings[buffer.attributes[0].shaderLocation] }));
        const names = new Set(src.groups.flat().flatMap((v) => Object.keys(v.fields ?? {})));
        const output = Object.fromEntries(Object.entries(firstInputs[slot]).map(([name, values]) => [name, values.slice()]));
        entries.push({
          index,
          particle,
          base,
          original: firstInputs[slot],
          output,
          inputs,
          names,
          inverseBase: particle.angular[2] ? inverse(base) : identity,
          angle: particle.rotation[2],
          remaining: particle.remaining
        });
      }
      layers.push({ item, record, entries, positions, positionLanes, vertices, meshColors, steps: 0 });
      state.layers.push({
        source: item.source,
        renderer: item.renderer,
        particles: particles.length,
        samples: record.frames.length,
        receipt: record.receipt,
        sourceSortingOrder: item.rendererFields.m_SortingOrder,
        sourceQueue: draw.renderState.effectiveQueue
      });
      state.samples += record.frames.length;
    } catch (error) {
      throw new Error(`原首页图层 ${item.path.join("/")}：${error.message}`, { cause: error });
    }
  }
  state.update = (time) => {
    state.time = time;
    state.count = 0;
    const steps = Math.floor(time * 60), delta = Math.fround(1 / 60);
    for (const layer of layers) {
      while (layer.steps < steps) {
        for (const entry of layer.entries) {
          const p = entry.particle;
          entry.angle = Math.fround(entry.angle + Math.fround(p.angular[2] * delta));
          entry.remaining = Math.fround(entry.remaining - delta);
          if (entry.remaining <= 0 && layer.item.sourceFields.looping) {
            entry.remaining = p.lifetime;
            entry.angle = p.rotation[2] - p.angular[2] * (p.lifetime - p.remaining);
          }
        }
        layer.steps++;
      }
      for (const entry of layer.entries) {
        const p = entry.particle;
        renderer.setDrawActive(entry.index, entry.remaining > 0);
        if (entry.remaining <= 0) continue;
        state.count++;
        const model = multiply(entry.base, rotateZ(entry.angle - p.rotation[2]));
        const transform = multiply(model, entry.inverseBase);
        for (let vertex = 0; vertex < layer.vertices; vertex++) {
          for (let row = 0; row < 3; row++) {
            let change = 0;
            for (let column = 0; column < 3; column++) change += (model[column * 4 + row] - entry.base[column * 4 + row]) * layer.positions[vertex * layer.positionLanes + column];
            entry.output.POSITION0[vertex * 4 + row] = entry.original.POSITION0[vertex * 4 + row] + change;
            if (entry.output.NORMAL0 && p.angular[2]) {
              let value = 0;
              for (let column = 0; column < 3; column++) value += transform[column * 4 + row] * entry.original.NORMAL0[vertex * 4 + column];
              entry.output.NORMAL0[vertex * 4 + row] = value;
            }
          }
        }
        const color = layer.item.sourceFields.ColorModule;
        if (color.enabled) {
          if (color.gradient.minMaxState !== 1) throw new Error("原首页颜色寿命曲线分支未绑定");
          const alpha = gradientAlpha(color.gradient.maxGradient, 1 - entry.remaining / p.lifetime);
          const byte = Math.max(0, Math.min(255, Math.round(alpha * (p.startColor >>> 24))));
          const rgba = (p.startColor & 16777215 | byte << 24) >>> 0;
          fillParticleMeshColors(entry.output.COLOR0, layer.meshColors, rgba);
        }
        for (const input of entry.inputs) renderer.setVertexData(entry.index, input.slot, entry.output[input.semantic]);
        for (const [name, value] of Object.entries({
          unity_MatrixVP: camera.matrix,
          unity_MatrixV: camera.view,
          unity_MatrixInvV: camera.inverseView,
          _WorldSpaceCameraPos: camera.position,
          _ProjectionParams: camera.projectionParams,
          _ZBufferParams: camera.zBufferParams
        })) {
          if (entry.names.has(name)) renderer.setUniform(name, value, entry.index);
        }
      }
    }
  };
  state.update(0);
  return state;
}
export {
  connectHomeParticles
};
