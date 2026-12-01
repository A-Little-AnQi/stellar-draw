import { fetchAsset } from "../assets.js";
import { writeParticleUniform } from "./particle-uniforms.js";
const f32 = Math.fround;
const unit = [1, 1, 0, 0];
const BLOOM = "miHoYoShaders.bloom";
const GAUSS = "miHoYoShaders.gaussFilters";
const UBER = "shaders.uber#FINALPASS";
function roundEven(value) {
  const floor = Math.floor(value), fraction = value - floor;
  return fraction < 0.5 ? floor : fraction > 0.5 ? floor + 1 : floor % 2 ? floor + 1 : floor;
}
function declarations(code) {
  const entries = [...code.matchAll(/@group\((\d+)\)\s*@binding\((\d+)\)\s*var(?:<\s*(uniform)\s*>)?\s+(\w+)\s*:\s*([^;]+);/g)];
  if (entries.length !== (code.match(/@binding\s*\(/g) ?? []).length) throw new Error("后处理 WGSL 资源声明未完整识别");
  return entries.map(([, group, binding, uniform, name, type]) => {
    const slot = (uniform ? /^cb(\d+)_\d+_$/ : /^[st](\d+)_$/).exec(name);
    const kind = uniform ? "uniform" : type.trim() === "sampler" ? "sampler" : /^texture_2d<f32>$/.test(type.trim()) ? "texture" : null;
    if (!slot || !kind) throw new Error(`后处理 WGSL 资源类型未支持：${name}`);
    return { group: Number(group), binding: Number(binding), kind, slot: slot[1], name };
  });
}
function sourceVertex(code) {
  const flip = /\s*let (_e\d+) = o0_\.y;\s*o0_\.y = -\(\1\);/g;
  const found = [...code.matchAll(flip)];
  if (found.length !== 1) throw new Error("原后处理 VS 的平台 Y 适配边界不唯一");
  return code.replace(flip, "");
}
function project(packet) {
  if (packet.format !== "stellar-draw/postprocess-binding/1") throw new Error("原后处理输入格式不符");
  if (packet.bloomSourceGraph.sourceBloomSha256 !== packet.sourceBloom.sourceSha256) throw new Error("原 Bloom 输入身份不符");
  if (!packet.bloomSourceGraph.bloomTargetFormatNames?.includes("RGB111110Float")) throw new Error("原 Bloom 目标格式尚无对应 GPU transport");
  if (packet.sourceBooleanDefaults?.enableSpriteFlare?.value !== false) throw new Error("原 Bloom 无 flare 默认分支缺少证明");
  const shaders = {};
  const final = packet.hostSdrUberFinal;
  const programs = [[BLOOM, packet.bloomWgsl], [GAUSS, packet.gaussWgsl]];
  if (final) programs.push([UBER, packet.normalUberFinalWgsl]);
  for (const [label, code] of programs) {
    const reflection = packet.postprocessProgramBindings.shaders[label];
    if (reflection.sourceSha256 !== code.sourceShaderSha256) throw new Error("原后处理程序与反射身份不符");
    shaders[label] = { passes: code.passes, programs: Object.fromEntries(Object.entries(code.programs).map(([id, program]) => [id, {
      wgsl: program.wgsl,
      stage: program.stage,
      dxbcSha256: program.dxbcSha256,
      constants: reflection.programs[id].constantLayouts,
      textures: Object.fromEntries(Object.entries(reflection.programs[id].sourceTextureResources).map(([name, value]) => [name, { textureIndex: value.textureIndex }]))
    }])) };
  }
  const zero = packet.hostZeroExposurePrefilter;
  if (zero?.hostAutoExposureScale !== 0 || !zero.hostCaseExplicit || !zero.programs["4"]?.materialIdTextureEliminated || zero.programs["4"].automaticExposureStillRequired) throw new Error("缺少明确 Host scale=0 的原 prefilter 特化");
  shaders[BLOOM].programs["4"] = { ...shaders[BLOOM].programs["4"], wgsl: zero.programs["4"].wgsl };
  if (final) {
    if (!final.finalOutput || final.platformHDR !== false || final.hostAutoExposureScale !== 0 || !final.defaultBindings || final.defaultBindings.actualGameGlobalOverridesProven !== false || final.optimizedResources.some((name) => !["s0", "s1", "t0", "t1"].includes(name)) || final.wgsl.includes("var<uniform>") || final.sourceShaderSha256 !== packet.normalUberFinalWgsl.sourceShaderSha256) {
      throw new Error("原最终 Uber 的明确 Host/default 条件输入不完整");
    }
    const id = String(final.sourceFragmentBlob);
    if (!shaders[UBER].programs[id] || shaders[UBER].programs[id].stage !== "fragment") throw new Error("原最终 Uber fragment 不匹配");
    shaders[UBER].programs[id] = { ...shaders[UBER].programs[id], wgsl: final.wgsl };
  }
  const parameters = packet.sourceBloom.parameters;
  const uniforms = Object.fromEntries(Object.entries(packet.sourcePrefilterPayloadReplay.uniforms).map(([name, value]) => [name, value.value]));
  const indices = packet.fullscreenQuadIndices?.indices?.values;
  const quad = packet.sourceFullscreenQuad?.positions;
  if (!quad || !indices || indices.some((index) => !Number.isInteger(index) || index < 0 || index >= quad.length)) {
    throw new Error("原 fullscreenRect 顶点或索引输入未闭合");
  }
  return {
    graph: {
      dimensions: packet.bloomSourceGraph.symbolicDimensions,
      cases: packet.bloomPyramid.cases.map(({ hostWidth, hostHeight, levels }) => ({ hostWidth, hostHeight, levels }))
    },
    shaders,
    uniforms,
    weights: parameters.blurLevelWeights.value,
    heights: packet.bloomHeightDefault.values,
    triangle: packet.sourceFullscreenTriangle.positions,
    triangleUvs: packet.sourceFullscreenTriangle.uvs,
    quad,
    indices,
    final: final ? {
      formats: final.hostOutputFormats,
      keywords: packet.normalUberFinalKeywordCase.sourceCaseKeywords,
      matrixCondition: final.defaultBindings.matrixCondition,
      vectorCondition: final.defaultBindings.vectorCondition,
      sourceMaskCondition: final.defaultBindings.sourceMaskCondition,
      shaderSha256: final.sourceShaderSha256,
      fragmentBlob: final.sourceFragmentBlob,
      wgslSha256: final.wgslSha256
    } : null,
    sourceBloomSha256: packet.sourceBloom.sourceSha256,
    sourceBloomFormatEnum: packet.bloomSourceGraph.bloomTargetFormat,
    sourceShaderSha256: { bloom: packet.bloomWgsl.sourceShaderSha256, gauss: packet.gaussWgsl.sourceShaderSha256 }
  };
}
function dimensions(source, width, height) {
  const d = source.graph.dimensions;
  const ratio = f32(Math.min(f32(d.qualityScale * width), d.maxBloomWidth) / width);
  const bloomWidth = Math.ceil(f32(width * ratio)), bloomHeight = Math.ceil(f32(height * ratio));
  const initialRadius = roundEven(f32(d.radiusScale[0] * bloomHeight));
  if (ratio !== 0.25 || initialRadius >= 21) throw new Error("此尺寸需要原 fractional downsample 或 large-radius 分支，当前仅执行已闭合分支");
  const aspect = f32(bloomWidth / bloomHeight);
  const levels = [];
  for (let index = 0; index < source.heights.length; index++) {
    const h = index === 0 ? bloomHeight : Math.min(Math.ceil(source.heights[index]), levels[index - 1].height);
    const w = Math.ceil(f32(h * aspect));
    const radiusScale = index === 0 ? d.radiusScale[0] : f32(Math.sqrt(Math.max(
      0,
      f32(f32(d.radiusScale[index] * d.radiusScale[index]) - f32(d.radiusScale[0] * d.radiusScale[0]))
    )));
    const radius = roundEven(f32(radiusScale * h));
    if (radius < 2 || radius > 20) throw new Error("此尺寸需要尚未运输的原低半径 copy 分支");
    levels.push({ width: w, height: h, radius });
  }
  const packedWidth = levels[1].width, packedHeight = levels.slice(1).reduce((sum, level) => sum + level.height + 1, 0);
  let y = 0;
  for (const level of levels.slice(1)) {
    level.uv = [f32(level.width / packedWidth), f32(level.height / packedHeight), 0, f32(y / packedHeight)];
    y += level.height + 1;
  }
  const sample = source.graph.cases.find((row) => row.hostWidth === width && row.hostHeight === height);
  if (sample && levels.some((level, index) => level.width !== sample.levels[index].width[0] || level.height !== sample.levels[index].height[0] || level.radius !== sample.levels[index].blurTexelRadius[0])) {
    throw new Error("后处理尺寸表达式与原 CPU 标量证据不一致");
  }
  return { width, height, bloomWidth, bloomHeight, packedWidth, packedHeight, levels };
}
async function createGachaPostprocess(device, { outputFormat, onError = () => {
} } = {}) {
  const report = {
    format: "stellar-draw/gacha-postprocess-runtime/1",
    ready: false,
    bloomExecuted: false,
    originalUberExecuted: false,
    finalSource: "host-scene-identity",
    encodedFrames: 0,
    bloomPassesEncoded: 0,
    sceneFormat: void 0,
    bloomFormat: "rg11b10ufloat",
    sourceBloomFormatEnum: void 0,
    hostCase: { autoExposureScale: 0, nativeExposureProven: false, sceneStorage: "explicit-host-rgba16float" },
    gaps: ["原 normal Uber keyword/pass/色彩处理尚未闭合", "原 RT 具体 sampler 状态与 native 分配未执行；Host 使用 linear/clamp"]
  };
  const supported = device.features.has("rg11b10ufloat-renderable");
  let closed = false, width = 0, height = 0, target = null, source = null, commands = [], bloomTarget = null;
  let finalReady = false;
  const finalFormat = outputFormat?.replace(/-srgb$/, "");
  const frameResources = [], persistent = [], pipelines = new Map();
  const keep = (resource) => {
    persistent.push(resource);
    return resource;
  };
  const releaseFrame = () => {
    for (const resource of frameResources.splice(0)) resource.destroy();
    commands = [];
    bloomTarget = null;
  };
  const fail = (error) => {
    report.bloomError = String(error?.message ?? error);
    report.ready = false;
    onError(error);
  };
  if (!supported) {
    report.gaps.push("设备未启用 rg11b10ufloat-renderable；保持原 canvas 路径");
    return {
      resize() {
      },
      encode() {
      },
      get sceneTexture() {
        return null;
      },
      get renderTarget() {
        return null;
      },
      sceneFormat: void 0,
      outputFormat,
      report,
      destroy() {
        closed = true;
      }
    };
  }
  report.sceneFormat = "rgba16float";
  const identity = device.createShaderModule({ label: "Host scene identity presentation, not original tone mapping", code: `
    @group(0) @binding(0) var scene: texture_2d<f32>;
    @vertex fn vertex(@builtin(vertex_index) id: u32) -> @builtin(position) vec4<f32> {
      let x = f32((id << 1u) & 2u); let y = f32(id & 2u);
      return vec4<f32>(x * 2.0 - 1.0, y * 2.0 - 1.0, 0.0, 1.0);
    }
    @fragment fn fragment(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
      return textureLoad(scene, vec2<i32>(p.xy), 0);
    }` });
  const identityPipeline = await device.createRenderPipelineAsync({
    label: "Host identity final; original Uber unclosed",
    layout: "auto",
    vertex: { module: identity, entryPoint: "vertex" },
    fragment: { module: identity, entryPoint: "fragment", targets: [{ format: outputFormat }] },
    primitive: { topology: "triangle-list", cullMode: "none" }
  });
  let identityGroup, triangle, triangleWithUvs, quad, quadIndices;
  const linearClamp = device.createSampler({
    label: "Explicit host RT sampler; native descriptor unclosed",
    minFilter: "linear",
    magFilter: "linear",
    mipmapFilter: "nearest",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge"
  });
  const upload = (data, usage, label) => {
    const buffer = keep(device.createBuffer({ label, size: Math.max(4, data.byteLength), usage: usage | GPUBufferUsage.COPY_DST }));
    device.queue.writeBuffer(buffer, 0, data);
    return buffer;
  };
  async function pipeline(label, pass) {
    const key = `${label}/${pass}`;
    if (pipelines.has(key)) return pipelines.get(key);
    const shader = source.shaders[label], selection = shader.passes.find((row) => row.subshader === 0 && row.pass === pass);
    if (!selection || selection.programs.some((row) => JSON.stringify([...row.keywords].sort()) !== JSON.stringify(label === UBER ? [...source.final.keywords].sort() : []))) throw new Error(`原后处理 pass/variant 未证明：${key}`);
    const stages = {};
    for (const stage of ["vertex", "fragment"]) {
      const choices = selection.programs.filter((row) => row.stage === stage);
      if (choices.length !== 1) throw new Error(`原后处理程序不唯一：${key}/${stage}`);
      const program = shader.programs[String(choices[0].sourceBlob)];
      const group = stage === "vertex" ? 0 : 1;
      const code = stage === "vertex" ? sourceVertex(program.wgsl) : program.wgsl.replaceAll("@group(0)", "@group(1)");
      const entries = declarations(code);
      if (entries.some((entry) => entry.group !== group)) throw new Error("原后处理资源绑定平台适配冲突");
      const module = device.createShaderModule({ label: `Original ${key} ${stage}`, code });
      const compilation = await module.getCompilationInfo();
      const errors = compilation.messages.filter((message) => message.type === "error");
      if (errors.length) throw new Error(errors.map((message) => message.message).join("\n"));
      stages[stage] = { module, program, entries, group };
    }
    const result = { stages, gpu: await device.createRenderPipelineAsync({
      label: `Original ${key}`,
      layout: "auto",
      vertex: { module: stages.vertex.module, entryPoint: "main", buffers: [{
        arrayStride: label === UBER ? 20 : 12,
        attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x3" },
          ...label === UBER ? [{ shaderLocation: 1, offset: 12, format: "float32x2" }] : []
        ]
      }] },
      fragment: { module: stages.fragment.module, entryPoint: "main", targets: [{ format: label === UBER ? finalFormat : "rg11b10ufloat" }] },
      primitive: { topology: "triangle-list", cullMode: "none" }
    }) };
    pipelines.set(key, result);
    return result;
  }
  try {
    const response = await fetchAsset("/data/postprocess-binding.json");
    if (!response.ok) throw new Error(`原后处理输入读取失败 (${response.status})`);
    source = project(await response.json());
    triangle = upload(new Float32Array(source.triangle.flat()), GPUBufferUsage.VERTEX, "Original fullscreen triangle positions");
    quad = upload(new Float32Array(source.quad.flat()), GPUBufferUsage.VERTEX, "Original fullscreenRect positions");
    quadIndices = upload(new Uint32Array(source.indices), GPUBufferUsage.INDEX, "Original fullscreenRect indices");
    await Promise.all([
      pipeline(BLOOM, 1),
      pipeline(BLOOM, 4),
      pipeline(BLOOM, 6),
      ...Array.from({ length: 19 }, (_, index) => pipeline(GAUSS, index))
    ]);
    report.ready = true;
    report.sourceBloomSha256 = source.sourceBloomSha256;
    report.sourceBloomFormatEnum = source.sourceBloomFormatEnum;
    report.sourceShaderSha256 = source.sourceShaderSha256;
    report.pipelineCount = pipelines.size;
    report.platformAdaptation = "fragment descriptor group 1; removed only Naga-added Vulkan position-Y inversion; source VS arithmetic retained";
    if (source.final && source.final.formats.includes(outputFormat)) {
      try {
        if (!source.triangleUvs || source.triangleUvs.length !== source.triangle.length || source.triangleUvs.some((uv) => uv.length !== 2 || !uv.every(Number.isFinite))) throw new Error("原 fullscreen triangle UV 数据缺失");
        triangleWithUvs = upload(
          new Float32Array(source.triangle.flatMap((position, index) => [...position, ...source.triangleUvs[index]])),
          GPUBufferUsage.VERTEX,
          "Original fullscreen triangle position and UV channel"
        );
        await pipeline(UBER, 0);
        finalReady = true;
        report.normalUberReady = true;
        report.normalUberCase = {
          keywords: source.final.keywords,
          fragmentBlob: source.final.fragmentBlob,
          shaderSha256: source.final.shaderSha256,
          specializedWgslSha256: source.final.wgslSha256,
          matrixCondition: source.final.matrixCondition,
          vectorCondition: source.final.vectorCondition,
          sourceMaskCondition: source.final.sourceMaskCondition,
          actualGameGlobalOverridesProven: false,
          nativeGpuUploadExecuted: false,
          fullMaterialSubmissionExecuted: false
        };
        report.hostCase.platformHDR = false;
        report.hostCase.inputOutputFormat = outputFormat;
        report.hostCase.displayBinding = "caller standard sRGB SDR canvas; final original FS performs display encoding and writes base UNORM view";
        report.gaps = [
          "实际 game HDR、Gamma/WB/mask runtime overrides 与完整 Volume/Material 生命周期未验证",
          "原 RT 具体 sampler 与 native 分配未执行；Host 使用 linear/clamp"
        ];
      } catch (error) {
        report.normalUberGap = String(error.message);
        onError(error);
      }
    }
    report.pipelineCount = pipelines.size;
  } catch (error) {
    fail(error);
  }
  function resize(nextWidth, nextHeight) {
    if (closed || nextWidth === width && nextHeight === height) return;
    if (![nextWidth, nextHeight].every((value) => Number.isInteger(value) && value > 0 && value <= device.limits.maxTextureDimension2D)) {
      throw new Error("后处理画布尺寸无效");
    }
    width = nextWidth;
    height = nextHeight;
    releaseFrame();
    const texture = device.createTexture({
      label: "Explicit host scene HDR, not proven native DefaultHDR physical allocation",
      size: [width, height],
      format: "rgba16float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    frameResources.push(texture);
    target = { texture, view: texture.createView(), format: "rgba16float", width, height };
    identityGroup = device.createBindGroup({ layout: identityPipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: target.view }] });
    report.dimensions = { width, height };
    report.bloomEligible = false;
    report.windowState = width === 1 && height === 1 ? "inactive-window-size" : "active";
    if (report.windowState === "inactive-window-size") {
      delete report.dimensionGap;
      return;
    }
    if (!report.ready) return;
    try {
      const d = dimensions(source, width, height);
      report.dimensions = d;
      const textures = { hostSceneHDR: { texture, view: target.view, width, height } };
      for (const [name, w, h] of [
        ["prefilterRT", d.bloomWidth, d.bloomHeight],
        ["level0Scratch", d.levels[0].width, d.levels[0].height],
        ["packedBlurred", d.packedWidth, d.packedHeight],
        ["packedDown", d.packedWidth, d.packedHeight],
        ["bloom", d.bloomWidth, d.bloomHeight]
      ]) {
        const t = device.createTexture({
          label: `Original RGB111110Float ${name}`,
          size: [w, h],
          format: "rg11b10ufloat",
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
        });
        frameResources.push(t);
        textures[name] = { texture: t, view: t.createView(), width: w, height: h };
      }
      const initialized = new Set();
      const add = (label, pass, src, dst, sourceUV = unit, targetUV = unit, scaler = [0, 0], extra = {}, rect = false) => {
        const compiled = pipelines.get(`${label}/${pass}`);
        if (!compiled) throw new Error("原后处理 pipeline 未创建");
        const srcTexture = textures[src], destination = textures[dst], finalCommand = label === UBER;
        const values = {
          ...source.uniforms,
          _AutoExposureScale: 0,
          _MainTex_TexelSize: [1 / srcTexture.width, 1 / srcTexture.height, srcTexture.width, srcTexture.height],
          _UVTransformSource: sourceUV,
          _UVTransformTarget: rect ? [
            targetUV[0],
            targetUV[1],
            f32(f32(f32(targetUV[2] + targetUV[2]) + targetUV[0]) - 1),
            f32(f32(f32(targetUV[3] + targetUV[3]) + targetUV[1]) - 1)
          ] : unit,
          _Scaler: scaler,
          ...extra
        };
        const groups = [];
        for (const stage of Object.values(compiled.stages)) {
          const entries = [];
          for (const entry of stage.entries) {
            let resource;
            if (entry.kind === "uniform") {
              const [registers, fields] = stage.program.constants[entry.slot] ?? [];
              if (!registers) throw new Error("原后处理常量反射缺失");
              const bytes = new Uint8Array(registers * 16);
              for (const [name, field] of Object.entries(fields)) {
                if (!Object.hasOwn(values, name)) throw new Error(`原后处理运行时常量未绑定：${name}`);
                writeParticleUniform(bytes, { ...field, shape: field.rawShape, name }, values[name]);
              }
              const buffer = device.createBuffer({
                label: `Original ${label}/${pass} CB${entry.slot}`,
                size: bytes.length,
                usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
              });
              frameResources.push(buffer);
              device.queue.writeBuffer(buffer, 0, bytes);
              resource = { buffer };
            } else if (entry.kind === "sampler") resource = linearClamp;
            else {
              const names = Object.entries(stage.program.textures).filter(([, info]) => String(info.textureIndex) === entry.slot).map(([name2]) => name2);
              if (names.length !== 1) throw new Error("原后处理纹理槽反射不唯一");
              const name = names[0];
              const binding = name === "_MainTex" ? src : name === "_MainTex0" ? "prefilterRT" : name === "_MainTex1" ? "packedBlurred" : name === "_MHYBloomTex" ? "bloom" : null;
              if (!binding) throw new Error(`原后处理纹理未绑定：${name}`);
              resource = textures[binding].view;
            }
            entries.push({ binding: entry.binding, resource });
          }
          if (entries.length) groups.push([stage.group, device.createBindGroup({ layout: compiled.gpu.getBindGroupLayout(stage.group), entries })]);
        }
        commands.push({ pipeline: compiled.gpu, groups, destination, rect, final: finalCommand, loadOp: initialized.has(dst) ? "load" : "clear" });
        initialized.add(dst);
      };
      add(BLOOM, 4, "hostSceneHDR", "prefilterRT");
      add(GAUSS, d.levels[0].radius - 2, "prefilterRT", "level0Scratch", unit, unit, [1 / d.levels[0].width, 0]);
      add(GAUSS, d.levels[0].radius - 2, "level0Scratch", "prefilterRT", unit, unit, [0, 1 / d.levels[0].height]);
      for (const level of d.levels.slice(1)) add(BLOOM, 1, "prefilterRT", "packedBlurred", unit, level.uv, [0, 0], {}, true);
      for (const level of d.levels.slice(1)) add(GAUSS, level.radius - 2, "packedBlurred", "packedDown", level.uv, level.uv, [1 / d.packedWidth, 0], {}, true);
      initialized.delete("packedBlurred");
      for (const level of d.levels.slice(1)) add(GAUSS, level.radius - 2, "packedDown", "packedBlurred", level.uv, level.uv, [0, 1 / d.packedHeight], {}, true);
      add(BLOOM, 6, "prefilterRT", "bloom", unit, unit, [0, 0], {
        _MHYBloomBlurComposeWeights: source.weights,
        _MHYBloomUVTransform1: d.levels[1].uv,
        _MHYBloomUVTransform2: d.levels[2].uv,
        _MHYBloomUVTransform3: d.levels[3].uv
      });
      if (finalReady) add(UBER, 0, "hostSceneHDR", "display");
      report.bloomEligible = true;
      report.activePassCount = commands.length;
      bloomTarget = textures.bloom;
      report.intermediateTextures = Object.fromEntries(Object.entries(textures).map(([name, t]) => [name, { width: t.width, height: t.height }]));
      delete report.dimensionGap;
    } catch (error) {
      commands = [];
      report.dimensionGap = String(error.message);
    }
  }
  function encode(encoder, outputView) {
    if (closed || !target) return;
    for (const command of commands) {
      const pass = encoder.beginRenderPass({ colorAttachments: [{
        view: command.final ? outputView : command.destination.view,
        loadOp: command.loadOp,
        storeOp: "store",
        clearValue: { r: 0, g: 0, b: 0, a: 0 }
      }] });
      pass.setPipeline(command.pipeline);
      for (const [group, bindGroup] of command.groups) pass.setBindGroup(group, bindGroup);
      pass.setVertexBuffer(0, command.final ? triangleWithUvs : command.rect ? quad : triangle);
      if (command.rect) {
        pass.setIndexBuffer(quadIndices, "uint32");
        pass.drawIndexed(source.indices.length);
      } else pass.draw(source.triangle.length);
      pass.end();
    }
    const finalExecuted = commands.some((command) => command.final);
    if (!finalExecuted) {
      const present = encoder.beginRenderPass({ colorAttachments: [{
        view: outputView,
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 0, g: 0, b: 0, a: 1 }
      }] });
      present.setPipeline(identityPipeline);
      present.setBindGroup(0, identityGroup);
      present.draw(3);
      present.end();
    }
    report.originalUberExecuted = finalExecuted;
    report.finalSource = finalExecuted ? "original-uber-final-host-sdr-source-defaults" : "host-scene-identity";
    report.outputFormat = finalExecuted ? finalFormat : outputFormat;
    report.bloomExecuted = commands.length > 0;
    report.bloomPassesEncoded += commands.filter((command) => !command.final).length;
    report.encodedFrames++;
  }
  async function inspectBloom() {
    if (!bloomTarget || !report.bloomExecuted) return { executed: false, gap: "当前帧尚无已执行的 Bloom 中间图" };
    const { texture, width: w, height: h } = bloomTarget;
    const bytesPerRow = Math.ceil(w * 4 / 256) * 256;
    const buffer = device.createBuffer({
      label: "Original Bloom actual-frame readback",
      size: bytesPerRow * h,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    try {
      const encoder = device.createCommandEncoder({ label: "Original Bloom actual-frame readback" });
      encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [w, h]);
      device.queue.submit([encoder.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);
      const pixels = new DataView(buffer.getMappedRange());
      const channel = (bits, mantissaBits) => {
        const mantissa = bits & (1 << mantissaBits) - 1, exponent = bits >>> mantissaBits;
        return exponent === 0 ? mantissa * 2 ** (1 - 15 - mantissaBits) : exponent === 31 ? mantissa ? NaN : Infinity : (1 + mantissa / 2 ** mantissaBits) * 2 ** (exponent - 15);
      };
      const maximum = [0, 0, 0], minimum = [Infinity, Infinity, Infinity], sums = [0, 0, 0];
      let nonzeroPixels = 0, nonfiniteChannels = 0;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const packed = pixels.getUint32(y * bytesPerRow + x * 4, true);
        const rgb = [channel(packed & 2047, 6), channel(packed >>> 11 & 2047, 6), channel(packed >>> 22 & 1023, 5)];
        if (rgb.some((value) => value > 0)) nonzeroPixels++;
        rgb.forEach((value, i) => {
          if (!Number.isFinite(value)) {
            nonfiniteChannels++;
            return;
          }
          minimum[i] = Math.min(minimum[i], value);
          maximum[i] = Math.max(maximum[i], value);
          sums[i] += value;
        });
      }
      const result = {
        executed: true,
        width: w,
        height: h,
        format: "rg11b10ufloat",
        nonzeroPixels,
        nonfiniteChannels,
        minimum,
        maximum,
        mean: sums.map((sum) => sum / (w * h)),
        actualSceneFrame: true
      };
      report.bloomReadback = result;
      return result;
    } finally {
      if (buffer.mapState === "mapped") buffer.unmap();
      buffer.destroy();
    }
  }
  return {
    resize,
    encode,
    inspectBloom,
    sceneFormat: "rgba16float",
    get sceneTexture() {
      return target?.texture ?? null;
    },
    get outputFormat() {
      return commands.some((command) => command.final) ? finalFormat : outputFormat;
    },
    get bloomTexture() {
      return bloomTarget?.texture ?? null;
    },
    get renderTarget() {
      return target;
    },
    report,
    destroy() {
      if (closed) return;
      closed = true;
      releaseFrame();
      for (const resource of persistent.splice(0)) resource.destroy();
      pipelines.clear();
      target = null;
    }
  };
}
export {
  createGachaPostprocess
};
