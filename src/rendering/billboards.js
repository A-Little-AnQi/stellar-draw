import { fetchAsset } from "../assets.js";
import { createParticleDrawSource } from "./particle-draw.js";
import { materializeParticleDraw } from "./particle-assets.js";
import { decodeBytes } from "./renderer.js";
import { hexBytes } from "./inputs.js";
import { loadNativeBillboardVertices, receiverWindowVertices } from "./billboard-vertices.js";
import { coversTimelineTime, timelineTick } from "./timeline-clock.js";
const worldSpaceMatrix = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
async function read(name) {
  const response = await fetchAsset("/" + name);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`原 billboard 输入读取失败 (${response.status})`);
  return name.endsWith(".gz") ? new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json() : response.json();
}
const sharedPackets = new Map();
function loadBillboardPacket(name) {
  if (!["particle-billboard-inputs.json.gz", "particle-billboard-frames.json.gz"].includes(name)) throw new Error("未知的共享 billboard 输入");
  if (!sharedPackets.has(name)) sharedPackets.set(name, read(name).catch((error) => {
    sharedPackets.delete(name);
    throw error;
  }));
  return sharedPackets.get(name);
}
let quadUvPacketPromise = null;
async function loadQuadUvTable(item, draw, mesh, exeSha256, index) {
  if (!index) return null;
  if (!quadUvPacketPromise) {
    quadUvPacketPromise = (async () => {
      const response = await fetchAsset("/data/particle-quad-uv-inputs.json");
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`原四角 UV 权威表读取失败 (${response.status})`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((value) => value.toString(16).padStart(2, "0")).join("");
      if (sha !== index.sha256) throw new Error("原四角 UV 权威表内容与已证索引 SHA 不符");
      return JSON.parse(new TextDecoder().decode(bytes));
    })().catch((error) => {
      quadUvPacketPromise = null;
      throw error;
    });
  }
  const packet = await quadUvPacketPromise;
  if (!packet) return null;
  if (packet.format !== index.format || packet.accepted !== true || packet.coverage?.completeExactTimeAndInstanceCoverage !== true || packet.uvAttributeTransportVerified !== true || JSON.stringify(packet.source) !== JSON.stringify(index.source) || packet.coverage?.sourceFrames !== index.coverage?.sourceFrames || packet.coverage?.nativeInstances !== index.coverage?.nativeInstances || !Object.entries(packet.client ?? {}).some(([name, value]) => /\.exe$/i.test(name) && value === exeSha256)) {
    throw new Error("原四角 UV 权威表本体与已证索引不符");
  }
  if (index.source.renderer !== item.renderer || index.source.particleSystem !== item.source) return null;
  if (packet.currentSourceProgram?.pointer !== draw.shader.pointer || packet.currentSourceProgram?.rawSha256 !== draw.shader.rawSha256) {
    throw new Error("原四角 UV 权威表与该源 Shader 身份不符");
  }
  const recorded = packet.currentSourceProgram?.selectedVariant;
  const current = draw.shader.selectedVariant;
  const vertexFields = (variant) => variant?.programs?.vertex ?? null;
  const sameVertexSlot = vertexFields(recorded) && vertexFields(current) && ["blobIndex", "codeOffset", "codeSize"].every((field) => vertexFields(recorded)[field] === vertexFields(current)[field]);
  const sameKeywords = JSON.stringify(recorded?.keywords ?? null) === JSON.stringify(current?.keywords ?? null);
  if (!sameVertexSlot || !sameKeywords) {
    throw new Error("原四角 UV 权威表与当前 VS blob/偏移/尺寸或 keywords 不符");
  }
  if (packet.sourcePredicate?.value !== false) {
    throw new Error("原四角 UV 表的源谓词不再是已证 false 分支");
  }
  if (mesh.vertices !== packet.quadCornerOrder?.length) throw new Error("原四角 UV 表与默认 quad 顶点数不符");
  const position = mesh.positions && new Float32Array(decodeBytes(mesh.positions).slice().buffer);
  const uv = mesh.uv && new Float32Array(decodeBytes(mesh.uv).slice().buffer);
  for (const [corner, vertex] of packet.quadCornerOrder.entries()) {
    const at = corner * 3, u = corner * 2;
    if (!position || !uv || position[at] !== vertex.position[0] || position[at + 1] !== vertex.position[1] || position[at + 2] !== vertex.position[2] || uv[u] !== vertex.baseUv[0] || uv[u + 1] !== vertex.baseUv[1]) {
      throw new Error("原四角 UV 表与当前默认 quad 位置/UV 顺序不符");
    }
  }
  const samples = new Map();
  for (const sample of packet.samples ?? []) {
    if (sample.accepted !== true || sample.source?.renderer !== item.renderer) {
      throw new Error("原四角 UV 样本未通过接受或 renderer 校验");
    }
    samples.set(`${Math.round(sample.time * 1e6)}:${sample.particleIndex}`, sample);
  }
  return { packet, samples };
}
function quadUvInputs(sample, mesh) {
  const inputs = {};
  for (const semantic of ["TEXCOORD0", "TEXCOORD1"]) {
    const data = new Float32Array(mesh.vertices * 4);
    for (const [corner, vertex] of sample.finalVertexInputs.vertices.entries()) {
      const entry = vertex[semantic];
      if (!entry || entry.float32Values?.length !== 4) throw new Error(`原四角 ${semantic} 顶点数据缺失`);
      data.set(entry.float32Values, corner * 4);
    }
    inputs[semantic] = data;
  }
  return inputs;
}
function quadUvCoversGap(gap) {
  return /^源网格 (UV2?|UV3|UV4) 通道为空/.test(gap);
}
function values(record, count, stride) {
  if (record.count !== count || record.strideBytes !== stride) throw new Error("原实例缓冲区数量或跨度不符");
  if (count === 0 && record.rawBytes === "" && record.float32Values.length === 0) return new Float32Array();
  const bytes = hexBytes(record.rawBytes);
  if (bytes.length !== count * stride) throw new Error("原实例缓冲区长度不符");
  const result = new Float32Array(bytes.slice().buffer);
  if (!result.every(Number.isFinite) || result.length !== record.float32Values.length || result.some((value, index) => !Object.is(value, Math.fround(record.float32Values[index])))) {
    throw new Error("原实例浮点数据与原字节不一致");
  }
  return result;
}
async function connectNativeBillboards(renderer, camera, cutscene, streamPacking) {
  const [resources, recording, particleRecording, trailParticleRecording, endingParticleRecording, finalVertexTable] = await Promise.all([
    loadBillboardPacket("particle-billboard-inputs.json.gz"),
    loadBillboardPacket("particle-billboard-frames.json.gz"),
    read("meteor-effect-evolution.json.gz"),
    read("lottery-trail-effect-evolution.json.gz"),
    read("ending-effect-evolution.json.gz"),
    loadNativeBillboardVertices(cutscene.client.exeSha256)
  ]);
  const state = {
    layers: [],
    unresolved: [],
    count: 0,
    quality: 3,
    update() {
    },
    nativeRendererVerified: false,
    setQuality(quality) {
      if (![3, 4, 5].includes(quality)) throw new Error("祈愿品质无效");
      this.quality = quality;
    }
  };
  if (!resources || !recording) return state;
  if (resources.format !== "stellar-draw/particle-billboard-inputs/1" || recording.format !== "stellar-draw/particle-billboard-frames/1" || resources.client.exeSha256 !== cutscene.client.exeSha256 || !Object.entries(recording.client).some(([name, sha]) => /\.exe$/i.test(name) && sha === cutscene.client.exeSha256)) {
    throw new Error("原 billboard 资源或实例记录客户端不符");
  }
  const layers = [];
  const layerReports = new Map();
  const hostAnchors = new Map();
  for (const row of recording.items.filter((row2) => row2.complete && row2.sourceWindow)) {
    const contract = row.sourceWindow;
    const resource = contract.sourceAnchorResource;
    if (!/^[a-z0-9-]+\.json\.gz$/.test(resource ?? "")) {
      throw new Error("原整组宿主资源引用无效");
    }
    if (!hostAnchors.has(resource)) {
      const response = await fetchAsset("/" + resource);
      if (!response.ok) throw new Error("原整组宿主资源未加载");
      const bytes = new Uint8Array(await response.arrayBuffer());
      const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((value) => value.toString(16).padStart(2, "0")).join("");
      const packet = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).json();
      hostAnchors.set(resource, { sha256, packet });
    }
  }
  for (const item of resources.items) {
    const row = recording.items.find((row2) => row2.complete && row2.source.particleSystem === item.source && row2.source.renderer === item.renderer);
    if (!row) {
      state.unresolved.push({ source: item.source, reason: "" });
      continue;
    }
    const activeDraws = [];
    try {
      let packedFor = function(frame, slot) {
        if (finalVertices) {
          const inputs = finalVertices.inputsFor(frame, slot);
          if (!inputs) throw new Error("原生最终顶点缺少当前有效粒子");
          return { inputs, notes: [] };
        }
        if (!stream) return null;
        let slots = packedCache.get(frame);
        if (!slots) {
          slots = [];
          packedCache.set(frame, slots);
        }
        if (!slots[slot]) {
          const sourceFrame = particleFrames?.get(frame.time);
          const packed = stream.inputsFor(sourceFrame?.particles[slot], sourceFrame, slot);
          const gaps = packed.gaps.filter((gap) => !quadSemantics.size || !quadUvCoversGap(gap));
          if (gaps.length) throw new Error("原 billboard 所需顶点流仍缺原生值：" + gaps.join("；"));
          const inputs = { ...packed.inputs };
          if (quadUv) {
            const sample = quadUv.samples.get(`${Math.round(frame.time * 1e6)}:${slot}`);
            if (!sample) throw new Error(`原四角 UV 表缺少 exact 样本 time=${frame.time} ordinal=${slot}，拒绝插值/借用`);
            Object.assign(inputs, quadUvInputs(sample, mesh));
          }
          slots[slot] = { inputs, notes: packed.notes ?? [] };
        }
        return slots[slot];
      };
      let draw = await materializeParticleDraw(item.draw, resources), mesh = draw.mesh.geometry;
      const clip = item.control.clip, end = clip.start + clip.duration;
      const receiverWindow = row.sourceWindow;
      let originalHost = receiverWindow && hostAnchors.get(receiverWindow.sourceAnchorResource);
      if (originalHost?.packet.format === "stellar-draw/lottery-meteor-anchors/1") {
        const matches = originalHost.packet.items.filter((row2) => row2.host === receiverWindow.sourceHost && row2.control.track === item.control.track && JSON.stringify(row2.control.clip) === JSON.stringify(clip) && JSON.stringify(row2.control.asset) === JSON.stringify(item.control.asset));
        if (matches.length !== 1) throw new Error("原整组宿主表中没有唯一的控制轨道");
        originalHost = { ...originalHost, packet: { ...matches[0], identity: { control: matches[0].control } } };
      }
      if (receiverWindow && (receiverWindow.format !== "stellar-draw/source-receiver-window-contract/1" || receiverWindow.accepted !== true || receiverWindow.source !== item.source || receiverWindow.sourceRenderer !== item.renderer || receiverWindow.controlTrack !== item.control.track || receiverWindow.sourceHost !== item.control.asset.source.sceneBinding || receiverWindow.sampleRate !== cutscene.scenes[item.scene].timeline.frameRate || receiverWindow.sourcePacketSha256 !== resources.identity.sourceScene || !/^[a-f0-9]{64}$/.test(row.ownerJournal?.sha256 ?? "") || !row.finalVertexWindow && (receiverWindow.allocationProof?.passesMatched !== true || receiverWindow.allocationProof.ownerTrace?.journalSha256 !== row.ownerJournal.sha256) || ["publicBytesEqual", "currentValuesEqual", "customDataEqual", "nativeGeometryBytesEqual"].some((name) => receiverWindow.boundary?.[name] !== true) || originalHost?.sha256 !== receiverWindow.sourceAnchorSha256 || originalHost.packet.identity.control.track !== item.control.track || JSON.stringify(originalHost.packet.identity.control.clip) !== JSON.stringify(clip) || JSON.stringify(originalHost.packet.identity.control.asset) !== JSON.stringify(item.control.asset))) {
        throw new Error("原整组演出与实际源、重复边界或宿主身份不符");
      }
      let halfOpenCoverage = false;
      if (row.coverage) {
        const coverage = row.coverage;
        const count = Math.ceil(clip.duration * coverage.sampleRate - (receiverWindow ? 1e-9 : 0));
        if (coverage.format !== "stellar-draw/half-open-control-grid/1" || coverage.allActiveGridSamplesPresent !== true || coverage.sampleRate !== (receiverWindow ? receiverWindow.sampleRate : 30) || coverage.endpointRecorded !== false || coverage.firstLocalTime !== 0 || coverage.sampleCount !== count || row.frames.length !== count || coverage.lastLocalTime !== (count - 1) / coverage.sampleRate || JSON.stringify(coverage.window) !== JSON.stringify([clip.start, end]) || row.frames.some((frame, index) => frame.time !== index / coverage.sampleRate || frame.globalTime >= end || Math.abs(frame.globalTime - clip.start - frame.time) > 1e-9)) {
          throw new Error("原 billboard 半开控制窗没有完整覆盖逐个准确网格样本");
        }
        halfOpenCoverage = true;
      }
      if (row.sourceRenderMode !== draw.system.rendererFields.m_RenderMode || row.sourceRenderAlignment !== draw.system.rendererFields.m_RenderAlignment || row.control.slot.start !== clip.start || row.control.slot.duration !== clip.duration || !halfOpenCoverage && row.frames.at(-1).globalTime < end - 1e-9) {
        throw new Error("原 billboard 记录没有覆盖匹配的控制片段");
      }
      const originalColors = new Float32Array(decodeBytes(mesh.colors).slice().buffer);
      if (originalColors.length !== mesh.vertices * 4 || !originalColors.every((value) => value === 1)) {
        throw new Error("原默认 billboard 颜色不是已证明的全白输入");
      }
      const stream = row.finalVertexWindow ? null : streamPacking?.forRenderer(item.renderer, draw.mesh.pointer, mesh.vertices, draw, item);
      stream?.validateFrames?.(row);
      const needsParticleInputs = [...stream?.semantics.values() ?? []].some((parts) => parts.some((part) => part.stream.startsWith("Custom") || part.stream === "StableRandomXYZW"));
      const evolution = [
        ...particleRecording?.items ?? [],
        ...trailParticleRecording?.items ?? [],
        ...endingParticleRecording?.items ?? []
      ].find((e) => e.complete && e.identity.source === item.source && e.identity.sourceFrameObserver?.implementationSha256 === row.generator.sha256);
      if (halfOpenCoverage && JSON.stringify(evolution?.coverage) !== JSON.stringify(row.coverage)) {
        throw new Error("原 billboard 半开控制窗与本源粒子记录覆盖契约不符");
      }
      const emptyFramePolicy = evolution?.identity.sourceFrameObserver?.provider === "original-static-control-billboard-frames" && evolution.identity.sourceFrameObserver.emptyFramePolicy === "Actual Simulate/getter/host proof with zero output; no unused Camera/view/parameter/geometry calls" || receiverWindow && evolution?.identity.sourceFrameObserver?.provider === "original-source-receiver-window" && evolution.identity.sourceFrameObserver.emptyFramePolicy === "Actual original count and host matrix with zero instances; no unused geometry call.";
      let particleFrames;
      if (needsParticleInputs) {
        if (!evolution) throw new Error("原实例与顶点流粒子记录的同源身份不符");
        particleFrames = new Map();
        for (const frame of row.frames) {
          const particle = evolution.frames.find((p) => p.time === frame.time);
          if (!particle || JSON.stringify(particle.proof) !== JSON.stringify(frame.proof.nativeParticles)) {
            throw new Error("原实例与顶点流粒子记录不是同一次真实帧");
          }
          particleFrames.set(frame.time, particle);
        }
      }
      let allocationVerified = receiverWindow?.allocationProof?.passesMatched === true;
      const frames = row.frames.map((frame, index) => {
        allocationVerified ||= Boolean(frame.proof.geometry?.allocation?.passesMatched);
        let hostVerified;
        if (receiverWindow) {
          const anchor = frame.anchor;
          const original = originalHost.packet.frames.find((entry) => Math.abs(entry.time - frame.globalTime) < 1e-9);
          const raw = typeof anchor.worldMatrixBytes === "string" && /^[a-f0-9]{128}$/.test(anchor.worldMatrixBytes) ? new Float32Array(hexBytes(anchor.worldMatrixBytes).buffer) : null;
          hostVerified = original && raw && anchor.globalTime === frame.globalTime && anchor.sourceHost === receiverWindow.sourceHost && anchor.sourceAnchorSha256 === receiverWindow.sourceAnchorSha256 && anchor.byteEqual === true && anchor.worldMatrixBytes === anchor.expectedMatrixBytes && original.proof.consumer.passesMatched === true && original.proof.matrix.passesMatched === true && raw.every((value, lane) => Object.is(value, Math.fround(original.hostWorldMatrix[lane]))) && ["INTERNAL_set_position", "INTERNAL_set_rotation", "INTERNAL_get_localToWorldMatrix"].every((name) => anchor.proof[name]?.passesMatched === true && anchor.proof[name].ownerTrace?.journalSha256 === row.ownerJournal.sha256);
        } else {
          hostVerified = frame.anchor.proof.consumer.passesMatched && frame.anchor.proof.matrix.passesMatched;
        }
        if (!Number.isInteger(frame.count) || frame.count < 0 || index && frame.globalTime <= row.frames[index - 1].globalTime || Math.abs(frame.globalTime - clip.start - frame.time) > 1e-9 || !frame.proof.nativeParticles.count.passesMatched || !hostVerified || !(emptyFramePolicy && frame.count === 0) && (!frame.proof.viewRecord?.passesMatched || !frame.proof.parameterFactory?.passesMatched) || frame.count && Object.entries(frame.proof.geometry).some(([name, proof]) => !(proof?.passesMatched || name === "allocation" && proof === null && allocationVerified))) {
          throw new Error("原 billboard 实例帧或原回放证明不完整");
        }
        if (row.finalVertexWindow) return { ...frame, matrices: null, inverses: null, colors: null };
        return {
          ...frame,
          matrices: values(frame.values.instanceMatrices, frame.count, 64),
          inverses: values(frame.values.inverseInstanceMatrices, frame.count, 64),
          colors: values(frame.values.colors, frame.count, 16)
        };
      });
      const first = frames.find((frame) => frame.count);
      if (!first) throw new Error("原 billboard 整段没有实际实例");
      const finalVertices = receiverWindowVertices(row, item, draw, frames) ?? finalVertexTable?.forSource(item, draw, frames);
      if (!stream && !finalVertices && draw.system.rendererFields.m_UseCustomVertexStreams === true) {
        throw new Error("原 billboard 自定义顶点流缺少该源的已证打包与四角规则");
      }
      if (finalVertices) {
        draw = { ...draw, mesh: { ...draw.mesh, geometry: finalVertices.geometry } };
        mesh = draw.mesh.geometry;
      }
      const quadUv = finalVertices ? null : await loadQuadUvTable(item, draw, mesh, cutscene.client.exeSha256, streamPacking?.quadUvIndex);
      const quadSemantics = quadUv ? new Set(["TEXCOORD0", "TEXCOORD1"]) : new Set();
      const packedCache = new WeakMap();
      const uniforms = { _HalfResParticleSamplingMipBias: [0] };
      const rootField = draw.requiredRuntimeFields.find((field) => field.name === "_ToonPerspectiveRootPosWSArray");
      if (rootField) {
        if (new Map(draw.material.record.floats).get("_ToonPerspectiveEnable") !== 0) {
          throw new Error("原 billboard Toon 根位置全局尚未接入");
        }
        uniforms._ToonPerspectiveRootPosWSArray = new Float32Array(
          rootField.shape[1] * rootField.shape[2] * (rootField.shape[4] || 1)
        );
      }
      const maximum = Math.max(...frames.map((frame) => frame.count));
      for (const frame of frames) {
        if (finalVertices && frame.globalTime >= end) continue;
        for (let slot = 0; slot < frame.count; slot++) packedFor(frame, slot);
      }
      const colorBuffer = new Float32Array(mesh.vertices * 4);
      const particleIdentityFrames = new Map((evolution?.frames ?? []).map((frame) => [frame.time, frame.particles]));
      const runtimeFor = (frame, slot, time = frame.globalTime, continuous = false) => {
        if (!finalVertices) {
          const color = frame.colors.subarray(slot * 4, slot * 4 + 4);
          for (let vertex = 0; vertex < mesh.vertices; vertex++) colorBuffer.set(color, vertex * 4);
        }
        let modelMatrix = finalVertices ? worldSpaceMatrix : frame.matrices.subarray(slot * 16, slot * 16 + 16);
        let inverseModelMatrix = finalVertices ? worldSpaceMatrix : frame.inverses.subarray(slot * 16, slot * 16 + 16);
        if (continuous && !receiverWindow && !finalVertices && time > frame.globalTime) {
          const next = frames[frames.indexOf(frame) + 1];
          const seed = particleIdentityFrames.get(frame.time)?.[slot]?.m_RandomSeed;
          if (next && next.globalTime < end && next.count > slot && seed !== void 0 && particleIdentityFrames.get(next.time)?.[slot]?.m_RandomSeed === seed) {
            const fraction = Math.min(1, (time - frame.globalTime) / (next.globalTime - frame.globalTime));
            modelMatrix = modelMatrix.slice();
            const delta = [0, 1, 2].map((axis) => (next.matrices[slot * 16 + 12 + axis] - modelMatrix[12 + axis]) * fraction);
            for (let axis = 0; axis < 3; axis++) modelMatrix[12 + axis] += delta[axis];
            inverseModelMatrix = inverseModelMatrix.slice();
            for (let axis = 0; axis < 3; axis++) inverseModelMatrix[12 + axis] -= inverseModelMatrix[axis] * delta[0] + inverseModelMatrix[4 + axis] * delta[1] + inverseModelMatrix[8 + axis] * delta[2];
          }
        }
        const determinant = modelMatrix[0] * (modelMatrix[5] * modelMatrix[10] - modelMatrix[9] * modelMatrix[6]) - modelMatrix[4] * (modelMatrix[1] * modelMatrix[10] - modelMatrix[9] * modelMatrix[2]) + modelMatrix[8] * (modelMatrix[1] * modelMatrix[6] - modelMatrix[5] * modelMatrix[2]);
        const vertexInputs = packedFor(frame, slot)?.inputs;
        return {
          modelMatrix,
          inverseModelMatrix,
          worldTransformParams: [0, 0, 0, determinant < 0 ? -1 : 1],
          vertexColors: finalVertices ? vertexInputs.COLOR0 : colorBuffer,
          vertexInputs,
          uniforms,
          cameraMatrix: camera.matrix,
          viewMatrix: camera.view,
          inverseViewMatrix: camera.inverseView,
          cameraPosition: camera.cameraPosition,
          projectionParams: camera.projectionParams,
          zBufferParams: camera.zBufferParams,
          timeVector: camera.timeVector,
          exposureScale: 0
        };
      };
      let programIdentity = null;
      for (let slot = 0; slot < maximum; slot++) {
        const frame = frames.find((frame2) => frame2.count > slot);
        const source = createParticleDrawSource(draw, runtimeFor(frame, slot));
        if (!programIdentity) {
          const hash = async (code) => [...new Uint8Array(await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(code)
          ))].map((value) => value.toString(16).padStart(2, "0")).join("");
          programIdentity = { vertexSha256: await hash(source.vertex), fragmentSha256: await hash(source.fragment) };
        }
        const index = await renderer.addDraw(source);
        renderer.setDrawActive(index, false);
        activeDraws.push(index);
        const names = new Set(source.groups.flat().filter((group) => group.kind === "uniform").flatMap((group) => Object.keys(group.fields)));
        const colorSlot = source.vertexBuffers.findIndex((buffer) => buffer.attributes.some((attribute) => draw.mesh.vertexBindings[attribute.shaderLocation] === "COLOR0"));
        if (colorSlot < 0) throw new Error("原 billboard Shader COLOR 输入未连接");
        const inputSlots = new Map(source.vertexBuffers.map((buffer, slot2) => [draw.mesh.vertexBindings[buffer.attributes[0].shaderLocation], slot2]));
        layers.push({
          index,
          names,
          colorSlot,
          inputSlots,
          slot,
          frames,
          runtimeFor,
          source: item.source,
          quality: item.quality,
          window: [clip.start, end]
        });
      }
      state.layers.push({
        source: item.source,
        name: row.source.name,
        samples: frames.length,
        maximum,
        drawIndices: [...activeDraws],
        sourceRenderMode: row.sourceRenderMode,
        programIdentity,
        scope: row.scope,
        emitterTransformScope: row.emitterTransformScope,
        viewport: row.viewport,
        nativeRendererVerified: false,
        recordedCoverage: row.coverage ?? null,
        unusedToonRootStorage: Boolean(rootField),
        cpuFinalVertices: Boolean(finalVertices),
        vertexCount: mesh.vertices,
        sourceQuadStreams: stream?.quadRuleMatched === true,
        geometrySelectionScope: finalVertices ? "Original non-instanced CPU vertices, native topology and padded-lane exclusion" : "Original proved default quad; original quad/octagon batch selection remains separate"
      });
      layerReports.set(item.source, state.layers.at(-1));
    } catch (error) {
      for (const index of activeDraws) renderer.setDrawActive(index, false);
      for (let index = layers.length - 1; index >= 0; index--) {
        if (activeDraws.includes(layers[index].index)) layers.splice(index, 1);
      }
      state.unresolved.push({ source: item.source, reason: error.message });
    }
  }
  state.update = (time, currentCamera) => {
    state.count = 0;
    for (const report of layerReports.values()) {
      report.activeCount = 0;
      report.activeDrawIndices = [];
      report.selectedFrameTime = null;
    }
    for (const layer of layers) {
      const frame = (layer.quality == null || layer.quality === state.quality) && coversTimelineTime(time, ...layer.window) ? (


        layer.frames.findLast((frame2) => timelineTick(frame2.globalTime) < timelineTick(layer.window[1]) && frame2.globalTime <= time + 1e-9)
      ) : null;
      const active = frame && frame.count > layer.slot;
      renderer.setDrawActive(layer.index, Boolean(active));
      if (!active) continue;
      const runtime = layer.runtimeFor(frame, layer.slot, time, currentCamera.shotStart > 0);
      const fields = {
        unity_ObjectToWorld: runtime.modelMatrix,
        unity_WorldToObject: runtime.inverseModelMatrix,
        unity_WorldTransformParams: runtime.worldTransformParams,
        unity_MatrixVP: currentCamera.matrix,
        unity_MatrixV: currentCamera.view,
        unity_MatrixInvV: currentCamera.inverseView,
        _WorldSpaceCameraPos: currentCamera.cameraPosition,
        _ProjectionParams: currentCamera.projectionParams,
        _ZBufferParams: currentCamera.zBufferParams
      };
      for (const [name, value] of Object.entries(fields)) if (layer.names.has(name)) renderer.setUniform(name, value, layer.index);
      renderer.setVertexData(layer.index, layer.colorSlot, runtime.vertexColors);
      for (const [semantic, slot] of layer.inputSlots) {
        if (semantic !== "COLOR0" && runtime.vertexInputs?.[semantic]) renderer.setVertexData(layer.index, slot, runtime.vertexInputs[semantic]);
      }
      const report = layerReports.get(layer.source);
      report.activeCount++;
      report.activeDrawIndices.push(layer.index);
      report.selectedFrameTime = frame.time;
      state.count++;
    }
  };
  return state;
}
export {
  connectNativeBillboards,
  loadBillboardPacket
};
