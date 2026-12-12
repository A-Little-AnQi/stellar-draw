import { fetchAsset } from "../assets.js";
import { sourceD3DVertex } from "./vertex-coordinates.js";
function decodeBytes(value) {
  if (typeof value === "string") return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError("原始绘制缓冲区编码无效");
}
async function loadRenderInputs(signal) {
  const response = await fetchAsset("/render-inputs.json.gz", { signal });
  if (!response.ok) throw new Error(`原始绘制输入读取失败 (${response.status})`);
  const body = response.body.pipeThrough(new DecompressionStream("gzip"));
  return new Response(body).json();
}
function upload(device, data, usage, label) {
  const bytes = decodeBytes(data);
  const buffer = device.createBuffer({
    label,
    size: Math.max(4, Math.ceil(bytes.byteLength / 4) * 4),
    usage,
    mappedAtCreation: true
  });
  new Uint8Array(buffer.getMappedRange()).set(bytes);
  buffer.unmap();
  return buffer;
}
const blockFormats = {
  "bc1-rgba-unorm": 8,
  "bc1-rgba-unorm-srgb": 8,
  "bc2-rgba-unorm": 16,
  "bc2-rgba-unorm-srgb": 16,
  "bc3-rgba-unorm": 16,
  "bc3-rgba-unorm-srgb": 16,
  "bc4-r-unorm": 8,
  "bc4-r-snorm": 8,
  "bc5-rg-unorm": 16,
  "bc5-rg-snorm": 16,
  "bc6h-rgb-ufloat": 16,
  "bc6h-rgb-float": 16,
  "bc7-rgba-unorm": 16,
  "bc7-rgba-unorm-srgb": 16
};
function uploadSourceTexture(device, source, { copySource = false } = {}) {
  const texture = device.createTexture({
    label: source.name,
    size: [source.width, source.height, source.dimension === "cube" ? 6 : 1],
    format: source.format,
    mipLevelCount: source.mips.length,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | (copySource ? GPUTextureUsage.COPY_SRC : 0)
  });
  const faces = source.dimension === "cube" ? source.faces : [source.mips];
  if (!Array.isArray(faces) || faces.length !== (source.dimension === "cube" ? 6 : 1)) {
    texture.destroy();
    throw new Error("原始纹理层数不符");
  }
  for (let layer = 0; layer < faces.length; layer++) {
    if (faces[layer].length !== source.mips.length) {
      texture.destroy();
      throw new Error("原始纹理各层 mip 数不符");
    }
    for (let level = 0; level < faces[layer].length; level++) {
      const width = Math.max(1, source.width >> level);
      const height = Math.max(1, source.height >> level);
      const block = blockFormats[source.format];
      const pixelBytes = source.format === "rgba16float" ? 8 : 4;
      const bytesPerRow = block ? Math.ceil(width / 4) * block : width * pixelBytes;
      const rows = block ? Math.ceil(height / 4) : height;
      const raw = decodeBytes(faces[layer][level]);
      if (raw.byteLength !== bytesPerRow * rows) {
        texture.destroy();
        throw new Error(`原始贴图字节数不匹配：${source.name} mip ${level}`);
      }
      device.queue.writeTexture(
        { texture, mipLevel: level, origin: [0, 0, layer] },
        raw,
        { bytesPerRow, rowsPerImage: rows },
        {
          width: block ? Math.ceil(width / 4) * 4 : width,
          height: block ? Math.ceil(height / 4) * 4 : height
        }
      );
    }
  }
  return texture;
}
async function createSourceRenderer(canvas, source, { onError = () => {
}, postprocessFactory } = {}) {
  if (!navigator.gpu) throw new Error("当前浏览器无法使用 WebGPU");
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) throw new Error("无法取得 WebGPU 设备");
  const features = adapter.features.has("texture-compression-bc") ? ["texture-compression-bc"] : [];
  if (postprocessFactory && adapter.features.has("rg11b10ufloat-renderable")) features.push("rg11b10ufloat-renderable");
  if (source.textures.some((t) => t.format.startsWith("bc")) && !features.includes("texture-compression-bc")) {
    throw new Error("当前 WebGPU 设备无法读取原始压缩贴图");
  }
  const device = await adapter.requestDevice({ requiredFeatures: features });
  const resources = [];
  const sharedTextures = new Map();
  const shaderModules = new Map();
  const textureStorage = { uniqueSharedUploads: 0, sharedReferences: 0, sharedPayloadBytes: 0 };
  let closed = false;
  let renderedFrames = 0;
  const context = canvas.getContext("webgpu");
  const baseFormat = navigator.gpu.getPreferredCanvasFormat();
  const targetFormat = source.linearColorSpace ? baseFormat + "-srgb" : baseFormat;
  let postprocess;
  context.configure({
    device,
    format: baseFormat,
    alphaMode: "opaque",
    colorSpace: "srgb",
    toneMapping: { mode: "standard" },
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    viewFormats: targetFormat === baseFormat ? [] : [targetFormat]
  });
  device.addEventListener("uncapturederror", (event) => onError(event.error));
  device.lost.then((info) => {
    if (!closed) onError(new Error("WebGPU 设备已断开：" + info.message));
  });
  try {
    if (postprocessFactory) postprocess = await postprocessFactory(device, { outputFormat: targetFormat, onError });
  } catch (error) {
    context.unconfigure();
    device.destroy();
    throw error;
  }
  const sceneFormat = postprocess?.sceneFormat ?? targetFormat;
  async function prepareDraw(drawSource) {
    if (drawSource.textures.some((texture) => texture.format.startsWith("bc")) && !features.includes("texture-compression-bc")) {
      throw new Error("当前 WebGPU 设备无法读取原始压缩贴图");
    }
    device.pushErrorScope("validation");
    let scopeOpen = true;
    try {
      const modules = {};
      for (const stage of ["vertex", "fragment"]) {
        const code = stage === "vertex" ? sourceD3DVertex(drawSource[stage]) : drawSource[stage];
        let module = shaderModules.get(code);
        if (!module) {
          module = device.createShaderModule({ label: drawSource.name + " " + stage, code });
          const compilation = await module.getCompilationInfo();
          const errors = compilation.messages.filter((message) => message.type === "error");
          if (errors.length) throw new Error(errors.map((error) => error.message).join("\n"));
          shaderModules.set(code, module);
        }
        modules[stage] = module;
      }
      const textures = drawSource.textures.map((texture) => {
        const identity = /^[a-f0-9]{64}$/.test(texture.immutablePayloadSha256 ?? "") && !texture.dimension ? [
          texture.immutablePayloadSha256,
          texture.width,
          texture.height,
          texture.format,
          ...texture.mips.map((mip) => decodeBytes(mip).byteLength)
        ].join(":") : null;
        if (identity && sharedTextures.has(identity)) {
          textureStorage.sharedReferences++;
          return sharedTextures.get(identity);
        }
        const uploaded = uploadSourceTexture(device, texture, { copySource: false });
        if (identity) {
          sharedTextures.set(identity, uploaded);
          textureStorage.uniqueSharedUploads++;
          textureStorage.sharedPayloadBytes += texture.mips.reduce((sum, mip) => sum + decodeBytes(mip).byteLength, 0);
        } else resources.push(uploaded);
        return uploaded;
      });
      const buffers = drawSource.vertexBuffers.map((buffer, slot) => {
        const uploaded = upload(
          device,
          buffer.data,
          GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST | (false ? GPUBufferUsage.COPY_SRC : 0),
          `原始顶点 ${slot}`
        );
        resources.push(uploaded);
        return uploaded;
      });
      const indexBuffer = upload(device, drawSource.indices, GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST | (false ? GPUBufferUsage.COPY_SRC : 0), "原始三角形索引");
      resources.push(indexBuffer);
      const uniforms = [];
      const groups = drawSource.groups.map((entries, group) => {
        const layout = device.createBindGroupLayout({
          entries: entries.map((entry) => ({
            binding: entry.binding,
            visibility: group === drawSource.vertexGroup ? GPUShaderStage.VERTEX : GPUShaderStage.FRAGMENT,
            ...entry.kind === "uniform" ? { buffer: { type: "uniform" } } : entry.kind === "sampler" ? { sampler: { type: "filtering" } } : { texture: { sampleType: "float", viewDimension: entry.viewDimension ?? "2d" } }
          }))
        });
        const bindGroup = device.createBindGroup({
          layout,
          entries: entries.map((entry) => {
            if (entry.kind === "uniform") {
              const data = decodeBytes(entry.data).slice();
              const buffer = upload(
                device,
                data,
                GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
                `原始常量 ${group}:${entry.binding}`
              );
              resources.push(buffer);
              uniforms.push({ buffer, data, fields: entry.fields ?? {}, group, binding: entry.binding });
              return { binding: entry.binding, resource: { buffer } };
            }
            if (entry.kind === "sampler") {
              return { binding: entry.binding, resource: device.createSampler(entry.descriptor) };
            }
            return { binding: entry.binding, resource: textures[entry.texture].createView({ dimension: entry.viewDimension ?? "2d" }) };
          })
        });
        return { layout, bindGroup };
      });
      const pipelineDescriptor = {
        label: drawSource.name,
        layout: device.createPipelineLayout({ bindGroupLayouts: groups.map((group) => group.layout) }),
        vertex: {
          module: modules.vertex,
          entryPoint: "main",
          buffers: drawSource.vertexBuffers.map(({ data, ...layout }) => layout)
        },
        fragment: {
          module: modules.fragment,
          entryPoint: "main",
          targets: [{ format: sceneFormat, ...drawSource.blend ? { blend: drawSource.blend } : {} }]
        },

        primitive: { ...drawSource.primitive, frontFace: "cw" },
        ...drawSource.depth ? { depthStencil: { format: "depth24plus", ...drawSource.depth } } : {}
      };
      const pipeline = await device.createRenderPipelineAsync(pipelineDescriptor);
      const validation = await device.popErrorScope();
      scopeOpen = false;
      if (validation) throw validation;
      return {
        source: drawSource,
        pipeline,
        groups,
        buffers,
        indexBuffer,
        uniforms,
        active: true
      };
    } catch (error) {
      if (scopeOpen) await device.popErrorScope().catch(() => null);
      throw error;
    }
  }
  try {
    let resize = function() {
      const box = canvas.getBoundingClientRect();
      const width = Math.min(
        device.limits.maxTextureDimension2D,
        Math.max(1, Math.round(box.width * devicePixelRatio))
      );
      const height = Math.max(1, Math.round(width * 9 / 16));
      if (canvas.width === width && canvas.height === height && (depth || !source.depth)) return;
      canvas.width = width;
      canvas.height = height;
      postprocess?.resize(width, height);
      depth?.destroy();
      if (source.depth) {
        depth = device.createTexture({
          size: [width, height],
          format: "depth24plus",
          usage: GPUTextureUsage.RENDER_ATTACHMENT
        });
      }
    };
    const draws = [await prepareDraw(source)];
    let depth = null;
    return {
      device,
      deviceRequestLimits: Object.freeze({}),
      vertexTransport: Object.freeze({
        converterYFlipRemoved: true,
        sourceNdcY: "up",
        frontFace: "cw",
        condition: "",
        actualGameInvertFlagsProven: false
      }),
      get postprocessReport() {
        return postprocess?.report ?? null;
      },
      get renderedFrames() {
        return renderedFrames;
      },
      get textureStorage() {
        return { ...textureStorage };
      },
      async addDraw(drawSource) {
        const draw = await prepareDraw(drawSource);
        if (closed) throw new Error("原始场景绘制器已关闭");
        draws.push(draw);
        return draws.length - 1;
      },
      setDrawActive(index, active) {
        if (!draws[index]) throw new Error("找不到原始绘制对象");
        draws[index].active = Boolean(active);
      },
      setVertexData(index, slot, values) {
        const buffer = draws[index]?.buffers[slot];
        if (!buffer || values.byteLength > buffer.size) throw new Error("原始顶点流更新范围无效");
        device.queue.writeBuffer(buffer, 0, values);
      },
      setIndexData(index, values, count) {
        const draw = draws[index];
        if (!draw || values.byteLength > draw.indexBuffer.size || !Number.isInteger(count) || count < 0 || count > values.length) throw new Error("原始动态索引范围无效");
        device.queue.writeBuffer(draw.indexBuffer, 0, values);
        draw.source.indexCount = count;
      },
      setUniform(name, value, drawIndex) {
        for (const draw of drawIndex === void 0 ? draws : [draws[drawIndex]]) {
          const expected = draw.source.uniformGuards?.[name];
          if (expected && (value.length !== expected.length || expected.some((entry, lane) => !Object.is(Math.fround(entry), Math.fround(value[lane]))))) {
            throw new Error(`原专用化标量 ${name} 的运行时覆盖不符合源值守卫`);
          }
        }
        const targets = (drawIndex === void 0 ? draws : [draws[drawIndex]]).flatMap((draw) => draw.uniforms).filter((uniform) => uniform.fields[name]);
        if (!targets.length) throw new Error(`原始着色器没有此常量：${name}`);
        for (const target of targets) {
          const field = target.fields[name];
          const shape = field.rawShape;
          if (value.length !== shape[1] * shape[2]) throw new Error("原始着色器常量形状不符");
          const available = Math.min(value.length, (target.data.byteLength - field.byteOffset) / 4);
          if (available < value.length && !(shape[1] > 1 && available % 4 === 0)) throw new Error("原常量缓冲字段越界");
          new Float32Array(target.data.buffer, target.data.byteOffset + field.byteOffset, available).set(Array.from(value).slice(0, available));
          device.queue.writeBuffer(target.buffer, 0, target.data);
        }
      },
      draw(time, { readback = false, particlePass = null } = {}) {
        if (closed) return;
        if (draws.some((draw) => draw.active && draw.source.requiresUnchangedClearDepth) && (![0, 1].includes(source.depthClearValue) || draws.some((draw) => draw.active && draw.source.depth?.depthWriteEnabled))) {
          throw new Error("当前深度输入要求保留原远面清屏值；检测到实际深度写入，须提供对应深度附件");
        }
        resize();
        for (const { buffer, data, fields } of draws.flatMap((draw) => draw.uniforms)) {
          if (!fields._Time) continue;
          const value = new Float32Array(data.buffer, data.byteOffset + fields._Time.byteOffset, 4);
          value.set([time / 20, time, time * 2, time * 3]);
          device.queue.writeBuffer(buffer, 0, data);
        }
        const encoder = device.createCommandEncoder();
        const target = context.getCurrentTexture();
        const sceneView = postprocess?.renderTarget?.view ?? target.createView({ format: targetFormat });
        const pass = encoder.beginRenderPass({
          colorAttachments: [{
            view: sceneView,
            clearValue: source.clearColor,
            loadOp: "clear",
            storeOp: "store"
          }],
          ...depth ? { depthStencilAttachment: {
            view: depth.createView(),
            depthClearValue: source.depthClearValue,
            depthLoadOp: "clear",
            depthStoreOp: "store"
          } } : {}
        });
        const ordered = draws.map((draw, index) => ({ draw, index })).sort((a, b) => {
          if (Boolean(a.draw.source.background) !== Boolean(b.draw.source.background)) return a.draw.source.background ? -1 : 1;
          const x = a.draw.source.sortKey, y = b.draw.source.sortKey;
          if (!x || !y) return a.index - b.index;
          return x[0] - y[0] || x[1] - y[1] || (x[2] ?? 0) - (y[2] ?? 0) || a.index - b.index;
        });
        const submitDraw = (renderPass, draw, pipeline = draw.pipeline) => {
          renderPass.setPipeline(pipeline);
          draw.groups.forEach((group, slot) => renderPass.setBindGroup(slot, group.bindGroup));
          draw.buffers.forEach((buffer, slot) => renderPass.setVertexBuffer(slot, buffer));
          renderPass.setIndexBuffer(draw.indexBuffer, draw.source.indexFormat);
          renderPass.drawIndexed(draw.source.indexCount);
        };
        for (const { draw, index } of ordered) {
          if (draw.active && !particlePass?.indices.has(index)) submitDraw(pass, draw);
        }
        pass.end();
        if (particlePass) {
          const half = encoder.beginRenderPass({
            colorAttachments: [{
              view: particlePass.view,
              clearValue: particlePass.clear,
              loadOp: "clear",
              storeOp: "store"
            }],
            depthStencilAttachment: {
              view: particlePass.depthView,
              depthClearValue: source.depthClearValue,
              depthLoadOp: "clear",
              depthStoreOp: "store"
            }
          });
          half.setViewport(0, 0, particlePass.width, particlePass.height, 0, 1);
          for (const { draw, index } of ordered) {
            if (draw.active && particlePass.indices.has(index)) submitDraw(half, draw, particlePass.pipelines.get(index));
          }
          half.end();
          particlePass.encode(encoder, sceneView);
        }
        postprocess?.encode(encoder, target.createView({ format: postprocess.outputFormat ?? targetFormat }));
        let captured;
        const bytesPerRow = Math.ceil(canvas.width * 4 / 256) * 256;
        if (readback) {
          captured = device.createBuffer({
            size: bytesPerRow * canvas.height,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
          });
          encoder.copyTextureToBuffer(
            { texture: target },
            { buffer: captured, bytesPerRow },
            { width: canvas.width, height: canvas.height }
          );
        }
        device.queue.submit([encoder.finish()]);
        renderedFrames++;
        if (captured) return (async () => {
          try {
            await captured.mapAsync(GPUMapMode.READ);
            const mapped = new Uint8Array(captured.getMappedRange()), pixels = new Uint8Array(canvas.width * canvas.height * 4);
            for (let row = 0; row < canvas.height; row++) pixels.set(mapped.subarray(row * bytesPerRow, row * bytesPerRow + canvas.width * 4), row * canvas.width * 4);
            return { width: canvas.width, height: canvas.height, format: baseFormat, pixels };
          } finally {
            captured.destroy();
          }
        })();
      },
      destroy() {
        if (closed) return;
        closed = true;
        depth?.destroy();
        postprocess?.destroy();
        resources.forEach((resource) => resource.destroy());
        sharedTextures.forEach((texture) => texture.destroy());
        sharedTextures.clear();
        shaderModules.clear();
        context.unconfigure();
        device.destroy();
      }
    };
  } catch (error) {
    postprocess?.destroy();
    resources.forEach((resource) => resource.destroy());
    sharedTextures.forEach((texture) => texture.destroy());
    sharedTextures.clear();
    shaderModules.clear();
    context.unconfigure();
    device.destroy();
    throw error;
  }
}
export {
  createSourceRenderer,
  decodeBytes,
  loadRenderInputs,
  uploadSourceTexture
};
