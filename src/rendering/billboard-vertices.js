import { fetchAsset } from "../assets.js";
import { hexBytes } from "./inputs.js";
function receiverWindowVertices(row, item, draw, frames) {
  const contract = row.finalVertexWindow;
  if (!contract) return null;
  const journal = row.ownerJournal?.sha256;
  const owns = (proof) => proof?.passesMatched === true && proof.ownerTrace?.journalSha256 === journal;
  if (contract.format !== "stellar-draw/source-receiver-final-vertex-window/1" || contract.accepted !== true || contract.source !== item.source || contract.renderer !== item.renderer || contract.ownerJournalSha256 !== journal || !owns(contract.sourcePackingProof) || !owns(contract.completeFormatProof) || contract.liveFrames !== frames.filter((frame) => frame.count).length || contract.originalUploadWritesVerified?.everyOriginalWriteAndPublishedByteMatched !== true) {
    throw new Error("原整组最终顶点缺少本源、拥有者或完整窗口证明");
  }
  const steps = new Map(contract.layout.steps.map((step) => [step.name, step]));
  const declaration = contract.inputDeclaration;
  if (declaration && (!owns(declaration.proof) || declaration.sourceShader !== draw.shader.pointer || declaration.allCapsDomainsMatched !== true || Object.entries(declaration.sourceProgram).some(([name, value]) => draw.shader.selectedVariant.programs.vertex[name] !== value))) {
    throw new Error("本源最终顶点的原输入声明与 Shader 不符");
  }
  const segments = [];
  for (const [name, semantic, count, format] of [
    ["Position", "POSITION0", 3, "float32"],
    ["Normal", "NORMAL0", 3, "float32"],
    ["Color", "COLOR0", 4, "unorm8"],
    ["Tangent", "TANGENT0", 4, "float32"]
  ]) {
    if (steps.has(name)) segments.push({ semantic, count, format, lane: 0, offset: steps.get(name).baseBytes });
  }
  const uv = steps.get("UV");
  if (!uv) throw new Error("原最终顶点没有本源 UV 布局");
  for (const entry of contract.layout.packing) for (const part of entry.contiguousFloatSegments) {
    segments.push({
      semantic: part.shaderSemantic,
      lane: part.lane,
      count: part.floatCount,
      offset: uv.baseBytes + part.relativePackedChannel * 16 + part.lane * 4,
      format: "float32"
    });
  }
  const live = frames.filter((frame) => frame.count);
  const first = live[0]?.finalVertices;
  const vertexCount = first?.shape?.verticesPerParticle;
  const indexCount = first?.shape?.indicesPerParticle;
  if (![4, 8].includes(vertexCount) || !Number.isInteger(indexCount) || indexCount < 6) {
    throw new Error("原最终顶点形状或拓扑不完整");
  }
  const firstIndex = hexBytes(first.index.rawBytes);
  const firstView = new DataView(firstIndex.buffer, firstIndex.byteOffset, firstIndex.byteLength);
  const indices = Array.from({ length: indexCount }, (_, index) => firstView.getUint16(index * 2, true));
  if (indices.some((index) => index >= vertexCount)) throw new Error("原最终顶点首粒子索引越界");
  const bytes = new Uint8Array(indexCount * 4);
  const view = new DataView(bytes.buffer);
  indices.forEach((index, slot) => view.setUint32(slot * 4, index, true));
  const geometry = {
    name: "Original receiver final CPU vertices",
    vertices: vertexCount,
    indices: btoa(String.fromCharCode(...bytes)),
    submeshes: [{ firstByte: 0, indexCount, firstVertex: 0, vertexCount, topology: 0 }]
  };
  for (const frame of live) {
    const sample = frame.finalVertices;
    if (sample?.format !== "stellar-draw/source-receiver-final-vertices/1" || sample.source !== item.source || sample.renderer !== item.renderer || sample.time !== frame.time || sample.shape.aliveParticles !== frame.count || sample.shape.verticesPerParticle !== vertexCount || sample.shape.indicesPerParticle !== indexCount || sample.guardSpills.length || sample.vertex.guardWrittenBytes || sample.index.guardWrittenBytes || !Object.values(sample.proofs).every(owns) || sample.index.writtenBytes !== sample.index.capacityBytes) {
      throw new Error("原最终 CPU 顶点帧与本源或逐字节写入证明不符");
    }
  }
  const decoded = new WeakMap();
  return { geometry, inputsFor(frame, slot) {
    if (!Number.isInteger(slot) || slot < 0 || slot >= frame.count) return null;
    let particles = decoded.get(frame);
    if (!particles) {
      const sample = frame.finalVertices;
      const raw = hexBytes(sample.vertex.rawBytes), written = hexBytes(sample.vertex.writtenMask);
      const stride = sample.layout.strideBytes;
      if (raw.length !== written.length || raw.length !== sample.vertex.capacityBytes || stride < contract.layout.strideBytes) throw new Error("原最终顶点缓冲范围不符");
      const input = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      particles = [];
      for (let ordinal = 0; ordinal < frame.count; ordinal++) {
        const values = {};
        for (const segment of segments) {
          if (!Number.isInteger(segment.offset) || segment.offset < 0 || segment.lane < 0 || segment.count < 1 || segment.lane + segment.count > 4) throw new Error("原最终语义段无效");
          const data = values[segment.semantic] ??= new Float32Array(vertexCount * 4);
          if (segment.lane === 0) for (let vertex = 0; vertex < vertexCount; vertex++) data[vertex * 4 + 3] = 1;
          for (let vertex = 0; vertex < vertexCount; vertex++) for (let lane = 0; lane < segment.count; lane++) {
            const width = segment.format === "float32" ? 4 : 1;
            const offset = (ordinal * vertexCount + vertex) * stride + segment.offset + lane * width;
            if (offset + width > raw.length || written.subarray(offset, offset + width).some((value2) => value2 !== 1)) {
              throw new Error("原最终语义读取了未由原程序写入的字节");
            }
            const value = width === 4 ? input.getFloat32(offset, true) : input.getUint8(offset) / 255;
            if (!Number.isFinite(value)) throw new Error("原最终语义含非有限值");
            data[vertex * 4 + segment.lane + lane] = value;
          }
        }
        for (const mapping of declaration?.mappings ?? []) {
          if (!mapping.repeatedSourceChannel || values[mapping.semantic]) continue;
          const source = values[mapping.sourceSemantic];
          if (!source || !/^TEXCOORD[0-3]$/.test(mapping.semantic) || mapping.components !== 2 || mapping.padding?.z !== 0 || mapping.padding?.w !== 1) {
            throw new Error("原最终顶点声明别名超出已证 UV2 分量扩展");
          }
          const expanded = new Float32Array(vertexCount * 4);
          for (let vertex = 0; vertex < vertexCount; vertex++) expanded.set(
            [source[vertex * 4], source[vertex * 4 + 1], 0, 1],
            vertex * 4
          );
          values[mapping.semantic] = expanded;
        }
        if (Object.values(draw.mesh.vertexBindings).some((semantic) => !values[semantic])) {
          throw new Error("本源原最终顶点未覆盖 Shader 全部输入");
        }
        particles.push(values);
      }
      decoded.set(frame, particles);
    }
    return particles[slot];
  } };
}
async function loadNativeBillboardVertices(exeSha256) {
  const response = await fetchAsset("/data/particle-billboard-vertices.index.json");
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("原生粒子顶点索引读取失败");
  const index = await response.json();
  if (index.format !== "stellar-draw/native-billboard-vertices-index/1" || !index.accepted || !Object.entries(index.client ?? {}).some(([path, sha2]) => /\.exe$/i.test(path) && sha2 === exeSha256) || index.path !== "data/particle-billboard-vertices.json") {
    throw new Error("原生粒子顶点索引身份不符");
  }
  const tableResponse = await fetchAsset("/" + index.path);
  if (!tableResponse.ok) throw new Error("原生粒子顶点表读取失败");
  const bytes = new Uint8Array(await tableResponse.arrayBuffer());
  const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((value) => value.toString(16).padStart(2, "0")).join("");
  if (sha !== index.sha256) throw new Error("原生粒子顶点表与发布索引不符");
  const table = JSON.parse(new TextDecoder().decode(bytes));
  if (table.format !== "stellar-draw/native-billboard-vertices/1" || !table.accepted || JSON.stringify(table.source) !== JSON.stringify(index.source) || JSON.stringify(table.client) !== JSON.stringify(index.client) || JSON.stringify(table.sourceProgram) !== JSON.stringify(index.sourceProgram) || JSON.stringify(table.coverage) !== JSON.stringify(index.coverage)) {
    throw new Error("原生粒子顶点表的来源或覆盖范围不符");
  }
  const vertexCount = index.verticesPerParticle;
  if (!Number.isInteger(vertexCount) || vertexCount <= 0 || index.indices.length !== index.indicesPerParticle || index.indices.some((value) => !Number.isInteger(value) || value < 0 || value >= vertexCount)) {
    throw new Error("原生粒子顶点拓扑范围无效");
  }
  const indexBytes = new Uint8Array(index.indices.length * 4);
  const indexView = new DataView(indexBytes.buffer);
  index.indices.forEach((value, slot) => indexView.setUint32(slot * 4, value, true));
  const geometry = {
    name: "Original CPU particle vertices",
    vertices: vertexCount,
    indices: btoa(String.fromCharCode(...indexBytes)),
    submeshes: [{
      firstByte: 0,
      indexCount: index.indices.length,
      firstVertex: 0,
      vertexCount,
      topology: 0
    }]
  };
  return {
    forSource(item, draw, frames) {
      if (item.renderer !== index.source.renderer || item.source !== index.source.particleSystem) return null;
      const original = index.sourceProgram;
      const current = draw.shader;
      const originalVertex = original.selectedVariant?.programs?.vertex;
      const currentVertex = current.selectedVariant?.programs?.vertex;
      if (original.pointer !== current.pointer || original.rawSha256 !== current.rawSha256 || !originalVertex || !currentVertex || ["blobIndex", "codeOffset", "codeSize"].some((key) => originalVertex[key] !== currentVertex[key]) || JSON.stringify(original.selectedVariant.keywords) !== JSON.stringify(current.selectedVariant.keywords) || current.selectedVariant.keywords.includes("INSTANCING_ON")) {
        throw new Error("原生最终顶点与当前非实例化 Shader 程序不符");
      }
      const samples = new Map(table.frames.map((frame) => [frame.time, frame]));
      const window = [item.control.clip.start, item.control.clip.start + item.control.clip.duration];
      if (window.some((value, slot) => value !== index.window[slot]) || index.coverage.completeHalfOpenActiveWindow !== true) {
        throw new Error("原生最终顶点与当前演出片段的有效区间不符");
      }
      const live = frames.filter((frame) => frame.count && frame.globalTime >= window[0] && frame.globalTime < window[1]);
      if (samples.size !== live.length || live.length !== index.coverage.aliveFrames || live.reduce((sum, frame) => sum + frame.count, 0) !== index.coverage.nativeInstances) {
        throw new Error("原生最终顶点未覆盖整段有效粒子");
      }
      const inputs = new Map();
      for (const frame of live) {
        const sample = samples.get(frame.time);
        if (!sample || sample.count !== frame.count || sample.globalTime !== frame.globalTime || sample.layout.strideBytes !== index.strideBytes || sample.nativeShape.verticesPerParticle !== vertexCount || sample.guardSpills.length || Object.values(sample.proof).some((proof) => !proof.passesMatched) || !sample.sourcePackingProof.passesMatched || Object.values(sample.retainedMatricesInverseColorsExactlyEqual).some((value) => value !== true)) {
          throw new Error("原生最终顶点缺少同帧有效输出或回放证明");
        }
        const raw = hexBytes(sample.nativeVertexBuffer.rawBytes);
        const written = hexBytes(sample.nativeVertexBuffer.writtenMask);
        if (raw.length !== written.length) throw new Error("原生最终顶点写入掩码长度不符");
        const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        const particles = [];
        for (let particle = 0; particle < sample.count; particle++) {
          const semantics = {};
          for (const segment of index.segments) {
            if (!Number.isInteger(segment.lane) || !Number.isInteger(segment.count) || segment.lane < 0 || segment.count <= 0 || segment.lane + segment.count > 4 || !["float32", "unorm8"].includes(segment.format)) {
              throw new Error("原生最终顶点语义布局无效");
            }
            if (!semantics[segment.semantic]) {
              semantics[segment.semantic] = new Float32Array(vertexCount * 4);
              for (let vertex = 0; vertex < vertexCount; vertex++) {
                semantics[segment.semantic][vertex * 4 + 3] = 1;
              }
            }
            const values = semantics[segment.semantic];
            for (let vertex = 0; vertex < vertexCount; vertex++) {
              for (let lane = 0; lane < segment.count; lane++) {
                const size = segment.format === "float32" ? 4 : 1;
                const offset = (particle * vertexCount + vertex) * index.strideBytes + segment.offset + lane * size;
                if (offset + size > raw.length || written.subarray(offset, offset + size).some((value2) => value2 !== 1)) {
                  throw new Error("原生最终顶点读取了未写入的语义字节");
                }
                const value = size === 4 ? view.getFloat32(offset, true) : view.getUint8(offset) / 255;
                if (!Number.isFinite(value)) throw new Error("原生最终顶点包含非有限属性");
                values[vertex * 4 + segment.lane + lane] = value;
              }
            }
          }
          if (Object.values(draw.mesh.vertexBindings).some((semantic) => !semantics[semantic])) {
            throw new Error("原生最终顶点没有覆盖 Shader 的所有输入");
          }
          particles.push(semantics);
        }
        inputs.set(frame.time, particles);
      }
      return { geometry, inputsFor: (frame, slot) => inputs.get(frame.time)?.[slot] };
    }
  };
}
export {
  loadNativeBillboardVertices,
  receiverWindowVertices
};
