import { sourceD3DVertex } from "./vertex-coordinates.js";
async function createParticleResolve(device, format, packet, geometry, width, height, profile) {
  if (packet.format !== "stellar-draw/half-resolution-particle-resolve/1" || packet.acceptedStaticRules !== true || format !== packet.executionContract.rtFormat || !Number.isInteger(width) || width < 2 || !Number.isInteger(height) || height < 1 || !Number.isInteger(profile.nativeContextFlags370) || !(profile.nativeContextFlags370 & 32) || profile.nativeContextFlags370 & 128 || typeof profile.lineHalfDepthAvailable !== "boolean") throw new Error("原普通粒子离屏分支输入不完整");
  const w = profile.lineHalfDepthAvailable ? Math.floor(width / 2) : width, h = height;
  const positions = geometry.sourceFullscreenTriangle.positions, uvs = geometry.sourceFullscreenTriangle.uvs;
  if (positions.length !== 3 || uvs?.length !== 3 || positions.some((p, i) => p.length !== 3 || uvs[i].length !== 2 || ![...p, ...uvs[i]].every(Number.isFinite))) throw new Error("原全屏三角形输入不完整");
  const owned = [], keep = (value) => (owned.push(value), value);
  const buffer = (data, usage, label) => {
    const value = keep(device.createBuffer({ size: data.byteLength, usage, mappedAtCreation: true, label }));
    new Uint8Array(value.getMappedRange()).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    value.unmap();
    return value;
  };
  try {
    const texture = keep(device.createTexture({
      label: "Original ordinary particle transmission target",
      size: [w, h],
      format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    }));
    const depth = keep(device.createTexture({
      label: "Explicit unchanged clear depth for particle case",
      size: [w, h],
      format: "depth24plus",
      usage: GPUTextureUsage.RENDER_ATTACHMENT
    }));
    const vertices = buffer(
      new Float32Array(positions.flatMap((p, i) => [...p, 1, ...uvs[i]])),
      GPUBufferUsage.VERTEX,
      "Original fullscreen triangle coordinates"
    );
    const modules = {};
    for (const stage of ["vertex", "fragment"]) {
      const original = packet.blitProgram.stages[stage].code;
      const code = stage === "vertex" ? sourceD3DVertex(original) : original.replaceAll("@group(0)", "@group(1)");
      const module = device.createShaderModule({ label: `Original Hidden/BlitCopy ${stage}`, code });
      const info = await module.getCompilationInfo();
      if (info.messages.some((m) => m.type === "error")) throw new Error(info.messages.filter((m) => m.type === "error").map((m) => m.message).join("\n"));
      modules[stage] = module;
    }
    const pipeline = await device.createRenderPipelineAsync({
      label: "Original One/SrcAlpha particle resolve",
      layout: "auto",
      vertex: { module: modules.vertex, entryPoint: "main", buffers: [{ arrayStride: 24, attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x4" },
        { shaderLocation: 1, offset: 16, format: "float32x2" }
      ] }] },
      fragment: { module: modules.fragment, entryPoint: "main", targets: [{
        format,
        blend: { color: packet.resolve.blend.color, alpha: packet.resolve.blend.alpha }
      }] },
      primitive: { topology: "triangle-list", cullMode: "none" }
    });
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const bindings = (stage) => Object.entries(packet.blitProgram.stages[stage].constantBuffers).map(([slot, layout]) => {
      const data = new Float32Array(layout.byteSize / 4);
      for (const [name, field] of Object.entries(layout.fields)) {
        const values = name === "_MainTex_ST" ? [0.5, -0.5, 0.5, 0.5] : name === "_Color" ? packet.resolve.ordinaryShaderColorMultiplier : ["unity_ObjectToWorld", "unity_MatrixVP"].includes(name) ? identity : null;
        if (!values || values.length !== field.rawShape[1] * field.rawShape[2]) throw new Error(`原Blit常量未接通：${name}`);
        data.set(values, field.byteOffset / 4);
      }
      return { binding: Number(slot), resource: { buffer: buffer(data, GPUBufferUsage.UNIFORM, `Original Blit ${stage} cb${slot}`) } };
    });
    const vertexGroup = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: bindings("vertex") });
    const fragmentGroup = device.createBindGroup({ layout: pipeline.getBindGroupLayout(1), entries: [
      ...bindings("fragment"),
      { binding: 1, resource: device.createSampler(packet.blitProgram.samplerContract.webgpu) },
      { binding: 2, resource: texture.createView() }
    ] });
    return {
      width: w,
      height: h,
      texture,
      view: texture.createView(),
      depthView: depth.createView(),
      clear: packet.offscreen.clear,
      bias: packet.executionContract.bias,
      report: {
        profile,
        width: w,
        height: h,
        sourceWidth: width,
        sourceHeight: height,
        shader: packet.blitProgram.rawShaderSha256,
        clear: packet.offscreen.clear,
        nativeEnableProven: false,
        coordinateTransport: "Original captured fullscreen triangle with clip-space identity matrices and NDC-to-attachment MainTex_ST"
      },
      encode(encoder, target) {
        const pass = encoder.beginRenderPass({ colorAttachments: [{ view: target, loadOp: "load", storeOp: "store" }] });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, vertexGroup);
        pass.setBindGroup(1, fragmentGroup);
        pass.setVertexBuffer(0, vertices);
        pass.draw(3);
        pass.end();
      },
      destroy() {
        for (const value of owned.splice(0)) value.destroy();
      }
    };
  } catch (error) {
    for (const value of owned.splice(0)) value.destroy();
    throw error;
  }
}
export {
  createParticleResolve
};
