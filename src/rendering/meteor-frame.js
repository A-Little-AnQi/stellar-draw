import { fetchAsset } from "../assets.js";
import { decodeBytes } from "./renderer.js";
import { createParticleSequence, inputGaps } from "./cloud-frame.js";
import { inverse, multiply, trs } from "./camera-animation.js";
import { mergeMeteorResources, bindMeteorDefaultWhite } from "./meteor-resources.js";
import { reconstructTangents } from "./mesh-tangents.js";
async function packet(url, identity = false) {
  const response = await fetchAsset(url);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`流星原始输入读取失败 (${response.status})`);
  if (!identity) return new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
  const bytes = await response.arrayBuffer();
  const decoded = await new Response(new Response(bytes).body.pipeThrough(new DecompressionStream("gzip"))).json();
  const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (n) => n.toString(16).padStart(2, "0")).join("");
  return { packet: decoded, sha256: sha };
}
function vector(value, count, name) {
  const values = Array.isArray(value) || ArrayBuffer.isView(value) ? Array.from(value) : count === 3 && value ? [value.x, value.y, value.z] : null;
  if (!values || values.length !== count || !values.every(Number.isFinite)) throw new Error(`缺少原生流星输入：${name}`);
  return values;
}
function fieldError(name, consumer, producer) {
  const error = new Error(`缺少已证明的流星输入：${name}`);
  error.requiredNativeFields = [{ name, consumer, producer }];
  return error;
}
async function connectMeteorFrames(renderer, cameraState, cutscene, renderInputs, { reconstruction = false } = {}) {
  const [inputRecord, recorded, resources, defaultWhite] = await Promise.all([
    packet("/meteor-render-inputs.json.gz", true),
    packet("/meteor-frames.json.gz"),
    packet("/meteor-resource-inputs.json.gz"),
    packet("/default-texture-inputs.json.gz", true)
  ]);
  const input = inputRecord?.packet;
  let draw = input && { ...input, requiredRuntimeFields: input.requiredRuntimeFields ?? input.unresolvedRuntimeConstants };
  const state = {
    layerCount: 0,
    count: 0,
    sampleCount: recorded?.frames?.length ?? 0,
    visibleWindow: null,
    selectedFrameTime: null,
    closures: [],
    unresolved: [],
    update() {
    }
  };
  if (!draw || !recorded) {
    state.unresolved.push({
      reason: "",
      requiredPackets: [...!draw ? ["meteor-render-inputs.json.gz"] : [], ...!recorded ? ["meteor-frames.json.gz"] : []]
    });
    return state;
  }
  let description = {};
  try {
    let valuesForFrame = function(frame) {
      const particle = frame.particles[0];
      const size = particle.current.currentSize;
      if (size === 0) return null;
      if (!source.anchorProof?.passesMatched || !source.anchorProof?.timelineTimeMappingVerified) {
        throw fieldError(
          "original Timeline bindingTransform world synchronization",
          "host world pose",
          "SyncTransform.LateUpdate and original AnimationTrack time mapping"
        );
      }
      const hostPosition = vector(frame.hostWorldPosition, 3, "frame.hostWorldPosition");
      let modelMatrix;
      if (frame.particleModelMatrix) modelMatrix = new Float32Array(vector(frame.particleModelMatrix, 16, "frame.particleModelMatrix"));
      else {
        const scales = system.InitialModule.size3D ? vector(particle.current.currentSize3D, 3, "particle.current.currentSize3D") : [size, size, size];
        if (scales.some((value) => value < 0)) throw new Error("流星原生尺寸为负，镜像规则尚未证明");
        if (scales.some((value) => value === 0)) return null;
        const rotation = vector(particle.m_Rotation, 3, "particle.m_Rotation");
        if (rotation[0] !== 0 || rotation[1] !== 0 || system.InitialModule.rotation3D) {
          throw fieldError("particle mesh rotation3D basis", "unity_ObjectToWorld", "native particle renderer");
        }
        const position = vector(particle.m_Position, 3, "particle.m_Position");
        if (!reconstruction && [rendererFields.m_Pivot.x, rendererFields.m_Pivot.y, rendererFields.m_Pivot.z].some((value) => value !== 0)) {
          throw fieldError("native particleModelMatrix / pivot application", "unity_ObjectToWorld", "native particle renderer mesh transform");
        }
        const host = new Float32Array(vector(frame.hostWorldMatrix, 16, "frame.hostWorldMatrix"));
        if ([0, 1, 2].some((i) => Math.abs(host[12 + i] - hostPosition[i]) > 1e-5)) throw new Error("流星宿主原生矩阵与原生位置不一致");
        const p = leaf.m_LocalPosition, q = leaf.m_LocalRotation, s = leaf.m_LocalScale;
        const local = trs([p.x, p.y, p.z], [q.x, q.y, q.z, q.w], [s.x, s.y, s.z]);
        const half = rotation[2] / 2;
        const particleMatrix = trs(position, [0, 0, Math.sin(half), Math.cos(half)], scales);
        const pivot = rendererFields.m_Pivot;
        modelMatrix = multiply(multiply(host, local), multiply(
          particleMatrix,
          trs([-pivot.x, -pivot.y, -pivot.z], [0, 0, 0, 1], [1, 1, 1])
        ));
      }
      const rgba = particle.current.currentColor;
      if (!Number.isInteger(rgba) || rgba < 0 || rgba > 4294967295) throw new Error("流星原生 RGBA32 无效");
      const components = [rgba & 255, rgba >>> 8 & 255, rgba >>> 16 & 255, rgba >>> 24];
      for (let i = 0; i < colors.length; i++) colors[i] = (meshColors ? meshColors[i] : 1) * components[i % 4] / 255;
      const determinant = modelMatrix[0] * (modelMatrix[5] * modelMatrix[10] - modelMatrix[9] * modelMatrix[6]) - modelMatrix[4] * (modelMatrix[1] * modelMatrix[10] - modelMatrix[9] * modelMatrix[2]) + modelMatrix[8] * (modelMatrix[1] * modelMatrix[6] - modelMatrix[5] * modelMatrix[2]);
      return {
        modelMatrix,
        inverseModelMatrix: inverse(modelMatrix),
        worldTransformParams: [0, 0, 0, determinant < 0 ? -1 : 1],
        vertexColors: colors,
        ...reconstructedTangents ? { vertexInputs: { TANGENT0: reconstructedTangents } } : {}
      };
    };
    draw = mergeMeteorResources(draw, resources, inputRecord.sha256);
    draw = await bindMeteorDefaultWhite(draw, resources, defaultWhite, cutscene);
    state.resourceEvidence = draw.resourceEvidence;
    if (draw.format !== "stellar-draw/particle-render-inputs/1" || recorded.format !== "particle-frame-inputs/1") {
      throw new Error("流星原始输入版本不符");
    }
    const frames = recorded.frames;
    if (!frames?.length) throw new Error("流星原生时间序列为空");
    const source = frames[0].source;
    const window = vector(source.timelineWindow, 2, "source.timelineWindow");
    if (window[0] >= window[1] || frames.some((frame) => frame.time < window[0] || frame.time > window[1] || JSON.stringify(frame.source.timelineWindow) !== JSON.stringify(source.timelineWindow) || frame.source.cab !== source.cab || frame.source.pathId !== source.pathId)) {
      throw new Error("流星原生序列超出原始 Timeline 时间窗");
    }
    state.visibleWindow = window;
    description = {
      source: source.cab + ":" + source.pathId,
      name: source.name,
      ...inputGaps(draw),
      resourceEvidence: draw.resourceEvidence
    };
    const objects = cutscene.scenes[renderInputs.firstShot.scene].objects;
    const system = objects[source.pathId]?.[1];
    if (!system) throw new Error("流星原生组件未匹配到原始 prefab");
    const leaf = Object.entries(objects).find(([, [kind, value]]) => kind === "Transform" && value.m_GameObject.m_PathID === system.m_GameObject.m_PathID)?.[1][1];
    if (!leaf) throw new Error("流星原始 Transform 缺失");
    const rendererFields = draw.system.rendererFields;
    if (rendererFields.m_RenderMode !== 4 || rendererFields.m_RenderAlignment !== 2 || system.moveWithTransform !== 0 || system.moveWithCustomTransform.m_PathID !== "0") {
      throw new Error("流星粒子空间或渲染模式尚未证明");
    }
    const visibleFrames = frames.filter((frame) => frame.count && frame.particles[0]?.current.currentSize !== 0);
    if (recorded.requiredNativeFields !== void 0 && !Array.isArray(recorded.requiredNativeFields)) {
      throw new Error("流星生产者的未闭合输入声明格式不符");
    }
    const publishedRequirements = recorded.requiredNativeFields ?? [];
    if (publishedRequirements.some((field) => typeof field.name !== "string" || typeof field.producer !== "string")) {
      throw new Error("流星生产者缺少未闭合输入的来源");
    }
    const requiredNativeFields = publishedRequirements.map((field) => ({ ...field }));
    const requireField = (name, missingFrames, consumer, producer) => {
      if (missingFrames.length) requiredNativeFields.push({
        name,
        consumer,
        producer,
        sampleTimes: missingFrames.map((frame) => frame.time)
      });
    };
    requireField(
      "original Timeline bindingTransform world synchronization",
      source.anchorProof?.passesMatched && source.anchorProof?.timelineTimeMappingVerified ? [] : visibleFrames,
      "host world position/rotation before particle placement",
      "original SyncTransform.LateUpdate plus source AnimationTrack timeScale and binding paths"
    );
    requireField(
      "particle.current.currentSize3D",
      system.InitialModule.size3D ? visibleFrames.filter((frame) => !frame.particles[0].current.currentSize3D && !frame.particleModelMatrix) : [],
      "particle mesh xyz scale",
      "original GetCurrentSize3D getter"
    );
    requireField(
      "frame.hostWorldMatrix",
      visibleFrames.filter((frame) => !frame.hostWorldMatrix && !frame.particleModelMatrix),
      "unity_ObjectToWorld host rotation and scale",
      "existing original host world-matrix getter"
    );
    requireField(
      "frame.hostWorldPosition",
      visibleFrames.filter((frame) => !frame.hostWorldPosition),
      "unity_ObjectToWorld translation",
      "existing original host world-matrix getter"
    );
    if ([rendererFields.m_Pivot.x, rendererFields.m_Pivot.y, rendererFields.m_Pivot.z].some((value) => value !== 0)) {
      requireField(
        "native particleModelMatrix / pivot application",
        visibleFrames.filter((frame) => !frame.particleModelMatrix),
        "unity_ObjectToWorld with original renderer pivot",
        "original particle renderer mesh transform"
      );
    }
    description.requiredNativeFields = requiredNativeFields;
    if (publishedRequirements.length && !reconstruction) {
      state.unresolved.push({ ...description, reason: `流星原输入尚未闭合：${publishedRequirements.map((field) => field.name).join("、")}` });
      return state;
    }
    const mesh = draw.mesh.geometry;
    const reconstructedTangents = reconstruction && !mesh.tangents ? reconstructTangents(mesh) : null;
    if (reconstruction) state.reconstruction = {
      sourceFrames: true,
      nativeRendererVerified: false,
      gaps: [...requiredNativeFields, ...reconstructedTangents ? [{ name: "UV-reconstructed mesh tangents; native stream unverified" }] : []]
    };
    const meshColors = mesh.colors ? new Float32Array(decodeBytes(mesh.colors).slice().buffer) : null;
    const colors = new Float32Array(mesh.vertices * 4);
    const layer = await createParticleSequence(renderer, draw, frames, cameraState, { valuesForFrame, visibleWindow: window });
    state.drawIndices = [...layer.drawIndices];
    state.layerCount = 1;
    state.closures.push({
      source: description.source,
      material: description.material,
      shader: description.shader,
      mesh: draw.mesh.pointer,
      sampleCount: frames.length,
      visibleWindow: window,
      position: "recorded original host world position",
      size: "native current size getter",
      sampling: "recorded states held until the next recorded sample; no interpolation",
      seedNote: source.seedNote
    });
    state.update = (time, camera) => {
      try {
        layer.update(time, camera);
        state.count = layer.count;
        state.selectedFrameTime = layer.selectedFrameTime;
      } catch (error) {
        renderer.setDrawActive(layer.drawIndex, false);
        state.count = 0;
        if (!state.unresolved.some((item) => item.reason === error.message)) state.unresolved.push({
          ...description,
          reason: error.message,
          requiredNativeFields: error.requiredNativeFields ?? []
        });
      }
    };
  } catch (error) {
    state.unresolved.push({
      ...description,
      reason: error.message,
      requiredRuntimeNames: error.requiredRuntimeNames ?? [],
      requiredNativeFields: error.requiredNativeFields ?? description.requiredNativeFields ?? []
    });
  }
  return state;
}
export {
  connectMeteorFrames
};
