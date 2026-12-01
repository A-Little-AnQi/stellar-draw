import { fetchAsset } from "../assets.js";
import { decodeBytes } from "./renderer.js";
async function readJson(url) {
  const response = await fetchAsset(url);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`原 PSR 流输入读取失败 (${response.status})`);
  return url.endsWith(".gz") ? new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json() : response.json();
}
function clientExeMatches(client, exeSha256) {
  const entries = Object.entries(client ?? {}).filter(([key]) => /\.exe$/i.test(key));
  if (entries.length) return entries.length === 1 && entries[0][1] === exeSha256;
  return typeof client?.exeSha256 === "string" && client.exeSha256 === exeSha256;
}
const meshChannelNames = new Set(["UV", "UV2", "UV3", "UV4"]);
async function loadParticleStreamPacking(cutscene) {
  const [packing, customEnum, meshChannels, streamValues, defaults, quadStreams, meshUvAliases] = await Promise.all([
    readJson("/data/particle-source-semantic-packing.json"),
    readJson("/data/particle-custom-data-enum.json"),
    readJson("/mesh-channel-inputs.json.gz"),
    readJson("/particle-stream-values.json.gz"),
    readJson("/data/particle-default-semantic-packing.json"),
    readJson("/data/particle-dark-quad-streams.json"),
    readJson("/data/particle-mesh-uv-aliases.json")
  ]);
  if (!packing || !customEnum || !meshChannels) return null;
  const exe = cutscene.client.exeSha256;
  if (packing.format !== "stellar-draw/current-psr-source-semantic-packing/1" || packing.accepted !== true || !clientExeMatches(packing.client, exe)) {
    throw new Error("原 PSR 语义打包报告未接受或客户端不符");
  }
  if (customEnum.format !== "stellar-draw/current-psr-stream-enum/1" || customEnum.enum !== "UnityEngine.ParticleSystemCustomData" || !Object.values(customEnum.values ?? {}).every((value) => Number.isInteger(value) && value >= 0) || !clientExeMatches(customEnum.client, exe)) {
    throw new Error("原 CustomData 枚举证明不符");
  }
  if (meshChannels.format !== "stellar-draw/mesh-channel-inputs/1" || !clientExeMatches(meshChannels.client, exe)) {
    throw new Error("原网格通道补充包客户端不符");
  }
  if (streamValues && (streamValues.format !== "stellar-draw/particle-stream-values/1" || !clientExeMatches(streamValues.client, exe))) {
    throw new Error("原粒子流值包版本或客户端不符");
  }
  if (defaults && (defaults.format !== "default-semantic-packing/1" || defaults.accepted !== true || !clientExeMatches(defaults.client, exe))) {
    throw new Error("原 PSR 自动顶点流报告未接受或客户端不符");
  }
  if (quadStreams && (quadStreams.format !== "stellar-draw/disabled-billboard-quad-streams/1" || quadStreams.accepted !== true || !clientExeMatches(quadStreams.client, exe))) {
    throw new Error("原四角顶点流规则未接受或客户端不符");
  }
  if (meshUvAliases && (meshUvAliases.format !== "stellar-draw/particle-mesh-uv-aliases/1" || meshUvAliases.accepted !== true || !clientExeMatches(meshUvAliases.client, exe))) {
    throw new Error("原粒子网格UV缺省规则未接受或客户端不符");
  }
  const rendererPacking = new Map();
  const customLayouts = [];
  for (const sample of [...packing.samples ?? [], ...defaults?.samples ?? []]) {
    if (sample.proof?.passesMatched !== true) continue;
    const segments = new Map();
    for (const entry of sample.packing ?? []) {
      for (const segment of entry.contiguousFloatSegments ?? []) {
        const sourceOffset = segment.relativePackedChannel * 4 + segment.lane - entry.packedByteOffset / 4;
        if (!Number.isInteger(segment.lane) || segment.lane < 0 || !Number.isInteger(segment.floatCount) || segment.floatCount <= 0 || segment.lane + segment.floatCount > 4 || !Number.isInteger(sourceOffset) || sourceOffset < 0 || sourceOffset + segment.floatCount > entry.floatCount || typeof segment.shaderSemantic !== "string" || typeof entry.name !== "string") {
          throw new Error("原 PSR 打包段参数不完整");
        }
        if (!segments.has(segment.shaderSemantic)) segments.set(segment.shaderSemantic, []);
        segments.get(segment.shaderSemantic).push({
          stream: entry.name,
          lane: segment.lane,
          relativePackedChannel: segment.relativePackedChannel,
          sourceOffset,
          floatCount: segment.floatCount,
          nativeChannelName: segment.nativeChannelName
        });
      }
    }
    for (const order of segments.values()) order.sort((a, b) => a.lane - b.lane);
    if (sample.sourceUseCustomVertexStreams === true) customLayouts.push({ sample, segments });
    for (const source of sample.sources ?? []) {
      if (sample.sourceUseCustomVertexStreams === false) {
        const scene = cutscene.scenes[source.scene];
        const [cab, id] = source.renderer.split(":");
        const record = scene?.objects[id];
        if (scene?.cab !== cab || record?.[0] !== "ParticleSystemRenderer" || record[1].m_UseCustomVertexStreams !== false) {
          throw new Error("原自动顶点流与源 renderer 标志不符");
        }
      }
      const previous = rendererPacking.get(source.renderer);
      if (previous && JSON.stringify(previous.sample.sourceStreams) !== JSON.stringify(sample.sourceStreams)) {
        throw new Error("同一原 renderer 出现两个不同的已证打包布局");
      }
      rendererPacking.set(source.renderer, { sample, segments });
    }
  }
  const meshData = new Map();
  for (const [pointer, record] of Object.entries(meshChannels.meshes ?? {})) {
    if (!Number.isInteger(record.vertices) || record.vertices <= 0 || record.reader?.retainedPositionsAndUV0Matched !== true) {
      throw new Error("原网格通道读取证明不完整");
    }
    const channels = {};
    for (const name of meshChannelNames) {
      const floats = record.floatCounts?.[name];
      if (!Number.isInteger(floats) || floats < 0) throw new Error(`原网格 ${name} 通道 float 数缺失`);
      if (floats === 0) {
        channels[name] = null;
        continue;
      }
      if (typeof record.channels?.[name] !== "string") throw new Error(`原网格 ${name} 通道载荷缺失`);
      const bytes = decodeBytes(record.channels[name]);
      if (bytes.byteLength !== floats * 4) throw new Error(`原网格 ${name} 通道长度不符`);
      channels[name] = new Float32Array(bytes.slice().buffer);
    }
    meshData.set(pointer, { vertices: record.vertices, channels });
  }
  const customValues = { ...customEnum.values };
  const semanticFallbacks = new Map();
  for (const entry of defaults?.semanticFallbacks ?? []) {
    if (!entry.accepted || !entry.proof?.passesMatched || !entry.capsIndependentForUvMappings || !entry.factoryCases?.length || entry.factoryCases.some((row) => !row.proof?.passesMatched)) continue;
    if (semanticFallbacks.has(entry.source.renderer)) throw new Error("同一原 renderer 的顶点别名报告重复");
    semanticFallbacks.set(entry.source.renderer, entry);
  }
  let quadUvIndex = null;
  const quadEntry = defaults?.quadUvVertexInputs;
  if (quadEntry) {
    if (typeof quadEntry.path !== "string" || !quadEntry.path.endsWith("particle-quad-uv-inputs.json") || !/^[a-f0-9]{64}$/.test(quadEntry.sha256 ?? "") || quadEntry.format !== "stellar-draw/native-billboard-quad-uv/1" || quadEntry.coverage?.completeExactTimeAndInstanceCoverage !== true || quadEntry.uvAttributeTransportVerified !== true || typeof quadEntry.source?.renderer !== "string" || typeof quadEntry.source?.particleSystem !== "string") {
      throw new Error("原四角 UV 索引字段不完整");
    }
    quadUvIndex = {
      sha256: quadEntry.sha256,
      format: quadEntry.format,
      source: quadEntry.source,
      coverage: quadEntry.coverage
    };
  }
  const stableRandom = new Map();
  const sourceUvOutputs = new Map();
  for (const output of defaults?.sourceUvOutputs ?? []) {
    if (output.accepted !== true || output.completeFrameWindow !== true) continue;
    if (!output.source?.renderer || sourceUvOutputs.has(output.source.renderer)) {
      throw new Error("原粒子源 UV 输出缺少唯一 renderer 身份");
    }
    sourceUvOutputs.set(output.source.renderer, output);
  }
  const streamDefaults = new Map();
  for (const rule of defaults?.uv2StreamRules ?? []) {
    const constant = Array.isArray(rule.value) && rule.value.every(Number.isFinite);
    const alias = meshChannelNames.has(rule?.sourceChannel) && typeof rule.source?.mesh === "string" && rule.nativeFinalVertexInputsVerified === true;
    if (rule?.accepted !== true || rule.proof?.passesMatched !== true || !constant && !alias || !rule.source?.renderer || !Number.isInteger(rule.nativePacking?.lane) || !Number.isInteger(rule.nativePacking?.floatCount) || rule.nativePacking.lane < 0 || rule.nativePacking.floatCount <= 0 || rule.nativePacking.lane + rule.nativePacking.floatCount > 4 || constant && rule.value.length !== rule.nativePacking.floatCount || typeof rule.nativePacking.shaderSemantic !== "string" || typeof rule.stream !== "string") continue;
    const entries = streamDefaults.get(rule.source.renderer) ?? [];
    entries.push(rule);
    streamDefaults.set(rule.source.renderer, entries);
  }
  for (const [seed, entry] of Object.entries(streamValues?.stableRandom ?? {})) {
    if (entry?.proof?.passesMatched !== true || !Array.isArray(entry.value) || entry.value.length !== 4 || !entry.value.every((value) => Number.isFinite(value))) {
      throw new Error(`原 StableRandom 值 ${seed} 缺少有效回放证明`);
    }
    stableRandom.set(seed, new Float32Array(entry.value));
  }
  return {
    report: {
      scope: "",
      rendererSamples: rendererPacking.size,
      meshes: meshData.size,
      stableRandomValues: stableRandom.size,
      customDataModes: customValues,
      defaultStreamSamples: defaults?.samples?.length ?? 0,
      nativeUvFallbackSources: semanticFallbacks.size,
      provenStreamDefaults: streamDefaults.size
    },
    quadUvIndex,

    forRenderer(rendererPointer, meshPointer, meshVertices, draw = null, item = null) {
      let layout = rendererPacking.get(rendererPointer);
      let quadRuleMatched = false;
      const sourceUv = sourceUvOutputs.get(rendererPointer);
      const sourceQuadRule = sourceUv?.quadRule;
      const quadRule = sourceQuadRule ? {
        ...sourceQuadRule,
        source: sourceUv.source,
        sourceStreams: sourceUv.layoutJoin?.sourceStreams
      } : quadStreams?.source.renderer === rendererPointer ? quadStreams : null;
      if (quadRule && item && draw && (!layout || sourceQuadRule)) {
        const fields = draw.system.rendererFields;
        const rule = quadRule;
        const program = draw.shader;
        const sourceProgram = rule.sourceProgram;
        const geometry = draw.mesh.geometry;
        if (sourceQuadRule && (sourceQuadRule.accepted !== true || sourceQuadRule.nativeWriterVerified !== true || sourceUv.layoutJoin?.allParticleValuesFromThisSource !== true || sourceUv.layoutJoin?.sourceUseCustomVertexStreams !== fields.m_UseCustomVertexStreams || sourceUv.sourceRendererFields?.m_RenderMode !== fields.m_RenderMode || JSON.stringify(sourceUv.sourceRendererFields?.m_VertexStreams) !== JSON.stringify(fields.m_VertexStreams)) || item.source !== rule.source.particleSystem || item.renderer !== rendererPointer || fields.m_UseCustomVertexStreams !== true || fields.m_RenderMode !== rule.conditions.renderMode || item.sourceFields.UVModule.enabled !== rule.conditions.UVModuleEnabled || fields.m_Flip.x !== rule.conditions.flip[0] || fields.m_Flip.y !== rule.conditions.flip[1] || JSON.stringify(fields.m_VertexStreams) !== JSON.stringify(rule.sourceStreams) || program.pointer !== sourceProgram.pointer || program.rawSha256 !== sourceProgram.rawSha256 || JSON.stringify(program.selectedVariant) !== JSON.stringify(sourceProgram.selectedVariant) || draw.mesh.sourceGeometry?.vertexUploadSha256 !== rule.geometry.vertexUploadSha256 || draw.mesh.sourceGeometry?.indexUploadSha256 !== rule.geometry.indexUploadSha256) {
          throw new Error("原四角顶点流规则与当前粒子源不符");
        }
        if (rule.conditions.octagon !== false || rule.conditions.tileCount !== 1 || rule.conditions.uvScale.length !== 3 || rule.conditions.uvScale.some((value) => value !== 1)) {
          throw new Error("原四角顶点流的无图集/无八边形条件不符");
        }
        const position = new Float32Array(decodeBytes(geometry.positions).slice().buffer);
        const uv = new Float32Array(decodeBytes(geometry.uv).slice().buffer);
        if (geometry.vertices !== rule.geometry.vertexCount || rule.geometry.positions.length !== geometry.vertices || rule.geometry.uv.length !== geometry.vertices || rule.geometry.positions.some((corner, index) => corner.some((value, lane) => position[index * 3 + lane] !== value) || rule.geometry.uv[index].some((value, lane) => uv[index * 2 + lane] !== value))) {
          throw new Error("原四角位置/UV与当前源几何不符");
        }
        const candidates = customLayouts.filter((candidate) => JSON.stringify(candidate.sample.sourceStreams) === JSON.stringify(fields.m_VertexStreams) && (!sourceUv || JSON.stringify(candidate.sample.proof) === JSON.stringify(sourceUv.packingEvidence?.proof)));
        if (candidates.length !== 1) throw new Error("原四角顶点流布局不能唯一匹配");
        layout = candidates[0];
        quadRuleMatched = true;
      }
      if (!layout) return null;
      let mesh = meshData.get(meshPointer);
      if (!mesh && draw?.mesh?.sourceGeometry?.vertexUploadSha256) {
        const channels = {};
        for (const [semantic, name] of [["UV", "uv"], ["UV2", "uv1"], ["UV3", "uv2"], ["UV4", "uv3"]]) {
          const value = draw.mesh.geometry[name];
          channels[semantic] = value ? new Float32Array(decodeBytes(value).slice().buffer) : null;
        }
        mesh = { vertices: draw.mesh.geometry.vertices, channels };
      }
      if (!mesh) return null;
      if (mesh.vertices !== meshVertices) {
        throw new Error("原网格通道补充包与绘制网格顶点数不一致");
      }
      const segments = new Map(layout.segments);
      const fallback = semanticFallbacks.get(rendererPointer);
      if (fallback && draw) {
        const program = draw.shader.selectedVariant.programs.vertex;
        if (draw.shader.pointer !== fallback.sourceShader || Object.entries(fallback.sourceProgram).some(([name, value]) => program[name] !== value)) {
          throw new Error("原顶点别名与当前源 Shader 程序不符");
        }
        for (const mapping of fallback.mappings) {
          if (!mapping.repeatedSourceChannel || !/^TEXCOORD[0-3]$/.test(mapping.semantic)) continue;
          const source = segments.get(mapping.sourceSemantic);
          if (!source || source.some((part) => part.lane + part.floatCount > mapping.components)) {
            throw new Error("原 UV 别名引用了尚未接通的源通道");
          }
          if (segments.has(mapping.semantic)) throw new Error("原 UV 别名覆盖已有打包通道");
          segments.set(mapping.semantic, source.map((part) => ({ ...part })));
        }
      }
      const nativeUvAliases = [];
      if (meshUvAliases && draw && layout.sample.sourceUseCustomVertexStreams === false && draw.system.rendererFields.m_RenderMode === meshUvAliases.conditions.renderMode && meshUvAliases.conditions.useCustomVertexStreams === false) {
        for (const mapping of meshUvAliases.mappings) {
          if (segments.has(mapping.semantic) || !Object.values(draw.mesh.vertexBindings).includes(mapping.semantic)) continue;
          const channel = { TEXCOORD1: "UV2", TEXCOORD2: "UV3", TEXCOORD3: "UV4" }[mapping.semantic];
          const source = segments.get(mapping.sourceSemantic);
          if (!channel || mesh.channels[channel] || mapping.components !== 2 || source?.length !== 1 || source[0].stream !== "UV" || source[0].lane !== 0 || source[0].floatCount !== 2 || source[0].sourceOffset !== 0) continue;
          segments.set(mapping.semantic, source.map((part) => ({ ...part })));
          nativeUvAliases.push({ ...mapping, missingComponents: [0, 1] });
        }
      }
      return {
        semantics: segments,
        quadRuleMatched,
        nativeUvAliases,
        validateFrames(row) {
          if (!sourceQuadRule) return;
          if (row.source.particleSystem !== sourceUv.source.particleSystem || row.source.renderer !== rendererPointer || sourceUv.frames.length !== row.frames.length || JSON.stringify(sourceUv.coverage ?? null) !== JSON.stringify(row.coverage ?? null) || sourceQuadRule.liveFrameHeaders?.length !== row.frames.filter((frame) => frame.count).length) {
            throw new Error("原四角流输出与实例源或帧覆盖不符");
          }
          for (const frame of row.frames) {
            const native = sourceUv.frames.find((entry) => entry.time === frame.time);
            const header = sourceQuadRule.liveFrameHeaders.find((entry) => entry.time === frame.time);
            const geometry = frame.proof.geometry?.geometry;
            const execution = geometry?.traceIdentity?.executionSha256;
            const sameExecution = execution ? native?.nativeMatrixColorGeometryExecutionSha256 === execution : sourceUv.provider === "original-source-receiver-window" && row.sourceWindow?.accepted === true && /^[a-f0-9]{64}$/.test(geometry?.traceSha256 ?? "") && sourceUv.ownerJournal?.sha256 === row.ownerJournal?.sha256 && native?.ownerJournalSha256 === row.ownerJournal?.sha256 && native?.nativeMatrixColorGeometryTraceSha256 === geometry.traceSha256;
            if (!native || native.globalTime !== frame.globalTime || native.count !== frame.count || frame.count && (native.proof?.geometry?.passesMatched !== true || !sameExecution || native.descriptorR8B !== 0 || native.originalFalseInitialization?.passesMatched !== true || header?.count !== frame.count || header.rewriteEnabled !== false || JSON.stringify(header.uvScale) !== JSON.stringify(sourceQuadRule.conditions.uvScale) || JSON.stringify(header.parameterFactoryProof) !== JSON.stringify(frame.proof.parameterFactory))) {
              throw new Error("原四角流输出与实例不是同一次真实 geometry 帧");
            }
            for (const channel of native.channels) {
              if (channel.count !== frame.count || channel.strideBytes !== 16 || channel.originalWrittenBytesVerified !== true || channel.float32Values?.length !== frame.count * 4 || !channel.float32Values.every(Number.isFinite) || typeof channel.rawBytes !== "string" || channel.rawBytes.length !== frame.count * 32 || !/^(?:[a-f0-9]{2})*$/.test(channel.rawBytes)) {
                throw new Error("原四角聚合顶点流没有完整原生写入证明");
              }
              const bytes = Uint8Array.from(channel.rawBytes.match(/../g) ?? [], (value) => Number.parseInt(value, 16));
              const values = new Float32Array(bytes.buffer);
              if (values.some((value, index) => !Object.is(value, Math.fround(channel.float32Values[index])))) {
                throw new Error("原四角聚合顶点流浮点值与原字节不一致");
              }
            }
          }
        },



        inputsFor(particle, frame, ordinal) {
          const inputs = {}, gaps = [], notes = [];
          for (const [semantic, parts] of segments) {
            const data = new Float32Array(mesh.vertices * 4);
            const width = Math.max(...parts.map((segment) => segment.lane + segment.floatCount));
            if (width < 4) for (let vertex = 0; vertex < mesh.vertices; vertex++) data[vertex * 4 + 3] = 1;
            for (const segment of parts) {
              const target = (lane, value) => {
                for (let vertex = 0; vertex < mesh.vertices; vertex++) data[vertex * 4 + lane] = value;
              };
              if (meshChannelNames.has(segment.stream)) {
                const channel = mesh.channels[segment.stream];
                if (!channel) {
                  const rule = (streamDefaults.get(rendererPointer) ?? []).find((rule2) => rule2.stream === segment.stream && rule2.nativePacking.shaderSemantic === semantic && rule2.nativePacking.lane === segment.lane && rule2.nativePacking.floatCount === segment.floatCount && (!rule2.source.mesh || rule2.source.mesh === meshPointer) && JSON.stringify(rule2.conditions?.sourceStreams ?? null) === JSON.stringify(layout.sample.sourceStreams));
                  if (rule) {
                    if (rule.sourceChannel) {
                      const source = mesh.channels[rule.sourceChannel], stride2 = source?.length / mesh.vertices;
                      if (!source || !Number.isInteger(stride2) || stride2 < segment.floatCount) {
                        throw new Error("原生 UV 别名的源网格通道不存在或跨度不符");
                      }
                      for (let vertex = 0; vertex < mesh.vertices; vertex++) for (let offset = 0; offset < segment.floatCount; offset++) {
                        data[vertex * 4 + segment.lane + offset] = source[vertex * stride2 + offset];
                      }
                      notes.push(`源网格 ${segment.stream} 通道为空；按该 renderer 原最终顶点证明复用 ${rule.sourceChannel}`);
                      continue;
                    }
                    for (let offset = 0; offset < segment.floatCount; offset++) target(segment.lane + offset, rule.value[offset]);
                    notes.push(`源网格 ${segment.stream} 通道为空；按该 renderer 已证原生默认值 [${rule.value}] 装入（allSourceFramesCpuVerified=${String(rule.allSourceFramesCpuVerified === true)}，仅条件dataflow证明）`);
                    continue;
                  }
                  gaps.push(`源网格 ${segment.stream} 通道为空；空通道的原生默认值未证明，预览保持零值`);
                  continue;
                }
                const stride = channel.length / mesh.vertices;
                if (!Number.isInteger(stride) || stride < segment.sourceOffset + segment.floatCount) {
                  throw new Error(`原网格 ${segment.stream} 通道跨度与打包段不符`);
                }
                for (let vertex = 0; vertex < mesh.vertices; vertex++) {
                  for (let index = 0; index < segment.floatCount; index++) {
                    data[vertex * 4 + segment.lane + index] = channel[vertex * stride + segment.sourceOffset + index];
                  }
                }
              } else if (/^Custom\d/.test(segment.stream)) {
                const mode = Object.keys(customValues).find((name) => segment.stream.startsWith(name));
                const index = mode !== void 0 ? customValues[mode] : void 0;
                const value = index !== void 0 ? particle?.customData?.[index] : void 0;
                if (index === void 0 || !Array.isArray(value) || value.length !== 4 || !value.every((entry) => Number.isFinite(entry)) || frame?.proof?.customData?.[index]?.passesMatched !== true) {
                  gaps.push(`原 ${segment.stream} 粒子数据缺失或回放证明未闭合，预览保持零值`);
                  continue;
                }
                for (let offset = 0; offset < segment.floatCount; offset++) target(segment.lane + offset, value[segment.sourceOffset + offset]);
              } else if (segment.stream === "StableRandomXYZW") {
                const value = stableRandom.get(String(particle?.m_RandomSeed));
                if (!value) {
                  gaps.push(`原 StableRandomXYZW 值包未发布或缺少 seed=${particle?.m_RandomSeed} 的回放值，预览保持零值`);
                  continue;
                }
                for (let offset = 0; offset < segment.floatCount; offset++) target(segment.lane + offset, value[segment.sourceOffset + offset]);
              } else {
                gaps.push(`原流 ${segment.stream} 的原生值 producer 未证明，预览保持零值`);
              }
            }
            if (sourceQuadRule) {
              const native = sourceUv.frames.find((entry) => entry.time === frame?.time);
              if (!native || !Number.isInteger(ordinal) || ordinal < 0 || ordinal >= native.count) {
                throw new Error("原四角顶点流缺少 exact 帧和粒子序号");
              }
              for (const segment of parts) {
                if (segment.stream === "UV") continue;
                const channel = native.channels.find((entry) => entry.relativePackedChannel === segment.relativePackedChannel);
                for (let offset = 0; offset < segment.floatCount; offset++) {
                  if (!channel || !Object.is(
                    data[segment.lane + offset],
                    Math.fround(channel.float32Values[ordinal * 4 + segment.lane + offset])
                  )) {
                    throw new Error(`原 ${segment.stream} 输入与本源同帧 native packed 数据不符`);
                  }
                }
              }
            }
            inputs[semantic] = data;
          }
          return { inputs, gaps, notes };
        }
      };
    }
  };
}
export {
  loadParticleStreamPacking
};
