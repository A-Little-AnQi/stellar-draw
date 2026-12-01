import { fetchAsset } from "../assets.js";
import { createParticleDrawSource } from "./particle-draw.js";
import { materializeParticleDraw } from "./particle-assets.js";
import { hexBytes } from "./inputs.js";
import { coversTimelineTime } from "./timeline-clock.js";
import { loadBillboardPacket } from "./billboards.js";
const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
async function read(url, expected, optional = false) {
  const response = await fetchAsset(url);
  if (optional && response.status === 404) return null;
  if (!response.ok) throw new Error(`原生源粒子输入读取失败：${url}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (expected) {
    const actual = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((v) => v.toString(16).padStart(2, "0")).join("");
    if (actual !== expected) throw new Error("原生源粒子输入 SHA 不符");
  }
  return url.endsWith(".gz") ? new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).json() : JSON.parse(new TextDecoder().decode(bytes));
}
let indexPromise;
async function sourceNativeIndex(client) {
  indexPromise ??= read("/data/source-native-billboards.index.json", null, true);
  const index = await indexPromise;
  if (index && (index.format !== "stellar-draw/source-native-billboards/1" || index.clientSha256 !== client.exeSha256)) throw new Error("原生源粒子索引身份不符");
  return index;
}
async function connectSourceNativeBillboards(renderer, camera, cutscene) {
  const state = { quality: 3, count: 0, layers: [], unresolved: [], setQuality(q) {
    this.quality = q;
  }, update() {
  } };
  const index = await sourceNativeIndex(cutscene.client);
  if (!index) return state;
  if (index.format !== "stellar-draw/source-native-billboards/1" || index.clientSha256 !== cutscene.client.exeSha256) throw new Error("原生源粒子索引身份不符");
  const [resources, retained] = await Promise.all([loadBillboardPacket("particle-billboard-inputs.json.gz"), loadBillboardPacket("particle-billboard-frames.json.gz")]);
  const layers = [];
  for (const entry of index.items) {
    try {
      const packet = await read("/data/" + entry.data, entry.sha256), simulation = packet.sourceEmitter;
      if (packet.format !== "stellar-draw/native-source-scene/1" || !packet.completed || !packet.nativeCheckpointPassesMatched || !packet.ownedWorkerTerminated || packet.clientSha256 !== cutscene.client.exeSha256 || packet.metadataSha256 !== cutscene.metadata["global-metadata.dat"] || packet.startupSha256 !== cutscene.metadata["startup-metadata.dat"] || simulation.archiveSha256 !== cutscene.archiveSha256 || !simulation.nativeGeometry?.perFrame || !simulation.nativeGeometry.sourceHostAnchorSha256) throw new Error("原生源粒子回执或客户端身份不符");
      const [cab, id] = simulation.source.split(":"), scene = Object.values(cutscene.scenes).find((s) => s.cab === cab);
      const source = scene?.objects[id], objects = scene?.objects;
      const rendererSource = simulation.objects.find((v) => v.classId === 199), sourceRenderer = rendererSource && objects[rendererSource.pathId];
      if (source?.[0] !== "ParticleSystem" || sourceRenderer?.[0] !== "ParticleSystemRenderer" || simulation.objects.some((v) => v.bytes !== v.consumedBytes)) throw new Error("原生源粒子对象闭包不符");
      const fields = sourceRenderer[1];
      if (![0, 1, 4].includes(fields.m_RenderMode)) throw new Error("原生源粒子渲染模式未接入");
      const anchor = await read("/" + entry.anchor, simulation.nativeGeometry.sourceHostAnchorSha256);
      const controls = (anchor.items ?? [anchor]).map((v) => v.control ?? v.identity?.control).filter(Boolean);
      const sourceControl = simulation.sourceControl;
      const matches = sourceControl ? controls.filter((c) => c.track === sourceControl.track && c.asset.source.sceneBinding === sourceControl.asset.source.sceneBinding && ["asset", "start", "duration", "clipIn", "timeScale"].every((k) => c.clip[k] === sourceControl.clip[k])) : controls;
      if (matches.length !== 1) throw new Error("原生源粒子没有唯一的同源控制宿主");
      const control = matches[0], clip = control.clip;
      const firstGeometry = simulation.frames.find((f) => f.count)?.nativeGeometry;
      const nativeMesh = fields.m_RenderMode === 4;
      if (!firstGeometry || (nativeMesh ? firstGeometry.mode !== 4 || firstGeometry.meshVertexCount !== firstGeometry.corners || firstGeometry.corners < 3 || firstGeometry.corners > 65535 || !firstGeometry.indicesPerParticle || !simulation.sourceMesh || simulation.sourceMesh.bytes !== simulation.sourceMesh.consumedBytes || !simulation.sourceMesh.assetCacheStoreMatched : ![4, 8].includes(firstGeometry.corners))) throw new Error("原生源粒子没有完整的可见几何帧");
      const cameraHash = entry.sourceCameraFramesSha256 ?? index.sourceCameraFramesSha256;
      if (cameraHash && simulation.frames.some((f) => f.count && (!f.nativeGeometry?.sourceInputReadGuards || f.nativeGeometry.sourceCameraFramesSha256 !== cameraHash))) {
        throw new Error("原生源粒子没有使用索引声明的完整源相机输入");
      }
      const corners = firstGeometry.corners, stride = firstGeometry.stride, definedBytes = firstGeometry.definedBytes;
      const material = fields.m_Materials.find((v) => v.m_PathID !== "0");
      const materialPointer = (material.m_FileID ? scene.externals[material.m_FileID - 1] : cab) + ":" + material.m_PathID;
      const assets = entry.assets ? await read("/data/" + entry.assets, entry.assetSha256) : null;
      const assetLayout = assets?.inputDeclaration?.kind === "custom-streams" ? retained.items.find((v) => v.source.particleSystem === assets.inputDeclaration.layoutSource) : null;
      let exported, pointMappings;
      if (assets) {
        if (assets.format !== "stellar-draw/source-sprite-assets/1" || assets.clientSha256 !== packet.clientSha256 || assets.metadataSha256 !== packet.metadataSha256 || assets.startupSha256 !== packet.startupSha256 || assets.archiveSha256 !== simulation.archiveSha256 || !assets.inputDeclaration?.witnessSources?.length) throw new Error("原生源粒子的新资源身份不符");
        if (fields.m_UseCustomVertexStreams) {
          const contract2 = assetLayout?.finalVertexWindow;
          if (!contract2?.accepted || assets.inputDeclaration.layoutSource !== entry.layoutTemplateSource || JSON.stringify(contract2.layout) !== JSON.stringify(assets.inputDeclaration.layout) || contract2.layout.strideBytes !== definedBytes || JSON.stringify(firstGeometry.streams) !== JSON.stringify(contract2.layout.sourceStreams) || JSON.stringify(fields.m_VertexStreams) !== JSON.stringify(firstGeometry.streams)) {
            throw new Error("原生源粒子的新资源与原自定义流打包不符");
          }
        } else if (assetLayout || definedBytes !== 36 || stride !== 36 || JSON.stringify(firstGeometry.streams) !== JSON.stringify([0, 1, 3, 4])) throw new Error("原生源粒子的新资源与默认流合约不符");
        const matches2 = assets.items.filter((v) => v.source === simulation.source && v.renderer === cab + ":" + rendererSource.pathId);
        if (matches2.length !== 1 || matches2[0].draw.material.pointer !== materialPointer) throw new Error("原生源粒子的新材质来源不唯一");
        if (nativeMesh && matches2[0].draw.mesh.pointer !== simulation.sourceMesh.source) throw new Error("原生源网格与实际 Renderer 缓存不符");
        exported = matches2[0];
      }
      if (entry.pointLayout) {
        if (assets) throw new Error("原生源光核声明来源重复");
        const pointIndex = await read("/data/source-point-billboards.index.json");
        if (pointIndex.format !== "stellar-draw/source-point-billboards/1" || pointIndex.clientSha256 !== packet.clientSha256) throw new Error("原生源光核声明索引身份不符");
        const point = pointIndex.items.find((v) => v.attributes === entry.pointLayout && v.templateSource === entry.templateSource);
        if (!point || point.material !== materialPointer) throw new Error("原生源光核声明没有唯一原材质");
        const [attributes, packing] = await Promise.all([
          read("/data/" + point.attributes, point.attributeSha256),
          read("/data/" + point.packing, point.packingSha256)
        ]);
        if ([attributes, packing].some((v) => !v.completed || !v.nativeCheckpointPassesMatched || !v.ownedWorkerTerminated || v.clientSha256 !== packet.clientSha256 || v.metadataSha256 !== packet.metadataSha256 || v.startupSha256 !== packet.startupSha256 || v.sourceBytes !== v.consumedBytes || v.sourceCab !== cab) || attributes.sourcePathId !== id || packing.sourcePathId !== rendererSource.pathId || JSON.stringify(attributes.sourceAgeProfile.rendererFields) !== JSON.stringify(fields) || packing.sourcePackingBaseBytes !== definedBytes || packing.sourcePackingBaseBytes - packing.sourcePackingUvBytes !== 28 || JSON.stringify(packing.sourcePackingStreams) !== JSON.stringify(firstGeometry.streams) || JSON.stringify(point.layout.map((v) => v.enum)) !== JSON.stringify(firstGeometry.streams.slice(3))) throw new Error("原生源光核声明与同源 PSR 原打包不符");
        const descriptor = hexBytes(packing.sourcePackingDescriptors);
        pointMappings = [["POSITION0", 0, 3, 0], ["NORMAL0", 12, 3, 0], ["COLOR0", 24, 4, 2]].map(([semantic, alignedByteOffset, components, formatCode]) => ({ semantic, alignedByteOffset, components, formatCode, lane: 0 }));
        for (const part of point.layout) for (const segment of part.contiguousFloatSegments) {
          const channel = segment.nativeChannel, coordinate = Number(/^TexCoord(\d+)$/.exec(segment.nativeChannelName)?.[1]);
          if (!Number.isInteger(coordinate) || segment.shaderSemantic !== "TEXCOORD" + coordinate || segment.relativePackedChannel !== coordinate || descriptor[channel * 2] !== 0 || segment.lane + segment.floatCount > descriptor[channel * 2 + 1]) throw new Error("原生源光核的原描述符语义不符");
          pointMappings.push({
            semantic: segment.shaderSemantic,
            components: segment.floatCount,
            formatCode: 0,
            lane: segment.lane,
            alignedByteOffset: 28 + segment.relativePackedChannel * 16 + segment.lane * 4
          });
        }
        for (const alias of point.aliases) {
          if (alias.sourceSemantic !== "TEXCOORD0" || alias.components !== 2 || alias.alignedByteOffset !== 28 || alias.padding?.z !== 0 || alias.padding?.w !== 1) throw new Error("原生源光核默认声明别名不符");
          pointMappings.push({ ...alias, lane: 0 });
        }
        const matches2 = resources.items.filter((v) => v.source === point.templateSource && v.draw.material.pointer === materialPointer);
        if (matches2.length !== 1) throw new Error("原生源光核没有唯一 Shader 资源模板");
        exported = matches2[0];
      }
      const candidates = resources.items.filter((v) => v.draw.material.pointer === materialPointer).flatMap((template2) => {
        const row2 = retained.items.find((v) => v.source.particleSystem === template2.source && v.source.renderer === template2.renderer);
        const layoutRow2 = entry.layoutTemplateSource ? retained.items.find((v) => v.source.particleSystem === entry.layoutTemplateSource) : row2;
        const contract2 = layoutRow2?.finalVertexWindow;
        const declaration2 = fields.m_UseCustomVertexStreams ? null : row2?.finalVertexWindow?.inputDeclaration;
        return contract2?.accepted && contract2.layout.strideBytes === definedBytes && (entry.templateSource ? template2.source === entry.templateSource : row2.control?.track === control.track) && template2.draw.system.rendererFields.m_RenderMode === fields.m_RenderMode && (!firstGeometry.streams || JSON.stringify(firstGeometry.streams) === JSON.stringify(contract2.layout.sourceStreams)) && (declaration2 ? declaration2.allCapsDomainsMatched && declaration2.proof?.passesMatched && declaration2.sourceShader === template2.draw.shader.pointer : fields.m_UseCustomVertexStreams) ? [{ template: template2, row: row2, layoutRow: layoutRow2, contract: contract2, declaration: declaration2 }] : [];
      });
      if (!exported && candidates.length !== 1) throw new Error("原生源粒子没有唯一的同材质/Shader 默认输入声明");
      const { template, row, layoutRow, contract, declaration } = exported ? { template: { draw: exported.draw }, row: null, layoutRow: assetLayout, contract: assetLayout?.finalVertexWindow, declaration: null } : candidates[0];
      if (declaration && JSON.stringify(declaration.sourceProgram) !== JSON.stringify(template.draw.shader.selectedVariant.programs.vertex)) throw new Error("原生源粒子的输入声明与 VS 不符");
      let mappings = (pointMappings ?? assets?.inputDeclaration.mappings ?? declaration?.mappings)?.map((v) => ({
        ...pointMappings ? { inputSlot: 0, shaderComponents: 4 } : {},
        ...v,
        lane: v.lane ?? 0
      }));
      if (!mappings) {
        const steps = new Map(contract.layout.steps.map((v) => [v.name, v]));
        mappings = [["Position", "POSITION0", 3, 0], ["Normal", "NORMAL0", 3, 0], ["Color", "COLOR0", 4, 2]].filter(([name]) => steps.has(name)).map(([name, semantic, components, formatCode]) => ({ semantic, components, formatCode, lane: 0, inputSlot: 0, shaderComponents: 4, alignedByteOffset: steps.get(name).baseBytes }));
        for (const stream of contract.layout.packing) for (const part of stream.contiguousFloatSegments) mappings.push({
          semantic: part.shaderSemantic,
          components: part.floatCount,
          formatCode: 0,
          lane: part.lane,
          inputSlot: 0,
          shaderComponents: 4,
          alignedByteOffset: steps.get("UV").baseBytes + part.relativePackedChannel * 16 + part.lane * 4
        });
      }
      const host = control.asset.source.sceneBinding.split(":").at(-1), ancestors = new Set();
      const transforms = new Map(Object.entries(objects).filter(([, v]) => v[0] === "Transform").map(([key, v]) => [v[1].m_GameObject.m_PathID, { key, ...v[1] }]));
      let node = transforms.get(source[1].m_GameObject.m_PathID);
      while (node) {
        if (ancestors.has(node.m_GameObject.m_PathID)) throw new Error("原生源粒子层级循环");
        ancestors.add(node.m_GameObject.m_PathID);
        node = objects[node.m_Father.m_PathID]?.[1];
      }
      if (!ancestors.has(host)) throw new Error("原生源粒子不属于已识别的移动宿主");
      const qualities = [3, 4, 5].filter((q) => scene.rarityGroups["q" + q + "Objs"].some((v) => ancestors.has(v.split(":").at(-1))));
      if (qualities.length !== 1) throw new Error("原生源粒子品质祖先不唯一");
      const frames = simulation.frames;
      if (frames.length !== simulation.frameCount || frames.at(-1).globalTime < clip.start + clip.duration - 1e-5 || frames.some((f, i) => !Number.isFinite(f.globalTime) || i && f.globalTime < frames[i - 1].globalTime || f.count && (!f.nativeGeometry?.declaredOutputSentinelsMatched || !f.nativeGeometry.outputGuardsPreserved || f.nativeGeometry.stride !== stride || f.nativeGeometry.definedBytes !== definedBytes || f.nativeGeometry.corners !== corners || f.nativeGeometry.count !== f.count || f.nativeGeometry.vertices.length !== f.count * corners * stride * 2))) throw new Error("原生源粒子没有完整时间窗或顶点覆盖");
      const retainedDraw = await materializeParticleDraw(template.draw, assets ?? resources);
      const first = row?.frames?.find((f) => f.count), nativeIndex = firstGeometry.indices;
      const indicesPerParticle = nativeIndex ? nativeIndex.length / 4 / firstGeometry.count : first.finalVertices.shape.indicesPerParticle;
      if (nativeMesh && (indicesPerParticle !== firstGeometry.indicesPerParticle || frames.some((f) => f.count && (f.nativeGeometry.indicesPerParticle !== indicesPerParticle || f.nativeGeometry.indices?.slice(0, indicesPerParticle * 4) !== nativeIndex.slice(0, indicesPerParticle * 4))))) throw new Error("原生源网格拓扑跨帧漂移");
      const indices = hexBytes(nativeIndex ?? first.finalVertices.index.rawBytes).subarray(0, indicesPerParticle * 2);
      const topology = new Uint16Array(indices.slice().buffer);
      if (topology.some((v) => v >= corners)) throw new Error("原生源粒子拓扑越界");
      const indexBytes = new Uint32Array(topology);
      const mesh = { ...retainedDraw.mesh, geometry: {
        ...retainedDraw.mesh.geometry,
        vertices: corners,
        indices: btoa(String.fromCharCode(...new Uint8Array(indexBytes.buffer))),
        submeshes: [{ firstByte: 0, indexCount: topology.length, firstVertex: 0, vertexCount: corners, topology: 0 }]
      } };
      const draw = { ...retainedDraw, mesh, system: { ...retainedDraw.system, particleSystem: simulation.source, renderer: cab + ":" + rendererSource.pathId, rendererFields: fields } };
      const decode = (frame) => {
        if (!frame.count) return [];
        const bytes = hexBytes(frame.nativeGeometry.vertices), values = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return Array.from({ length: frame.count }, (_, particle) => {
          const result = {};
          for (const mapping of mappings) {
            if (mapping.inputSlot !== 0 || ![0, 2].includes(mapping.formatCode) || ![2, 3, 4].includes(mapping.shaderComponents)) throw new Error("原生源粒子的声明格式未接入");
            let output = result[mapping.semantic];
            if (!output) {
              output = result[mapping.semantic] = new Float32Array(corners * 4);
              for (let vertex = 0; vertex < corners; vertex++) output[vertex * 4 + 3] = mapping.padding?.w ?? 1;
            }
            for (let vertex = 0; vertex < corners; vertex++) {
              for (let lane = 0; lane < mapping.components; lane++) {
                const offset = (particle * corners + vertex) * stride + mapping.alignedByteOffset + lane * (mapping.formatCode === 2 ? 1 : 4);
                if (mapping.alignedByteOffset + (lane + 1) * (mapping.formatCode === 2 ? 1 : 4) > definedBytes) throw new Error("原生源粒子的声明读取了填充区");
                output[vertex * 4 + mapping.lane + lane] = mapping.formatCode === 2 ? values.getUint8(offset) / 255 : values.getFloat32(offset, true);
              }
            }
            if (!output.every(Number.isFinite)) throw new Error("原生源粒子顶点含非有限值");
          }
          return result;
        });
      };
      const decoded = new WeakMap(), firstInputs = decode(frames.find((f) => f.count))[0], draws = [];
      const uniforms = { _HalfResParticleSamplingMipBias: [0] }, toon = draw.requiredRuntimeFields.find((v) => v.name === "_ToonPerspectiveRootPosWSArray");
      if (toon) {
        if (new Map(draw.material.record.floats).get("_ToonPerspectiveEnable") !== 0) throw new Error("原生源粒子的 Toon 运行时条件未绑定");
        uniforms[toon.name] = new Float32Array(toon.shape[1] * toon.shape[2] * (toon.shape[4] || 1));
      }
      for (let slot = 0; slot < Math.max(...frames.map((f) => f.count)); slot++) {
        const src = createParticleDrawSource(draw, {
          modelMatrix: identity,
          inverseModelMatrix: identity,
          vertexInputs: firstInputs,
          cameraMatrix: camera.matrix,
          viewMatrix: camera.view,
          inverseViewMatrix: camera.inverseView,
          cameraPosition: camera.cameraPosition,
          projectionParams: camera.projectionParams,
          zBufferParams: camera.zBufferParams,
          timeVector: camera.timeVector,
          worldTransformParams: [0, 0, 0, 1],
          exposureScale: 0,
          uniforms
        });
        const index2 = await renderer.addDraw(src);
        renderer.setDrawActive(index2, false);
        draws.push({
          index: index2,
          names: new Set(src.groups.flat().flatMap((v) => Object.keys(v.fields ?? {}))),
          inputs: src.vertexBuffers.map((b, i) => ({ index: i, semantic: draw.mesh.vertexBindings[b.attributes[0].shaderLocation] }))
        });
      }
      layers.push({ frames, draws, decoded, decode, clip, quality: qualities[0] });
      state.layers.push({
        source: simulation.source,
        renderer: cab + ":" + rendererSource.pathId,
        quality: qualities[0],
        drawIndices: draws.map((v) => v.index),
        frames: frames.length,
        observations: simulation.particleObservations,
        nativeCpuVertices: true,
        nativeRendererVerified: false,
        hostPose: simulation.nativeGeometry.hostPose,
        sourceCameraFramesSha256: firstGeometry.sourceCameraFramesSha256 ?? null,
        inputDeclarationTemplate: declaration ? row.source.particleSystem : null,
        sourcePackingTemplate: layoutRow?.source.particleSystem ?? simulation.source,
        semanticInputWitnesses: assets?.inputDeclaration.witnessSources ?? null
      });
    } catch (error) {
      state.unresolved.push({ source: entry.data, reason: error.message });
    }
  }
  state.update = (time, camera2) => {
    state.count = 0;
    for (const layer of layers) {
      const active = layer.quality === state.quality && coversTimelineTime(time, layer.clip.start, layer.clip.start + layer.clip.duration);
      const frame = active ? layer.frames.findLast((f) => f.globalTime <= time + 1e-5) : null;
      let particles = frame && layer.decoded.get(frame);
      if (frame && !particles) {
        particles = layer.decode(frame);
        layer.decoded.set(frame, particles);
      }
      for (const [slot, draw] of layer.draws.entries()) {
        const inputs = particles?.[slot];
        renderer.setDrawActive(draw.index, Boolean(inputs));
        if (!inputs) continue;
        for (const input of draw.inputs) renderer.setVertexData(draw.index, input.index, inputs[input.semantic]);
        for (const [name, value] of Object.entries({
          unity_MatrixVP: camera2.matrix,
          unity_MatrixV: camera2.view,
          unity_MatrixInvV: camera2.inverseView,
          _WorldSpaceCameraPos: camera2.cameraPosition,
          _ProjectionParams: camera2.projectionParams,
          _ZBufferParams: camera2.zBufferParams
        })) if (draw.names.has(name)) renderer.setUniform(name, value, draw.index);
        state.count++;
      }
    }
  };
  return state;
}
export {
  connectSourceNativeBillboards,
  sourceNativeIndex
};
