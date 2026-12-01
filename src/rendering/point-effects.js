import { fetchAsset } from "../assets.js";
import { createParticleDrawSource, sourceMeshColorBytes, fillParticleMeshColors } from "./particle-draw.js";
import { materializeParticleDraw } from "./particle-assets.js";
import { decodeBytes } from "./renderer.js";
import { inverse, multiply, trs } from "./camera-animation.js";
import { coversTimelineTime } from "./timeline-clock.js";
const xyz = (v) => [v.x, v.y, v.z];
const identity = () => trs([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
const float = (bits) => new Float32Array(new Uint32Array([bits]).buffer)[0];
async function read(url, sha256) {
  const response = await fetchAsset(url);
  if (!response.ok) throw new Error(`源光核输入读取失败：${url}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (sha256) {
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((v) => v.toString(16).padStart(2, "0")).join("");
    if (hash !== sha256) throw new Error("源光核输入 SHA 不符");
  }
  return url.endsWith(".gz") ? new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).json() : JSON.parse(new TextDecoder().decode(bytes));
}
async function connectSourcePointBillboards(renderer, camera, cutscene, nativeLayouts = new Set()) {
  const state = {
    quality: 3,
    layers: [],
    unresolved: [],
    count: 0,
    setQuality(value) {
      this.quality = value;
    },
    update() {
    }
  };
  const [index, resources, trailAnchor, meteorAnchors] = await Promise.all([
    read("/data/source-point-billboards.index.json"),
    read("/particle-billboard-inputs.json.gz"),
    read("/lottery-trail-anchor.json.gz"),
    read("/lottery-meteor-anchors.json.gz")
  ]);
  if (index.format !== "stellar-draw/source-point-billboards/1" || index.clientSha256 !== cutscene.client.exeSha256) throw new Error("源光核索引身份不符");
  const layers = [];
  for (const entry of index.items) {
    if (nativeLayouts.has(entry.attributes)) continue;
    try {
      const [record, packing] = await Promise.all([
        read("/data/" + entry.attributes, entry.attributeSha256),
        read("/data/" + entry.packing, entry.packingSha256)
      ]);
      const profile = record.sourceAgeProfile;
      if ([record, packing].some((v) => !v.completed || !v.nativeCheckpointPassesMatched || !v.ownedWorkerTerminated || v.clientSha256 !== cutscene.client.exeSha256 || v.sourceBytes !== v.consumedBytes) || !profile || profile.renderer !== packing.sourceCab + ":" + packing.sourcePathId || record.sourceCab + ":" + record.sourcePathId !== profile.source) throw new Error("源光核原读取/属性/打包记录不匹配");
      const scene = cutscene.scenes[profile.scene], objects = scene.objects;
      const source = objects[record.sourcePathId]?.[1], fields = profile.rendererFields;
      if (!source || JSON.stringify(objects[packing.sourcePathId]?.[1]) !== JSON.stringify(fields) || fields.m_RenderMode !== 0 || fields.m_RenderAlignment !== 0 || fields.m_UseOctagonShape || fields.m_NormalDirection !== 1 || xyz(fields.m_Pivot).some((v) => v !== 0) || xyz(fields.m_Flip).some((v) => v !== 0) || source.UVModule.enabled || ![0, 1].includes(source.scalingMode) || source.moveWithTransform !== 0 || source.scalingMode === 1 && source.InitialModule.startSpeed.scalar !== 0) throw new Error("源光核超出局部视向四边形条件");
      const controlled = new Set([3, 4, 5].flatMap((q) => scene.rarityGroups["q" + q + "Objs"]));
      const ancestors = new Set(profile.relativeChain.map((t) => scene.cab + ":" + t.m_GameObject.m_PathID));
      const qualities = [3, 4, 5].filter((q) => scene.rarityGroups["q" + q + "Objs"].some((id) => ancestors.has(id)));
      if (qualities.length !== 1) throw new Error("源光核品质祖先不唯一");
      const enabled = fields.m_Enabled && profile.relativeChain.every((t) => controlled.has(scene.cab + ":" + t.m_GameObject.m_PathID) || objects[t.m_GameObject.m_PathID][1].m_IsActive);
      const template = resources.items.find((v) => v.source === entry.templateSource);
      if (!template || template.draw.material.pointer !== entry.material) throw new Error("源光核原材质引用不匹配");
      const materialRef = fields.m_Materials.find((v) => v.m_PathID !== "0");
      if ((materialRef.m_FileID ? scene.externals[materialRef.m_FileID - 1] : scene.cab) + ":" + materialRef.m_PathID !== entry.material) throw new Error("源光核材质槽不同");
      const retained = await materializeParticleDraw(template.draw, resources);
      const draw = { ...retained, system: {
        ...retained.system,
        particleSystem: profile.source,
        renderer: profile.renderer,
        rendererFields: fields,
        gameObject: source.m_GameObject.m_PathID
      } };
      const mesh = draw.mesh.geometry, vertices = mesh.vertices;
      if (vertices !== 4) throw new Error("源光核默认网格不是四角");
      const uv = new Float32Array(decodeBytes(mesh.uv).slice().buffer);
      const positions = new Float32Array(decodeBytes(mesh.positions).slice().buffer);
      const extent = [0, 1].map((axis) => {
        const values = Array.from({ length: vertices }, (_, n) => positions[n * 3 + axis]);
        return Math.max(...values) - Math.min(...values);
      });
      if (extent.some((v) => !Number.isFinite(v) || v <= 0)) throw new Error("源四边形尺寸无效");
      const inputs = {};
      for (const part of entry.layout) for (const segment of part.contiguousFloatSegments) {
        const semantic = segment.shaderSemantic, lane = segment.lane;
        const data = inputs[semantic] ??= new Float32Array(vertices * 4);
        const offset = segment.relativePackedChannel * 4 + lane - part.packedByteOffset / 4;
        let constant;
        if (part.name === "UV") {
          for (let n = 0; n < vertices; n++) for (let c = 0; c < segment.floatCount; c++) data[n * 4 + lane + c] = uv[n * 2 + offset + c];
          continue;
        }
        if (/^Custom[12]XYZW$/.test(part.name)) {
          if (!record.nativeCustomConstantsVerified) throw new Error("源 HDR 自定义常量缺少原 API 对照");
          constant = profile.customDataConstants[Number(part.name[6]) - 1];
        } else constant = entry.uvDefaults.find((v) => v.stream === part.name)?.value;
        if (!constant || constant.length < offset + segment.floatCount) throw new Error("源顶点流缺少常量：" + part.name);
        for (let n = 0; n < vertices; n++) for (let c = 0; c < segment.floatCount; c++) data[n * 4 + lane + c] = constant[offset + c];
      }
      for (const [semantic, data] of Object.entries(inputs)) {
        const width = Math.max(...entry.layout.flatMap((v) => v.contiguousFloatSegments).filter((v) => v.shaderSemantic === semantic).map((v) => v.lane + v.floatCount));
        if (width < 4) for (let n = 0; n < vertices; n++) data[n * 4 + 3] = 1;
      }
      for (const mapping of entry.aliases) {
        if (!inputs[mapping.sourceSemantic] || mapping.components !== 2 || mapping.padding.z !== 0 || mapping.padding.w !== 1) throw new Error("源声明别名不匹配");
        const data = new Float32Array(vertices * 4);
        for (let n = 0; n < vertices; n++) data.set([inputs[mapping.sourceSemantic][n * 4], inputs[mapping.sourceSemantic][n * 4 + 1], 0, 1], n * 4);
        inputs[mapping.semantic] = data;
      }
      for (const semantic of Object.values(draw.mesh.vertexBindings)) if (/^TEXCOORD/.test(semantic) && !inputs[semantic]) throw new Error("源声明没有完整顶点流：" + semantic);
      const ctrl = profile.control, same = (c) => c.track === ctrl.track && JSON.stringify(c.clip) === JSON.stringify(ctrl.clip) && JSON.stringify(c.asset) === JSON.stringify(ctrl.asset);
      const anchors = same(trailAnchor.identity.control) ? trailAnchor : meteorAnchors.items.find((v) => same(v.control));
      if (!anchors?.frames.length) throw new Error("源光核缺少同控制宿主矩阵");
      let relative = identity();
      for (const t of profile.relativeChain) relative = multiply(relative, trs(xyz(t.m_LocalPosition), [...xyz(t.m_LocalRotation), t.m_LocalRotation.w], xyz(t.m_LocalScale)));
      const groups = [];
      for (const sample of record.sourceAgeSamples) {
        const time = float(sample.timeBits);
        let frame = groups.at(-1);
        if (!frame || frame.time !== time) groups.push(frame = { time, samples: [] });
        frame.samples.push(sample);
      }
      const colors = new Float32Array(vertices * 4), meshColors = sourceMeshColorBytes(mesh);
      const uniforms = { _HalfResParticleSamplingMipBias: [0] };
      if (draw.requiredRuntimeFields.some((v) => v.name === "_mhyForwardConfig")) uniforms._mhyForwardConfig = [0, 0, 0, 0];
      const toon = draw.requiredRuntimeFields.find((v) => v.name === "_ToonPerspectiveRootPosWSArray");
      if (toon) {
        if (new Map(draw.material.record.floats).get("_ToonPerspectiveEnable") !== 0) throw new Error("源光核 Toon 条件不符");
        uniforms[toon.name] = new Float32Array(toon.shape[1] * toon.shape[2] * (toon.shape[4] || 1));
      }
      const modelFor = (sample, pose, camera2) => {
        const emitter = multiply(new Float32Array(pose.hostWorldMatrix), relative);
        const size = [float(sample.currentSizeBits), float(sample.currentSizeYBits ?? sample.currentSizeBits)];
        const model = new Float32Array(camera2.world);
        for (let axis = 0; axis < 2; axis++) {
          const sourceScale = source.scalingMode === 0 ? Math.hypot(...emitter.slice(axis * 4, axis * 4 + 3)) : xyz(profile.relativeChain.at(-1).m_LocalScale)[axis];
          const scale = Math.abs(sourceScale) * size[axis] / extent[axis];
          for (let n = 0; n < 3; n++) model[axis * 4 + n] *= scale;
        }
        const localZ = float(sample.localPositionZBits ?? 0);
        for (let n = 0; n < 3; n++) model[12 + n] = emitter[12 + n] + emitter[8 + n] * localZ;
        return model;
      };
      const first = record.sourceAgeSamples.find((v) => float(v.currentSizeBits) > 0), maximum = Math.max(...groups.map((v) => v.samples.length));
      const draws = [];
      for (let slot = 0; slot < maximum; slot++) {
        const model = modelFor(first, anchors.frames[0], camera);
        fillParticleMeshColors(colors, meshColors, first.currentColor32);
        const sourceDraw = createParticleDrawSource(draw, {
          modelMatrix: model,
          inverseModelMatrix: inverse(model),
          worldTransformParams: [0, 0, 0, 1],
          vertexColors: colors,
          vertexInputs: inputs,
          uniforms,
          cameraMatrix: camera.matrix,
          viewMatrix: camera.view,
          inverseViewMatrix: camera.inverseView,
          cameraPosition: camera.cameraPosition,
          projectionParams: camera.projectionParams,
          zBufferParams: camera.zBufferParams,
          timeVector: camera.timeVector,
          exposureScale: 0
        });
        const index2 = await renderer.addDraw(sourceDraw);
        renderer.setDrawActive(index2, false);
        draws.push({
          index: index2,
          names: new Set(sourceDraw.groups.flat().flatMap((v) => Object.keys(v.fields ?? {}))),
          colorSlot: sourceDraw.vertexBuffers.findIndex((b) => b.attributes.some((a) => draw.mesh.vertexBindings[a.shaderLocation] === "COLOR0"))
        });
      }
      layers.push({ profile, quality: qualities[0], enabled, groups, anchors, draws, modelFor, colors, meshColors });
      state.layers.push({
        source: profile.source,
        renderer: profile.renderer,
        quality: qualities[0],
        drawIndices: draws.map((v) => v.index),
        nativeAttributeSamples: record.sourceAgeSampleCount,
        nativePacking: packing.sourcePackingDescriptors,
        populationModel: profile.populationModel,
        nativeRendererVerified: false,
        geometry: ""
      });
    } catch (error) {
      state.unresolved.push({ source: entry.attributes, reason: error.message });
    }
  }
  state.update = (time, camera2) => {
    state.count = 0;
    for (const layer of layers) {
      const clip = layer.profile.control.clip;
      const active = layer.enabled && layer.quality === state.quality && coversTimelineTime(time, clip.start, clip.start + clip.duration);
      const age = ((time - clip.start) * clip.timeScale + clip.clipIn) * layer.profile.simulationSpeed;
      const frame = active ? layer.groups.findLast((v) => v.time <= age + 1e-6) : null;
      const pose = active ? layer.anchors.frames.findLast((v) => v.time <= time + 1e-9) : null;
      for (const [slot, draw] of layer.draws.entries()) {
        const sample = frame?.samples[slot], visible = Boolean(sample && pose && float(sample.currentSizeBits) > 0);
        renderer.setDrawActive(draw.index, visible);
        if (!visible) continue;
        const model = layer.modelFor(sample, pose, camera2);
        for (const [name, value] of Object.entries({
          unity_ObjectToWorld: model,
          unity_WorldToObject: inverse(model),
          unity_MatrixVP: camera2.matrix,
          unity_MatrixV: camera2.view,
          unity_MatrixInvV: camera2.inverseView,
          _WorldSpaceCameraPos: camera2.cameraPosition,
          _ProjectionParams: camera2.projectionParams,
          _ZBufferParams: camera2.zBufferParams
        })) {
          if (draw.names.has(name)) renderer.setUniform(name, value, draw.index);
        }
        fillParticleMeshColors(layer.colors, layer.meshColors, sample.currentColor32);
        renderer.setVertexData(draw.index, draw.colorSlot, layer.colors);
        state.count++;
      }
    }
  };
  return state;
}
export {
  connectSourcePointBillboards
};
