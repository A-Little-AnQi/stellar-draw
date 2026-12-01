import { fetchAsset } from "../assets.js";
async function createOriginalUiMaterial(url = "/ui-base-programs.json") {
  const response = await fetchAsset(url);
  if (!response.ok) throw new Error("原 UI 程序读取失败");
  const input = await response.json();
  if (input.format !== "stellar-draw/ui-base-programs/1" || !input.materialPointer) throw new Error("原 UI 程序身份缺失");
  const adapter = await navigator.gpu.requestAdapter();
  const device = await adapter.requestDevice();
  const smoothMaskProgram = input.sourceKeywords?.length === 1 && input.sourceKeywords[0] === "UNITY_UI_SMOOTHMASK";
  const modules = Object.fromEntries(["vertex", "fragment"].map((stage) => [
    stage,
    device.createShaderModule({ code: (smoothMaskProgram && stage === "fragment" ? "diagnostic(off, derivative_uniformity);\n" : "") + input.wgsl[stage], label: `original UI ${stage}` })
  ]));
  for (const module of Object.values(modules)) {
    const info = await module.getCompilationInfo();
    if (info.messages.some((m) => m.type === "error")) throw new Error(info.messages.filter((m) => m.type === "error").map((m) => m.message).join("\n"));
  }
  const pipeline = await device.createRenderPipelineAsync({
    layout: "auto",
    vertex: { module: modules.vertex, entryPoint: "main", buffers: [{ arrayStride: 40, attributes: [
      { shaderLocation: 0, offset: 0, format: "float32x4" },
      { shaderLocation: 1, offset: 16, format: "float32x4" },
      { shaderLocation: 2, offset: 32, format: "float32x2" }
    ] }] },
    fragment: { module: modules.fragment, entryPoint: "main", targets: [{ format: "rgba8unorm" }] },
    primitive: { topology: "triangle-strip" }
  });
  const vertices = new Float32Array([
    -1,
    -1,
    0,
    1,
    1,
    1,
    1,
    1,
    0,
    0,
    -1,
    1,
    0,
    1,
    1,
    1,
    1,
    1,
    0,
    1,
    1,
    -1,
    0,
    1,
    1,
    1,
    1,
    1,
    1,
    0,
    1,
    1,
    0,
    1,
    1,
    1,
    1,
    1,
    1,
    1
  ]);
  const vertex = device.createBuffer({ size: vertices.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(vertex, 0, vertices);
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
  let queue = Promise.resolve();
  const verified = [];
  const properties = Object.fromEntries(input.material?.floats ?? []);
  return {
    source: input,
    verified,
    maxTextureDimension2D: device.limits.maxTextureDimension2D,
    supports(pointer) {
      return pointer === input.materialPointer;
    },
    render(source, materialPointer, rectMask = null) {
      if (materialPointer !== input.materialPointer) throw new Error("此 UI 材质未绑定到原程序");
      if (smoothMaskProgram !== Boolean(rectMask)) throw new Error("原 UI 蒙版变体与运行时参数不符");
      const operation = queue.then(async () => {
        const width = source.width, height = source.height, owned = [];
        device.pushErrorScope("validation");
        let scopeOpen = true;
        try {
          let uniform = function(values) {
            const buffer = device.createBuffer({ size: values.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
            device.queue.writeBuffer(buffer, 0, values);
            owned.push(buffer);
            return buffer;
          };
          const texture = device.createTexture({ size: [width, height], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
          owned.push(texture);
          device.queue.copyExternalImageToTexture({ source }, { texture }, [width, height]);
          const output = device.createTexture({ size: [width, height], format: "rgba8unorm", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
          owned.push(output);
          const cb0 = new Float32Array(19 * 4);
          cb0.set([1, 1, 1, 1], 14 * 4);
          cb0[15 * 4] = properties._ColorScaler;
          cb0.set([-1, -1, 1, 1], 17 * 4);
          cb0.set([1 / width, 1 / height, width, height], 18 * 4);
          if (rectMask) {
            const fields = { ...input.layouts.vertex["0"][1], ...input.layouts.fragment["0"][1] };
            const data = new DataView(cb0.buffer);
            const assign = (name, values) => {
              const field = fields[name], shape = field?.rawShape;
              if (!shape || shape[1] * shape[2] !== values.length || shape[4]) throw new Error("原蒙版常量反射不符：" + name);
              values.forEach((value, lane) => shape[0] === 1 ? data.setInt32(field.byteOffset + lane * 4, value, true) : data.setFloat32(field.byteOffset + lane * 4, value, true));
            };
            if (rectMask.softRanges.length !== 2 || rectMask.softRanges.some((v) => !Number.isFinite(v) || v < 0)) throw new Error("原矩形蒙版软边参数无效");
            assign("_SmoothMaskType", [2]);
            assign("_SmoothMaskReverse", [0]);
            assign("_SmoothMaskFillParams", [0, 1, 0, 0]);
            assign("_SmoothMaskSoftRanges", [...rectMask.softRanges, 0, 0]);
            assign("_SmoothMaskTransform", [0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
          }
          const cb1 = new Float32Array(identity), cb2 = new Float32Array(21 * 4);
          cb2.set(identity, 17 * 4);
          const common = uniform(cb0), model = uniform(cb1), camera = uniform(cb2);
          const fragmentEntries = smoothMaskProgram ? [...input.wgsl.fragment.matchAll(
            /@binding\((\d+)\)\s*var(?:<uniform>)?\s+(\w+)\s*:/g
          )].map(([, binding, name]) => ({
            binding: Number(binding),
            resource: name.startsWith("cb") ? { buffer: common } : name.startsWith("s") ? sampler : texture.createView()
          })) : [{ binding: 0, resource: { buffer: common } }, { binding: 1, resource: sampler }, { binding: 2, resource: texture.createView() }];
          const fragment = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: fragmentEntries });
          const vertexGroup = device.createBindGroup({ layout: pipeline.getBindGroupLayout(1), entries: [
            { binding: 0, resource: { buffer: common } },
            { binding: 1, resource: { buffer: model } },
            { binding: 2, resource: { buffer: camera } }
          ] });
          const row = Math.ceil(width * 4 / 256) * 256;
          const read = device.createBuffer({ size: row * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
          owned.push(read);
          const encoder = device.createCommandEncoder();
          const pass = encoder.beginRenderPass({ colorAttachments: [{ view: output.createView(), clearValue: [0, 0, 0, 0], loadOp: "clear", storeOp: "store" }] });
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, fragment);
          pass.setBindGroup(1, vertexGroup);
          pass.setVertexBuffer(0, vertex);
          pass.draw(4);
          pass.end();
          encoder.copyTextureToBuffer({ texture: output }, { buffer: read, bytesPerRow: row }, [width, height]);
          device.queue.submit([encoder.finish()]);
          await read.mapAsync(GPUMapMode.READ);
          const mapped = new Uint8Array(read.getMappedRange()), pixels = new Uint8ClampedArray(width * height * 4);
          for (let y = 0; y < height; y++) pixels.set(mapped.subarray(y * row, y * row + width * 4), y * width * 4);
          read.unmap();
          const result = document.createElement("canvas");
          result.width = width;
          result.height = height;
          result.getContext("2d").putImageData(new ImageData(pixels, width, height), 0, 0);
          if (rectMask) result.sourceMask = {
            softRanges: [...rectMask.softRanges],
            sourceShaderSha256: input.sourceShaderSha256,
            sourceKeywords: input.sourceKeywords,
            width,
            height
          };
          if (properties._SrcBlendMode === 5 && properties._DstBlendMode === 1 && properties._BlendOP === 0) {
            result.style.mixBlendMode = "plus-lighter";
          } else if (!(properties._SrcBlendMode === 5 && properties._DstBlendMode === 10 && properties._BlendOP === 0)) {
            throw new Error("原 UI blend 状态未接入");
          }
          const error = await device.popErrorScope();
          scopeOpen = false;
          if (error) throw new Error(error.message);
          verified.push({ width, height, materialPointer, sourceShaderSha256: input.sourceShaderSha256 });
          return result;
        } finally {
          if (scopeOpen) await device.popErrorScope();
          owned.forEach((resource) => resource.destroy());
        }
      });
      queue = operation.catch(() => null);
      return operation;
    },
    destroy() {
      queue.finally(() => {
        vertex.destroy();
        device.destroy();
      });
    }
  };
}
export {
  createOriginalUiMaterial
};
