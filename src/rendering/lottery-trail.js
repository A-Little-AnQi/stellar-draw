import { fetchAsset } from "../assets.js";
import { createParticleDrawSource, sourceMeshColorBytes, fillParticleMeshColors } from "./particle-draw.js";
import { decodeBytes } from "./renderer.js";
import { inverse, multiply, trs } from "./camera-animation.js";
import { coversTimelineTime } from "./timeline-clock.js";
async function read(url) {
  const response = await fetchAsset(url);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`原拖尾输入读取失败 (${response.status})`);
  return new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
}
const xyz = (v) => [v.x, v.y, v.z];
const localMatrix = (t) => trs(xyz(t.m_LocalPosition), [...xyz(t.m_LocalRotation), t.m_LocalRotation.w], xyz(t.m_LocalScale));
async function connectLotteryTrail(renderer, camera, cutscene, streamPacking = null) {
  const [resources, states, anchor, colors] = await Promise.all([
    read("/lottery-trail-inputs.json.gz"),
    read("/lottery-trail-states.json.gz"),
    read("/lottery-trail-anchor.json.gz"),
    read("/lottery-trail-color-states.json.gz")
  ]);
  const state = {
    quality: 3,
    count: 0,
    layers: [],
    unresolved: [],
    nativeRendererVerified: false,
    selectedFrameTime: null,
    update() {
    },
    setQuality(quality) {
      this.quality = quality;
    }
  };
  if (!resources || !states || !anchor) {
    state.unresolved.push({ reason: "" });
    return state;
  }
  if (resources.format !== "stellar-draw/lottery-trail-inputs/1" || states.format !== "stellar-draw/lottery-trail-states/1" || anchor.format !== "stellar-draw/lottery-trail-anchor/1") throw new Error("原拖尾输入版本不符");
  const objects = cutscene.scenes[resources.scene].objects;
  const transforms = new Map(Object.entries(objects).filter(([, [kind]]) => kind === "Transform").map(([id, [, t]]) => [t.m_GameObject.m_PathID, { id, ...t }]));
  const layers = [];
  const gaps = [
    "Native particle renderer model/space composition remains unverified",
    "StableRandom vertex stream is held at explicit preview phase zero; original stream producer remains unverified",
    "Full-resolution preview mip bias is zero; original device global state remains unverified",
    "Original Timeline particle seed wrapper remains unverified"
  ];
  for (const item of resources.items) {
    const sourceState = states.items.find((s) => s.source === item.source) ?? colors?.items.find((s) => s.source === item.source && s.complete);
    if (!sourceState) {
      state.unresolved.push({ source: item.source, reason: "" });
      continue;
    }
    try {
      const draw = item.draw, system = item.sourceFields, frame = sourceState.frame ?? sourceState.frames[0], particle = frame.particles[0];
      const evolving = Boolean(sourceState.frames?.length);
      if (frame.count !== 1 || !frame.proof.copy?.passesMatched || !frame.proof.count?.passesMatched || particle.m_Velocity.x || particle.m_Velocity.y || particle.m_Velocity.z || Object.entries(system).some(([name, value]) => value?.enabled && !["InitialModule", "EmissionModule", ...evolving ? ["ColorModule"] : []].includes(name))) {
        throw new Error("原拖尾状态不满足静止、无年龄模块的已记录出生条件");
      }
      if (system.moveWithTransform !== 0 || draw.system.rendererFields.m_RenderAlignment !== 2) throw new Error("原拖尾空间尚未接入");
      const slot = item.control.clip, window = [slot.start, slot.start + slot.duration];
      if (particle.m_StartLifetime <= slot.duration * system.simulationSpeed + slot.clipIn) throw new Error("原拖尾出生状态不能覆盖此时间窗");
      const hostGo = item.control.asset.source.sceneBinding.split(":").at(-1);
      let node = transforms.get(system.m_GameObject.m_PathID), relative = trs([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
      while (node && node.m_GameObject.m_PathID !== hostGo) {
        relative = multiply(localMatrix(node), relative);
        const parent = objects[node.m_Father.m_PathID]?.[1];
        node = parent && transforms.get(parent.m_GameObject.m_PathID);
      }
      if (!node) throw new Error("原拖尾层级未连接到控制宿主");
      const rotation = particle.m_Rotation;
      if (rotation.x || rotation.y || system.InitialModule.rotation3D) throw new Error("原拖尾三维旋转尚未接入");
      const size = xyz(particle.current.currentSize3D), half = rotation.z / 2;
      const particleMatrix = trs(xyz(particle.m_Position), [0, 0, Math.sin(half), Math.cos(half)], size);
      const pivot = draw.system.rendererFields.m_Pivot;
      if (xyz(pivot).some((v) => v !== 0)) throw new Error("原拖尾非零pivot尚未接入");
      const mesh = draw.mesh.geometry, colors2 = new Float32Array(mesh.vertices * 4);
      const sourceColors = sourceMeshColorBytes(mesh);
      const applyColor = (value) => fillParticleMeshColors(colors2, sourceColors, value);
      applyColor(particle.current.currentColor);
      const vertexInputs = {};
      const streamLayer = streamPacking?.forRenderer(draw.system.renderer, draw.mesh.pointer, mesh.vertices, draw) ?? null;
      const packedSemantics = streamLayer ? new Set(streamLayer.semantics.keys()) : new Set();
      for (const semantic of Object.values(draw.mesh.vertexBindings)) {
        if (/^TEXCOORD[1-3]$/.test(semantic) && !packedSemantics.has(semantic)) {
          vertexInputs[semantic] = new Float32Array(mesh.vertices * 4);
        }
      }
      const layerGaps = [...gaps];
      if (streamLayer && [...streamLayer.semantics.values()].some((segments) => segments.some((segment) => segment.stream === "StableRandomXYZW"))) {
        const index2 = layerGaps.findIndex((gap) => gap.startsWith("StableRandom vertex stream"));
        if (index2 >= 0) layerGaps.splice(index2, 1);
      }
      if (!packedSemantics.has("TEXCOORD0")) {
        const uv = new Float32Array(decodeBytes(mesh.uv).slice().buffer), uv0 = new Float32Array(mesh.vertices * 4);
        for (let i = 0; i < mesh.vertices; i++) uv0.set([uv[i * 2], uv[i * 2 + 1], 0, 0], i * 4);
        vertexInputs.TEXCOORD0 = uv0;
      }
      const packedCache = new WeakMap();
      const packedInputsFor = (currentFrame) => {
        if (!streamLayer || !currentFrame) return null;
        let packed = packedCache.get(currentFrame);
        if (!packed) {
          packed = streamLayer.inputsFor(currentFrame.particles[0], currentFrame);
          packedCache.set(currentFrame, packed);
          for (const gap of packed.gaps) if (!layerGaps.includes(gap)) layerGaps.push(gap);
        }
        return Object.keys(packed.inputs).length ? packed.inputs : null;
      };
      Object.assign(vertexInputs, packedInputsFor(frame) ?? {});
      const uniforms = { _HalfResParticleSamplingMipBias: [0] };
      if (draw.requiredRuntimeFields.some((f) => f.name === "_ToonPerspectiveRootPosWSArray")) {
        const enabled = new Map(draw.material.record.floats).get("_ToonPerspectiveEnable");
        if (enabled !== 0) throw new Error("原拖尾透视根位置全局尚未接入");
        uniforms._ToonPerspectiveRootPosWSArray = new Float32Array(32);
      }
      const modelFor = (sample) => multiply(multiply(new Float32Array(sample.hostWorldMatrix), relative), particleMatrix);
      const model = modelFor(anchor.frames[0]);
      const runtime = {
        modelMatrix: model,
        inverseModelMatrix: inverse(model),
        vertexColors: colors2,
        vertexInputs,
        uniforms,
        cameraMatrix: camera.matrix,
        viewMatrix: camera.view,
        inverseViewMatrix: camera.inverseView,
        cameraPosition: camera.cameraPosition,
        projectionParams: camera.projectionParams,
        timeVector: camera.timeVector,
        exposureScale: 0
      };
      const source = createParticleDrawSource(draw, runtime), index = await renderer.addDraw(source);
      renderer.setDrawActive(index, false);
      const names = new Set(source.groups.flat().filter((g) => g.kind === "uniform").flatMap((g) => Object.keys(g.fields)));
      const colorSlot = source.vertexBuffers.findIndex((buffer) => buffer.attributes.some((a) => draw.mesh.vertexBindings[a.shaderLocation] === "COLOR0"));
      const inputSlots = new Map(source.vertexBuffers.map((buffer, bufferIndex) => [
        draw.mesh.vertexBindings[buffer.attributes[0].shaderLocation],
        bufferIndex
      ]));
      layers.push({
        quality: item.quality,
        source: item.source,
        name: item.path.at(-1),
        index,
        names,
        window,
        modelFor,
        slot,
        system,
        sourceState,
        evolving,
        colorSlot,
        inputSlots,
        applyColor,
        colorBuffer: colors2,
        packedInputsFor
      });
      state.layers.push({
        quality: item.quality,
        source: item.source,
        name: item.path.at(-1),
        originalMesh: draw.mesh.pointer,
        originalMaterial: draw.material.pointer,
        window,
        controlSamples: anchor.frames.length,
        nativeBirthCount: frame.count,
        nativeColorSamples: sourceState.frames?.length ?? 1,
        nativeRendererVerified: false,
        psrStreamPacking: Boolean(streamLayer),
        gaps: layerGaps
      });
    } catch (error) {
      state.unresolved.push({ source: item.source, reason: error.message });
    }
  }
  state.update = (time, currentCamera) => {
    const sample = anchor.frames.findLast((f) => f.time <= time + 1e-9);
    state.count = 0;
    state.selectedFrameTime = sample?.time ?? null;
    for (const layer of layers) {
      const active = Boolean(sample && state.quality === layer.quality && coversTimelineTime(time, ...layer.window));
      renderer.setDrawActive(layer.index, active);
      if (!active) continue;
      const model = layer.modelFor(sample);
      if (layer.evolving) {
        const age = ((time - layer.slot.start) * layer.slot.timeScale + layer.slot.clipIn) * layer.system.simulationSpeed;
        const colorFrame = layer.sourceState.frames.findLast((f) => f.time <= age + 1e-9);
        if (!colorFrame || age > layer.sourceState.frames.at(-1).time + 1e-9) {
          renderer.setDrawActive(layer.index, false);
          continue;
        }
        layer.applyColor(colorFrame.particles[0].current.currentColor);
        if (layer.colorSlot >= 0) renderer.setVertexData(layer.index, layer.colorSlot, layer.colorBuffer);
        const packed = layer.packedInputsFor(colorFrame);
        if (packed) for (const [semantic, bufferIndex] of layer.inputSlots) {
          if (semantic === "COLOR0") continue;
          if (packed[semantic]) renderer.setVertexData(layer.index, bufferIndex, packed[semantic]);
        }
      }
      for (const [name, value] of Object.entries({
        unity_ObjectToWorld: model,
        unity_WorldToObject: inverse(model),
        unity_MatrixVP: currentCamera.matrix,
        unity_MatrixV: currentCamera.view,
        unity_MatrixInvV: currentCamera.inverseView,
        _WorldSpaceCameraPos: currentCamera.cameraPosition,
        _ProjectionParams: currentCamera.projectionParams
      })) {
        if (layer.names.has(name)) renderer.setUniform(name, value, layer.index);
      }
      state.count++;
    }
  };
  return state;
}
export {
  connectLotteryTrail
};
