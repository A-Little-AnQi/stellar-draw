import { fetchAsset } from "../assets.js";
import { createParticleDrawSource } from "./particle-draw.js";
import { materializeParticleDraw } from "./particle-assets.js";
import { decodeBytes } from "./renderer.js";
import { coversTimelineTime } from "./timeline-clock.js";
async function read(url) {
  const response = await fetchAsset(url);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`原伴随拖尾输入读取失败 (${response.status})`);
  return new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
}
const identity = () => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
async function connectCompanionTrails(renderer, camera, cutscene) {
  const [packet, resources, extraPacket, extraResources, selection] = await Promise.all([
    read("/lottery-companion-draws.json.gz"),
    read("/lottery-meteor-inputs.json.gz"),
    read("/lottery-companion-layer-draws.json.gz"),
    read("/lottery-companion-layer-inputs.json.gz"),
    fetchAsset("/cutscene-selection.json").then((response) => response.json())
  ]);
  const state = { count: 0, total: 10, layers: [], unresolved: [], selectedFrameTime: null, update() {
  }, setCount(total) {
    this.total = total;
  } };
  if (!packet || !resources) {
    state.unresolved.push({ reason: "" });
    return state;
  }
  if (packet.format !== "stellar-draw/lottery-companion-draws/1") throw new Error("原伴随拖尾格式不符");
  const scenePath = cutscene.scenePaths[0], scene = cutscene.scenes[scenePath];
  const normalEffects = new Set(scene.rarityGroups.normalEffects);
  const active = new Map();
  for (const count of [1, 10]) {
    const cases = selection.cases.filter((c) => c.scene === scenePath && c.inputQualityValues.length === count && c.replay.passesMatched);
    const sets = [...new Set(cases.map((c) => JSON.stringify(c.activeObjects.filter((id) => normalEffects.has(id)).sort())))];
    if (sets.length !== 1) throw new Error("原伴随流星数量显隐没有唯一已验证输出");
    active.set(count, new Set(JSON.parse(sets[0])));
  }
  const layers = [];
  const packets = [{ packet, resources }];
  if (extraPacket?.sourceComplete && extraResources) packets.push({ packet: extraPacket, resources: extraResources });
  for (const { packet: currentPacket, resources: currentResources } of packets) {
    if (currentPacket.format !== packet.format) throw new Error("原伴随拖尾补层格式不符");
    for (const item of currentPacket.items) {
      try {
        let fill = function(buffer) {
          const bytes = decodeBytes(buffer.vertexData), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          for (const input of Object.values(inputs)) input.fill(0);
          for (let vertex = 0; vertex < buffer.vertices; vertex++) {
            const at = vertex * buffer.stride;
            inputs.POSITION0.set([view.getFloat32(at, true), view.getFloat32(at + 4, true), view.getFloat32(at + 8, true), 1], vertex * 4);
            inputs.COLOR0.set([bytes[at + 12] / 255, bytes[at + 13] / 255, bytes[at + 14] / 255, bytes[at + 15] / 255], vertex * 4);
            inputs.TEXCOORD0.set([view.getFloat32(at + 16, true), view.getFloat32(at + 20, true), 0, 1], vertex * 4);
          }
          let count = 0;
          for (let i = 2; i < buffer.vertices; i++) {
            indices.set(i % 2 ? [i - 1, i - 2, i] : [i - 2, i - 1, i], count);
            count += 3;
          }
          return count;
        };
        const frames = currentPacket.frames.map((frame) => ({ time: frame.time, buffer: frame.buffers.find((buffer) => buffer.source === item.source) })).filter((frame) => frame.buffer);
        if (!frames.length) continue;
        if (frames.some((frame) => frame.buffer.stride !== 24 || frame.buffer.indices !== 0)) throw new Error("此原伴随网格的光照/索引布局尚未接入");
        const maxVertices = Math.max(...frames.map((frame) => frame.buffer.vertices));
        const maxIndices = Math.max(0, (maxVertices - 2) * 3), indices = new Uint32Array(maxIndices);
        const retained = await materializeParticleDraw(item.draw, currentResources);
        const inputs = Object.fromEntries(Object.values(retained.mesh.vertexBindings).map((name) => [name, new Float32Array(maxVertices * 4)]));
        const original = { ...retained, system: { ...retained.system, renderer: item.source } };
        const uniforms = { _HalfResParticleSamplingMipBias: [0] };
        const rootField = original.requiredRuntimeFields.find((f) => f.name === "_ToonPerspectiveRootPosWSArray");
        if (rootField) {
          if (new Map(original.material.record.floats).get("_ToonPerspectiveEnable") !== 0) throw new Error("原伴随拖尾的Toon全局尚未接入");
          uniforms._ToonPerspectiveRootPosWSArray = new Float32Array(rootField.shape[1] * rootField.shape[2] * (rootField.shape[4] || 1));
        }
        const firstCount = fill(frames[0].buffer);
        const draw = { ...original, mesh: { ...original.mesh, geometry: {
          name: "Original native TrailRenderer output",
          vertices: maxVertices,
          positions: new Float32Array(maxVertices * 3),
          uv: new Float32Array(maxVertices * 2),
          indices,
          submeshes: [{ firstByte: 0, indexCount: maxIndices, firstVertex: 0, vertexCount: maxVertices, topology: 0 }]
        } } };
        const source = createParticleDrawSource(draw, {
          modelMatrix: identity(),
          inverseModelMatrix: identity(),
          worldTransformParams: [0, 0, 0, 1],
          vertexInputs: inputs,
          uniforms,
          cameraMatrix: camera.matrix,
          viewMatrix: camera.view,
          inverseViewMatrix: camera.inverseView,
          cameraPosition: camera.cameraPosition,
          projectionParams: camera.projectionParams,
          timeVector: camera.timeVector,
          exposureScale: 0
        });
        source.indexCount = firstCount;
        const index = await renderer.addDraw(source);
        renderer.setDrawActive(index, false);
        const fields = new Set(source.groups.flat().filter((g) => g.kind === "uniform").flatMap((g) => Object.keys(g.fields)));
        const slots = source.vertexBuffers.map((buffer, slot) => ({ slot, name: draw.mesh.vertexBindings[buffer.attributes[0].shaderLocation] }));
        layers.push({ index, frames, window: currentPacket.window, host: item.host, source: item.source, inputs, indices, fill, fields, slots, last: null });
        state.layers.push({
          source: item.source,
          host: item.host,
          role: item.role ?? "Trail_Star",
          frames: frames.length,
          maxVertices,
          scope: "",
          nativeRendererVerified: false
        });
      } catch (error) {
        state.unresolved.push({ source: item.source, reason: error.message });
      }
    }
  }
  state.update = (time, currentCamera) => {
    state.count = 0;
    state.selectedFrameTime = null;
    for (const layer of layers) {
      const inWindow = coversTimelineTime(time, ...layer.window) && active.get(state.total)?.has(layer.host);
      const frame = inWindow ? layer.frames.findLast((frame2) => frame2.time <= time + 1e-9) : null;
      renderer.setDrawActive(layer.index, Boolean(frame));
      if (!frame) continue;
      if (frame !== layer.last) {
        const count = layer.fill(frame.buffer);
        for (const { slot, name } of layer.slots) renderer.setVertexData(layer.index, slot, layer.inputs[name]);
        renderer.setIndexData(layer.index, layer.indices, count);
        layer.last = frame;
      }
      for (const [name, value] of Object.entries({
        unity_MatrixVP: currentCamera.matrix,
        unity_MatrixV: currentCamera.view,
        unity_MatrixInvV: currentCamera.inverseView,
        _WorldSpaceCameraPos: currentCamera.cameraPosition,
        _ProjectionParams: currentCamera.projectionParams
      })) {
        if (layer.fields.has(name)) renderer.setUniform(name, value, layer.index);
      }
      state.count++;
      state.selectedFrameTime = frame.time;
    }
  };
  return state;
}
export {
  connectCompanionTrails
};
