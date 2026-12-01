import { fetchAsset } from "../assets.js";
import { decodeBytes } from "../rendering/renderer.js";
const expandShader = (

  `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> pixels: array<u32>;
@compute @workgroup_size(8, 8)
fn expand(@builtin(global_invocation_id) id: vec3<u32>) {
  let size = textureDimensions(source);
  if (id.x >= size.x || id.y >= size.y) { return; }
  pixels[id.y * size.x + id.x] = pack4x8unorm(textureLoad(source, vec2<i32>(id.xy), 0));
}`
);
function createUiTextureDecoder() {
  const cached = new Map();
  const originalPixels = new Map();
  const verifiedPayloads = new Map();
  const abort = new AbortController();
  let gpu = null;
  let closed = false;
  async function deviceAndPipeline() {
    if (!gpu) {
      gpu = (async () => {
        if (!navigator.gpu) throw new Error("原始 BC7 贴图需要 WebGPU");
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter?.features.has("texture-compression-bc")) {
          throw new Error("当前设备不支持原始 BC7 贴图");
        }
        const device = await adapter.requestDevice({
          requiredFeatures: ["texture-compression-bc"]
        });
        if (closed) {
          device.destroy();
          throw new Error("原始 UI 贴图解码器已关闭");
        }
        try {
          const pipeline = await device.createComputePipelineAsync({
            layout: "auto",
            compute: {
              module: device.createShaderModule({ code: expandShader }),
              entryPoint: "expand"
            }
          });
          return { device, pipeline };
        } catch (error) {
          device.destroy();
          throw error;
        }
      })();
    }
    return gpu;
  }
  async function expandBc7(source, bytes) {
    const { device, pipeline } = await deviceAndPipeline();
    if (closed) throw new Error("原始 UI 贴图解码器已关闭");
    const { width, height } = source;
    const blockWidth = Math.ceil(width / 4);
    const blockHeight = Math.ceil(height / 4);
    const byteLength = blockWidth * blockHeight * 16;
    if (bytes.length < byteLength) throw new Error(`${source.name}: BC7 首层数据不完整`);
    if (width % 4 || height % 4) {
      throw new Error(`${source.name}: 尚不支持非整块尺寸 BC7 贴图`);
    }
    const texture = device.createTexture({
      label: source.name,
      size: [width, height],
      format: "bc7-rgba-unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const output = device.createBuffer({
      size: width * height * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const readback = device.createBuffer({
      size: width * height * 4,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    device.pushErrorScope("validation");
    let scopeOpen = true;
    try {
      device.queue.writeTexture(
        { texture },
        bytes.subarray(0, byteLength),
        { bytesPerRow: blockWidth * 16, rowsPerImage: blockHeight },
        [width, height]
      );
      const group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: texture.createView() },
          { binding: 1, resource: { buffer: output } }
        ]
      });
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, 0, width * height * 4);
      device.queue.submit([encoder.finish()]);
      const error = await device.popErrorScope();
      scopeOpen = false;
      if (error) throw error;
      await readback.mapAsync(GPUMapMode.READ);
      return new Uint8ClampedArray(readback.getMappedRange().slice(0));
    } finally {
      if (scopeOpen) await device.popErrorScope();
      readback.destroy();
      output.destroy();
      texture.destroy();
    }
  }
  async function payload(source) {
    let bytes;
    let httpStatus = null;
    let actualSha256 = null;
    if (source.payloadUrl !== void 0) {
      if (typeof source.payloadUrl !== "string" || !/^[a-f0-9]{64}$/.test(source.payloadSha256 ?? "") || !Number.isSafeInteger(source.payloadBytes) || source.payloadBytes < 0) {
        throw new Error(`${source.name}: 原始贴图缺少 URL、长度或 SHA-256 身份`);
      }
      const url = new URL(source.payloadUrl, location.href);
      if (url.origin !== location.origin || url.search || url.hash || url.pathname !== `/ui-textures/${source.payloadSha256}.bin`) {
        throw new Error(`${source.name}: 原始贴图 URL 与内容身份不符`);
      }
      const response = await fetchAsset(url, { signal: abort.signal });
      if (!response.ok) throw new Error(`${source.name}: 原始贴图读取失败 (${response.status})`);
      httpStatus = response.status;
      bytes = new Uint8Array(await response.arrayBuffer());
    } else if (typeof source.payloadBase64 === "string") {
      bytes = decodeBytes(source.payloadBase64);
    } else {
      throw new Error(`${source.name}: 原始贴图未提供 payloadUrl 或 payloadBase64`);
    }
    if (source.payloadBytes !== void 0 && bytes.byteLength !== source.payloadBytes) {
      throw new Error(`${source.name}: 原始贴图字节数不符 (${bytes.byteLength}/${source.payloadBytes})`);
    }
    if (source.payloadSha256 !== void 0) {
      if (!/^[a-f0-9]{64}$/.test(source.payloadSha256)) throw new Error(`${source.name}: 原始贴图 SHA-256 格式无效`);
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      actualSha256 = Array.from(digest, (value) => value.toString(16).padStart(2, "0")).join("");
      if (actualSha256 !== source.payloadSha256) throw new Error(`${source.name}: 原始贴图 SHA-256 不符`);
    }
    verifiedPayloads.set(source.pointer, {
      pointer: source.pointer,
      name: source.name,
      url: source.payloadUrl ?? null,
      httpStatus,
      bytes: bytes.byteLength,
      sha256: actualSha256,
      expectedSha256: source.payloadSha256 ?? null,
      identityVerified: actualSha256 !== null
    });
    return bytes;
  }
  async function decode(source) {
    const { width, height } = source;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
      throw new Error(`${source.name}: 原始贴图尺寸无效`);
    }
    if (![25, "bc7-rgba-unorm", 4, "rgba8unorm"].includes(source.format)) {
      throw new Error(`${source.name}: 未支持的原始 TextureFormat ${source.format}`);
    }
    const bytes = await payload(source);
    let pixels;
    if (source.format === 25 || source.format === "bc7-rgba-unorm") {
      pixels = await expandBc7(source, bytes);
    } else if (source.format === 4 || source.format === "rgba8unorm") {
      if (bytes.length < width * height * 4) {
        throw new Error(`${source.name}: RGBA32 首层数据不完整`);
      }
      pixels = new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, width * height * 4);
    } else {
      throw new Error(`${source.name}: 未支持的原始 TextureFormat ${source.format}`);
    }
    if (closed) throw new Error("原始 UI 贴图解码器已关闭");
    originalPixels.set(source.pointer, pixels);
    const raw = document.createElement("canvas");
    raw.width = width;
    raw.height = height;
    raw.getContext("2d").putImageData(new ImageData(pixels, width, height), 0, 0);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    context.translate(0, height);
    context.scale(1, -1);
    context.drawImage(raw, 0, 0);
    raw.width = raw.height = 0;
    return canvas;
  }
  return {
    get verifiedPayloads() {
      return [...verifiedPayloads.values()];
    },
    async device() {
      if (closed) throw new Error("原始 UI 贴图解码器已关闭");
      return (await deviceAndPipeline()).device;
    },
    decode(source) {
      if (closed) return Promise.reject(new Error("原始 UI 贴图解码器已关闭"));
      if (!cached.has(source.pointer)) {
        const pending = decode(source).catch((error) => {
          if (cached.get(source.pointer) === pending) cached.delete(source.pointer);
          throw error;
        });
        cached.set(source.pointer, pending);
      }
      return cached.get(source.pointer);
    },
    async pixels(source) {
      await this.decode(source);
      return originalPixels.get(source.pointer);
    },
    destroy() {
      if (closed) return;
      closed = true;
      abort.abort();
      for (const promise of cached.values()) {
        promise.then((canvas) => {
          canvas.width = canvas.height = 0;
        }, () => {
        });
      }
      cached.clear();
      originalPixels.clear();
      verifiedPayloads.clear();
      gpu?.then(({ device }) => device.destroy(), () => {
      });
    }
  };
}
export {
  createUiTextureDecoder
};
