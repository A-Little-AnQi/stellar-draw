import { fetchAsset } from "../assets.js";
import { decodeBytes } from "./renderer.js";
import { createParticleDrawSource } from "./particle-draw.js";
import { materializeParticleDraw } from "./particle-assets.js";
import { inverse, multiply, trs } from "./camera-animation.js";
import { connectBackgroundParticles } from "./background-particles.js";
import { coversTimelineTime } from "./timeline-clock.js";
const xyz = (value) => [value.x, value.y, value.z];
async function connectSceneBackgrounds(renderer, cutscene, renderInputs, camera) {
  const response = await fetchAsset("/scene-background-inputs.json.gz");
  const state = { layers: [], unresolved: [], count: 0, update() {
  } };
  if (response.status === 404) {
    state.unresolved.push({ reason: "" });
    return state;
  }
  if (!response.ok) throw new Error(`原背景输入读取失败 (${response.status})`);
  const packet = await new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
  if (packet.format !== "stellar-draw/scene-background-inputs/1" || packet.client.exeSha256 !== cutscene.client.exeSha256 || packet.scene !== renderInputs.firstShot.scene) {
    throw new Error("原背景输入与当前客户端/演出不符");
  }
  const scene = cutscene.scenes[packet.scene], objects = scene.objects;
  const tracks = scene.timeline.tracksById;
  const muted = (track) => track.muted || track.parent && tracks[track.parent] && muted(tracks[track.parent]);
  const transforms = new Map(Object.entries(objects).filter(([, [kind]]) => kind === "Transform").map(([id, [, value]]) => [value.m_GameObject.m_PathID, id]));
  const activations = new Map();
  for (const track of Object.values(tracks)) {
    if (track.class !== "ActivationTrack" || muted(track) || !track.sceneBinding) continue;
    const go = track.sceneBinding.split(":").at(-1);
    if (activations.has(go)) throw new Error("原背景对象存在多个未合成的激活轨道");
    if (track.clips.some((clip) => !(clip.duration > 0) || scene.timeline.assetsById[clip.asset]?.class !== "ActivationPlayableAsset")) {
      throw new Error("原背景激活轨道片段不完整");
    }
    activations.set(go, track.clips.map((clip) => [clip.start, clip.start + clip.duration]));
  }
  const layers = [];
  state.unresolved.push(...packet.unresolved);
  for (const item of packet.items) {
    try {
      if (item.scene !== packet.scene || item.transform !== scene.cab + ":" + transforms.get(item.gameObject)) {
        throw new Error("原背景 Transform 绑定不符");
      }
      const chain = [];
      for (let id = transforms.get(item.gameObject); id && id !== "0"; id = objects[id][1].m_Father.m_PathID) {
        const node = objects[id][1], go = node.m_GameObject.m_PathID;
        chain.unshift({ id, node, go, active: objects[go][1].m_IsActive });
      }
      const root = item.root.split(":").at(-1);
      if (!chain.some((node) => node.go === root) || !activations.has(root)) {
        throw new Error("原背景未连接到其激活轨道");
      }
      if (Object.values(tracks).some((track) => !muted(track) && track.class === "AnimationTrack" && chain.some((node) => track.sceneBinding === scene.cab + ":" + node.go))) {
        throw new Error("原背景存在尚未接入的 Transform 动画");
      }
      let model = trs([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
      for (const { node } of chain) {
        const q = node.m_LocalRotation;
        model = multiply(model, trs(xyz(node.m_LocalPosition), [q.x, q.y, q.z, q.w], xyz(node.m_LocalScale)));
      }
      const draw = await materializeParticleDraw(item.draw, packet), mesh = draw.mesh.geometry;
      const colors = mesh.colors ? new Float32Array(decodeBytes(mesh.colors).slice().buffer) : void 0;
      const determinant = model[0] * (model[5] * model[10] - model[9] * model[6]) - model[4] * (model[1] * model[10] - model[9] * model[2]) + model[8] * (model[1] * model[6] - model[5] * model[2]);
      const source = createParticleDrawSource(draw, {
        modelMatrix: model,
        inverseModelMatrix: inverse(model),
        ...colors ? { vertexColors: colors } : {},
        worldTransformParams: [0, 0, 0, determinant < 0 ? -1 : 1],
        cameraMatrix: camera.matrix,
        viewMatrix: camera.view,
        inverseViewMatrix: camera.inverseView,
        cameraPosition: camera.cameraPosition,
        projectionParams: camera.projectionParams,
        zBufferParams: camera.zBufferParams,
        timeVector: camera.timeVector,
        exposureScale: 0,
        finiteTextureInputs: true,
        uniforms: { _HalfResParticleSamplingMipBias: [0] }
      });
      source.background = item.previewCompositionRole === "sky";
      const index = await renderer.addDraw(source);
      renderer.setDrawActive(index, false);
      const names = new Set(source.groups.flat().filter((group) => group.kind === "uniform").flatMap((group) => Object.keys(group.fields)));
      layers.push({ index, names, chain, windows: activations.get(root), enabled: item.rendererFields.m_Enabled });
      state.layers.push({
        source: item.source,
        path: item.path,
        drawIndex: index,
        windows: activations.get(root),
        material: draw.material.record.name,
        composition: source.background ? "preview sky-first pass; native render buckets unverified" : "source renderer order and material queue",
        numericDomain: source.numericDomain ?? "original program",
        scope: ""
      });
    } catch (error) {
      state.unresolved.push({ source: item.source, path: item.path, reason: error.message });
    }
  }
  const firstRenderer = objects[renderInputs.firstShot.skybox.renderer.split(":").at(-1)]?.[1];
  const firstChain = new Set();
  for (let id = transforms.get(firstRenderer?.m_GameObject.m_PathID); id && id !== "0"; id = objects[id][1].m_Father.m_PathID) {
    firstChain.add(objects[id][1].m_GameObject.m_PathID);
  }
  const firstWindows = Object.values(tracks).filter((track) => track.class === "ControlTrack" && !muted(track)).flatMap((track) => track.clips.filter((clip) => {
    const asset = scene.timeline.assetsById[clip.asset];
    return asset.active && firstChain.has(asset.source?.sceneBinding?.split(":").at(-1));
  }).map((clip) => [clip.start, clip.start + clip.duration]));
  if (firstWindows.length !== 1) throw new Error("首镜头原天空的控制时间窗不能唯一匹配");
  const particles = await connectBackgroundParticles(renderer, cutscene, camera, (item, time) => item.transformChain.every((node) => {
    const object = objects[node.gameObject];
    if (object?.[0] !== "GameObject") return false;
    return activations.has(node.gameObject) ? activations.get(node.gameObject).some(([start, end]) => coversTimelineTime(time, start, end)) : object[1].m_IsActive;
  }));
  state.layers.push(...particles.layers);
  state.unresolved.push(...particles.unresolved);
  state.update = (time, currentCamera) => {
    renderer.setDrawActive(0, firstWindows.some(([start, end]) => coversTimelineTime(time, start, end)));
    state.count = 0;
    for (const layer of layers) {
      const active = layer.enabled && layer.windows.some(([start, end]) => coversTimelineTime(currentCamera.shotStart, start, end)) && layer.chain.every((node) => activations.has(node.go) ? activations.get(node.go).some(([start, end]) => coversTimelineTime(time, start, end)) : node.active);
      renderer.setDrawActive(layer.index, active);
      if (!active) continue;
      for (const [name, value] of Object.entries({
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
    }
    particles.update(time, currentCamera);
    state.count += particles.count;
    state.particleCount = particles.particleCount;
  };
  return state;
}
export {
  connectSceneBackgrounds
};
