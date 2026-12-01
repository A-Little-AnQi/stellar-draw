import { fetchAsset } from "../assets.js";
import { createParticleDrawSource, sourceMeshColorBytes, fillParticleMeshColors } from "./particle-draw.js";
import { decodeBytes } from "./renderer.js";
import { inverse, multiply, trs } from "./camera-animation.js";
import { reconstructTangents } from "./mesh-tangents.js";
import { materializeParticleDraw } from "./particle-assets.js";
import { coversTimelineTime } from "./timeline-clock.js";
async function read(url) {
  const response = await fetchAsset(url);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`C03 原流星输入读取失败 (${response.status})`);
  return new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
}
const xyz = (value) => [value.x, value.y, value.z];
const localMatrix = (value) => trs(xyz(value.m_LocalPosition), [...xyz(value.m_LocalRotation), value.m_LocalRotation.w], xyz(value.m_LocalScale));
async function connectLotteryMeteors(renderer, camera, cutscene, streamPacking = null) {
  const [resources, states, anchors, births, singular] = await Promise.all([
    read("/lottery-meteor-inputs.json.gz"),
    read("/lottery-meteor-states.json.gz"),
    read("/lottery-meteor-anchors.json.gz"),
    read("/lottery-meteor-births.json.gz"),
    read("/singular-matrix-inputs.json.gz")
  ]);
  const state = {
    quality: 3,
    count: 0,
    layers: [],
    unresolved: [],
    selectedFrames: [],
    nativeRendererVerified: false,
    setQuality(quality) {
      this.quality = quality;
    },
    update() {
    }
  };
  if (!resources || !states || !anchors) {
    state.unresolved.push({ reason: "" });
    return state;
  }
  if (!["stellar-draw/lottery-meteor-inputs/1", "stellar-draw/lottery-meteor-inputs/2"].includes(resources.format) || states.format !== "stellar-draw/lottery-meteor-states/1" || anchors.format !== "stellar-draw/lottery-meteor-anchors/1") throw new Error("C03 原流星输入版本不符");
  const objects = cutscene.scenes[resources.scene].objects;
  const transforms = new Map(Object.entries(objects).filter(([, [tag]]) => tag === "Transform").map(([id, [, value]]) => [value.m_GameObject.m_PathID, { id, ...value }]));
  const layers = [];
  const singularExe = Object.entries(singular?.identity.client ?? {}).filter(([path]) => /\.exe$/i.test(path));
  const singularVerified = singular?.format === "stellar-draw/singular-matrix-inputs/1" && singularExe.length === 1 && singularExe[0][1] === cutscene.client.exeSha256 && singular.cases.every((c) => c.hostCpuMatched && c.proof.passesMatched) && singular.inverseFloat32.length === 16 && singular.inverseFloat32.every((v) => v === 0);
  const modelInverse = (model) => {
    try {
      return inverse(model);
    } catch (error) {
      const zeroColumns = [0, 1, 2].filter((axis) => [0, 1, 2, 3].every((row) => model[axis * 4 + row] === 0));
      if (!singularVerified || !zeroColumns.some((axis) => singular.cases.some((c) => c.zeroAxis === axis))) throw error;
      return new Float32Array(singular.inverseFloat32);
    }
  };
  for (const item of [...resources.items, ...resources.additionalItems ?? []]) {
    const recorded = states.items.find((row) => row.source === item.source && row.complete) ?? births?.items.find((row) => row.source === item.source && row.complete);
    const host = item.control.asset.source.sceneBinding;
    const anchor = anchors.items.find((row) => row.host === host);
    if (!recorded || !anchor) {
      state.unresolved.push({ source: item.source, reason: "" });
      continue;
    }
    try {
      const draw = await materializeParticleDraw(item.draw, resources), system = item.sourceFields, mesh = draw.mesh.geometry, fields = draw.system.rendererFields;
      if (fields.m_RenderMode !== 4 || fields.m_RenderAlignment !== 2 || system.moveWithTransform !== 0 || xyz(fields.m_Pivot).some((value) => value !== 0)) throw new Error("C03 原网格空间/pivot尚未接入");
      if (recorded.frames.some((frame) => frame.count !== 1 || frame.pendingDeferredUpdate || !frame.proof.copy?.passesMatched)) {
        throw new Error("C03 原粒子复制状态不完整");
      }
      const hostGo = host.split(":").at(-1);
      let leaf = transforms.get(system.m_GameObject.m_PathID), relative = trs([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
      while (leaf && leaf.m_GameObject.m_PathID !== hostGo) {
        relative = multiply(localMatrix(leaf), relative);
        const parent = objects[leaf.m_Father.m_PathID]?.[1];
        leaf = parent && transforms.get(parent.m_GameObject.m_PathID);
      }
      if (!leaf) throw new Error("C03 原层级未连接至控制宿主");
      const vertexInputs = {}, gaps = [
        "Native renderer mesh/particle space and sorting remain unverified",
        "Timeline seed wrapper and full Animator graph remain unverified"
      ];
      const streamLayer = streamPacking?.forRenderer(draw.system.renderer, draw.mesh.pointer, mesh.vertices, draw) ?? null;
      const packedSemantics = streamLayer ? new Set(streamLayer.semantics.keys()) : new Set();
      if (Object.values(draw.mesh.vertexBindings).includes("TANGENT0") && !mesh.tangents) {
        vertexInputs.TANGENT0 = reconstructTangents(mesh);
        gaps.push("UV-reconstructed tangent frame; native TANGENT stream producer remains unverified");
      }
      for (const semantic of Object.values(draw.mesh.vertexBindings)) {
        const index2 = /^TEXCOORD([1-3])$/.exec(semantic)?.[1];
        if (index2 && !mesh["uv" + index2] && !packedSemantics.has(semantic)) {
          vertexInputs[semantic] = new Float32Array(mesh.vertices * 4);
          gaps.push(`${semantic} absent from original mesh; explicit zero preview model, native vertex producer unverified`);
        }
      }
      const meshColorBytes = sourceMeshColorBytes(mesh);
      const colors = new Float32Array(mesh.vertices * 4);
      const runtimeUniforms = { _HalfResParticleSamplingMipBias: [0] };
      const rootField = draw.requiredRuntimeFields.find((f) => f.name === "_ToonPerspectiveRootPosWSArray");
      if (rootField) {
        if (new Map(draw.material.record.floats).get("_ToonPerspectiveEnable") !== 0) throw new Error("C03 Toon根位置全局尚未接入");
        runtimeUniforms._ToonPerspectiveRootPosWSArray = new Float32Array(rootField.shape[1] * rootField.shape[2] * (rootField.shape[4] || 1));
        gaps.push("Toon root array unused under source enable=0; native global provider remains unverified");
      }
      const packedCache = new WeakMap();
      const values = (particle, pose, frame) => {
        let rotation;
        const angles = xyz(particle.m_Rotation), q = particle.rotationQuaternion;
        if (q?.proof?.passesMatched) rotation = [q.x, q.y, q.z, q.w];
        else {
          if (angles[0] || angles[1] || system.InitialModule.rotation3D) throw new Error("C03 缺少原三维旋转转换");
          rotation = [0, 0, Math.sin(angles[2] / 2), Math.cos(angles[2] / 2)];
        }
        const size = system.InitialModule.size3D ? xyz(particle.current.currentSize3D) : Array(3).fill(particle.current.currentSize);
        if (size.some((value) => !Number.isFinite(value) || value < 0) || size.every((value) => value === 0)) throw new Error("C03 原粒子尺寸无效");
        const model = multiply(multiply(new Float32Array(pose.hostWorldMatrix), relative), trs(xyz(particle.m_Position), rotation, size));
        fillParticleMeshColors(colors, meshColorBytes, particle.current.currentColor);
        const determinant = model[0] * (model[5] * model[10] - model[9] * model[6]) - model[4] * (model[1] * model[10] - model[9] * model[2]) + model[8] * (model[1] * model[6] - model[5] * model[2]);
        let mergedInputs = vertexInputs;
        if (streamLayer && frame) {
          let packed = packedCache.get(particle);
          if (!packed) {
            packed = streamLayer.inputsFor(particle, frame);
            packedCache.set(particle, packed);
            for (const gap of packed.gaps) if (!gaps.includes(gap)) gaps.push(gap);
          }
          if (Object.keys(packed.inputs).length) mergedInputs = { ...vertexInputs, ...packed.inputs };
        }
        return {
          modelMatrix: model,
          inverseModelMatrix: modelInverse(model),
          vertexColors: colors,
          vertexInputs: mergedInputs,
          uniforms: runtimeUniforms,
          worldTransformParams: [0, 0, 0, determinant < 0 ? -1 : 1]
        };
      };
      const initial = values(recorded.frames[0].particles[0], anchor.frames[0], recorded.frames[0]);
      const runtime = {
        ...initial,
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
      const uniforms = new Set(source.groups.flat().filter((entry) => entry.kind === "uniform").flatMap((entry) => Object.keys(entry.fields)));
      const colorSlot = source.vertexBuffers.findIndex((buffer) => buffer.attributes.some((a) => draw.mesh.vertexBindings[a.shaderLocation] === "COLOR0"));
      const inputSlots = new Map(source.vertexBuffers.map((buffer, bufferIndex) => [
        draw.mesh.vertexBindings[buffer.attributes[0].shaderLocation],
        bufferIndex
      ]));
      layers.push({
        quality: item.quality,
        index,
        uniforms,
        values,
        recorded,
        anchor,
        slot: item.control.clip,
        system,
        source: item.source,
        colorSlot,
        inputSlots,
        colors
      });
      state.layers.push({
        quality: item.quality,
        source: item.source,
        window: [item.control.clip.start, item.control.clip.start + item.control.clip.duration],
        particleSamples: recorded.frames.length,
        controlSamples: anchor.frames.length,
        originalMaterial: draw.material.pointer,
        originalMesh: draw.mesh.pointer,
        originalUv1Transported: Boolean(mesh.uv1),
        constantBirth: Boolean(recorded.constantBirth),
        nativeRendererVerified: false,
        gaps
      });
    } catch (error) {
      state.unresolved.push({ source: item.source, reason: error.message });
    }
  }
  const meshLayers = [];
  for (const item of resources.meshRendererItems ?? []) {
    try {
      const draw = await materializeParticleDraw(item.draw, resources);
      const control = item.control, host = control.asset.source.sceneBinding.split(":").at(-1);
      const anchor = anchors.items.find((row) => row.host === control.asset.source.sceneBinding && JSON.stringify(row.control) === JSON.stringify(control));
      if (!anchor || !anchor.frames.length || anchor.frames.some((frame) => !frame.proof?.consumer?.passesMatched || !frame.proof?.matrix?.passesMatched)) {
        throw new Error("受控原网格缺少自身宿主的完整原矩阵");
      }
      const fields = objects[item.source.split(":").at(-1)];
      if (fields?.[0] !== "MeshRenderer" || JSON.stringify(fields[1]) !== JSON.stringify(item.rendererFields)) {
        throw new Error("受控原网格 Renderer 字段与原场景不符");
      }
      let node = transforms.get(item.gameObject), relative = trs([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
      let enabled = item.rendererFields.m_Enabled;
      const qualityObjects = new Set(cutscene.scenes[resources.scene].rarityGroups[`q${item.quality}Objs`]);
      while (node && node.m_GameObject.m_PathID !== host) {
        const go = node.m_GameObject.m_PathID;
        if (!qualityObjects.has(cutscene.scenes[resources.scene].cab + ":" + go)) enabled &&= objects[go][1].m_IsActive;
        relative = multiply(localMatrix(node), relative);
        const parent = objects[node.m_Father.m_PathID]?.[1];
        node = parent && transforms.get(parent.m_GameObject.m_PathID);
      }
      if (!node) throw new Error("受控原网格不属于其原控制宿主");
      const mesh = draw.mesh.geometry, uniforms = { _HalfResParticleSamplingMipBias: [0] };
      const root = draw.requiredRuntimeFields.find((field) => field.name === "_ToonPerspectiveRootPosWSArray");
      if (root) {
        if (new Map(draw.material.record.floats).get("_ToonPerspectiveEnable") !== 0) throw new Error("受控原网格 Toon 全局尚未接通");
        uniforms[root.name] = new Float32Array(root.shape[1] * root.shape[2] * (root.shape[4] || 1));
      }
      const model = multiply(new Float32Array(anchor.frames[0].hostWorldMatrix), relative);
      const source = createParticleDrawSource(draw, {
        modelMatrix: model,
        inverseModelMatrix: modelInverse(model),
        worldTransformParams: [0, 0, 0, Math.sign(model[0] * (model[5] * model[10] - model[9] * model[6]) - model[4] * (model[1] * model[10] - model[9] * model[2]) + model[8] * (model[1] * model[6] - model[5] * model[2])) || 1],
        ...mesh.colors ? { vertexColors: new Float32Array(decodeBytes(mesh.colors).slice().buffer) } : {},
        uniforms,
        cameraMatrix: camera.matrix,
        viewMatrix: camera.view,
        inverseViewMatrix: camera.inverseView,
        cameraPosition: camera.cameraPosition,
        projectionParams: camera.projectionParams,
        zBufferParams: camera.zBufferParams,
        timeVector: camera.timeVector,
        exposureScale: 0,
        finiteTextureInputs: true
      });
      const index = await renderer.addDraw(source);
      renderer.setDrawActive(index, false);
      const names = new Set(source.groups.flat().filter((group) => group.kind === "uniform").flatMap((group) => Object.keys(group.fields)));
      meshLayers.push({ item, index, names, relative, anchor, enabled });
      state.layers.push({
        source: item.source,
        quality: item.quality,
        rendererKind: "MeshRenderer",
        drawIndex: index,
        path: item.path,
        controlSamples: anchor.frames.length,
        originalMesh: draw.mesh.pointer,
        originalMaterial: draw.material.pointer,
        nativeRendererVerified: false,
        scope: ""
      });
    } catch (error) {
      state.unresolved.push({ source: item.source, reason: error.message });
    }
  }
  state.update = (time, currentCamera) => {
    state.count = 0;
    state.selectedFrames = [];
    for (const layer of layers) {
      const active = layer.quality === state.quality && coversTimelineTime(time, layer.slot.start, layer.slot.start + layer.slot.duration);
      if (!active) {
        renderer.setDrawActive(layer.index, false);
        continue;
      }
      try {
        const age = ((time - layer.slot.start) * layer.slot.timeScale + layer.slot.clipIn) * layer.system.simulationSpeed;
        const frame = layer.recorded.constantBirth ? layer.recorded.frames[0] : layer.recorded.frames.findLast((f) => f.time <= age + 1e-9);
        const pose = layer.anchor.frames.findLast((f) => f.time <= time + 1e-9);
        if (!frame || !pose) {
          renderer.setDrawActive(layer.index, false);
          continue;
        }
        const end = layer.recorded.constantBirth ? frame.particles[0].m_StartLifetime : layer.recorded.frames.at(-1).time;
        if (age > end + 1e-9) {
          renderer.setDrawActive(layer.index, false);
          continue;
        }
        const value = layer.values(frame.particles[0], pose, frame);
        for (const [name, data] of Object.entries({
          unity_ObjectToWorld: value.modelMatrix,
          unity_WorldToObject: value.inverseModelMatrix,
          unity_WorldTransformParams: value.worldTransformParams,
          unity_MatrixVP: currentCamera.matrix,
          unity_MatrixV: currentCamera.view,
          unity_MatrixInvV: currentCamera.inverseView,
          _WorldSpaceCameraPos: currentCamera.cameraPosition,
          _ProjectionParams: currentCamera.projectionParams
        })) {
          if (layer.uniforms.has(name)) renderer.setUniform(name, data, layer.index);
        }
        if (layer.colorSlot >= 0) renderer.setVertexData(layer.index, layer.colorSlot, value.vertexColors);
        for (const [semantic, bufferIndex] of layer.inputSlots) {
          if (semantic === "COLOR0") continue;
          const data = value.vertexInputs?.[semantic];
          if (data) renderer.setVertexData(layer.index, bufferIndex, data);
        }
        renderer.setDrawActive(layer.index, true);
        state.count++;
        state.selectedFrames.push({ source: layer.source, particleTime: frame.time, controlTime: pose.time });
      } catch (error) {
        renderer.setDrawActive(layer.index, false);
        if (!state.unresolved.some((g) => g.source === layer.source && g.reason === error.message)) state.unresolved.push({ source: layer.source, reason: error.message });
      }
    }
    for (const layer of meshLayers) {
      const clip = layer.item.control.clip;
      const pose = layer.enabled && layer.item.quality === state.quality && coversTimelineTime(time, clip.start, clip.start + clip.duration) ? layer.anchor.frames.findLast((frame) => frame.time <= time + 1e-9) : null;
      renderer.setDrawActive(layer.index, Boolean(pose));
      if (!pose) continue;
      const model = multiply(new Float32Array(pose.hostWorldMatrix), layer.relative);
      const determinant = model[0] * (model[5] * model[10] - model[9] * model[6]) - model[4] * (model[1] * model[10] - model[9] * model[2]) + model[8] * (model[1] * model[6] - model[5] * model[2]);
      for (const [name, value] of Object.entries({
        unity_ObjectToWorld: model,
        unity_WorldToObject: modelInverse(model),
        unity_WorldTransformParams: [0, 0, 0, determinant < 0 ? -1 : 1],
        unity_MatrixVP: currentCamera.matrix,
        unity_MatrixV: currentCamera.view,
        unity_MatrixInvV: currentCamera.inverseView,
        _WorldSpaceCameraPos: currentCamera.cameraPosition,
        _ProjectionParams: currentCamera.projectionParams,
        _ZBufferParams: currentCamera.zBufferParams
      })) {
        if (layer.names.has(name)) renderer.setUniform(name, value, layer.index);
      }
      state.count++;
      state.selectedFrames.push({ source: layer.item.source, rendererKind: "MeshRenderer", controlTime: pose.time });
    }
  };
  return state;
}
export {
  connectLotteryMeteors
};
