import { fetchAsset } from "../assets.js";
import { loadRenderInputs, createSourceRenderer } from "./renderer.js";
import { loadCutsceneInputs } from "./clip-sampler.js";
import { adaptRenderInputs } from "./inputs.js";
import { loadNativeUniformDefaults } from "./uniform-defaults.js";
import { loadParticleSpecializations } from "./particle-specializations.js";
import { multiply, inverse, trs } from "./camera-animation.js";
import { loadMaterialColors } from "./material-colors.js";
import { loadGpuDepth, gpuProjectionFromGL, gpuZBufferParams } from "./gpu-depth.js";
import { connectHomeParticles } from "./home-particles.js";
import { createGachaPostprocess } from "./gacha-postprocess.js";
const packet = async (url) => {
  const r = await fetchAsset(url);
  if (!r.ok) throw new Error(`${url} (${r.status})`);
  return new Response(r.body.pipeThrough(new DecompressionStream("gzip"))).json();
};
const vector = (value) => [value.x, value.y, value.z];
function model(chain) {
  return chain.reduce((m, n) => multiply(m, trs(vector(n.m_LocalPosition), [n.m_LocalRotation.x, n.m_LocalRotation.y, n.m_LocalRotation.z, n.m_LocalRotation.w], vector(n.m_LocalScale))), trs([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]));
}
async function mountWishBackground(home) {
  const [source, render, graphics, cutscene, particles] = await Promise.all([packet("/home-background-inputs.json.gz"), loadRenderInputs(), packet("/graphics-inputs.json.gz"), loadCutsceneInputs(), packet("/home-particle-inputs.json.gz")]);
  if (source.client.exeSha256 !== cutscene.client.exeSha256 || !source.meshBytesMatched || source.material !== render.firstShot.skybox.materialPointer) throw new Error("Normal wish sky identity mismatch");
  await Promise.all([loadMaterialColors(cutscene.client), loadGpuDepth(cutscene.client), loadNativeUniformDefaults(cutscene.client), loadParticleSpecializations(cutscene.client)]);
  const draw = adaptRenderInputs(render, graphics, cutscene).source;
  draw.groups[1][1].fields = render.firstShot.skybox.uniforms.vertex["1"][1];
  const canvas = document.createElement("canvas");
  canvas.className = "wish-idle-sky";
  canvas.setAttribute("aria-hidden", "true");
  home.prepend(canvas);
  const status = {
    frames: 0,
    time: 0,
    layers: 1,
    error: null,
    excludedStaticLayers: (source.items ?? []).map((item) => ({
      path: item.draw.system.gameObjectPath,
      reason: ""
    }))
  };
  const renderer = await createSourceRenderer(canvas, draw, { onError: (error) => {
    status.error = error.message;
  }, postprocessFactory: createGachaPostprocess });
  const owner = particles.source.ownerTransform;
  renderer.setUniform("unity_ObjectToWorld", model([owner, ...source.transformChain]));
  const world = model(source.camera.transformChain), view = inverse(world);
  for (let column = 0; column < 4; column++) view[column * 4 + 2] *= -1;
  const lens = source.camera.lens, near = lens.NearClipPlane, far = lens.FarClipPlane;
  let matrix;
  const camera = {
    view,
    inverseView: inverse(view),
    position: world.slice(12, 15),
    projectionParams: [1, near, far, 1 / far],
    zBufferParams: gpuZBufferParams(near, far)
  };
  function projection() {
    const cot = 1 / Math.tan(lens.FieldOfView * Math.PI / 360), aspect = home.clientWidth / home.clientHeight;
    const gl = new Float32Array([cot / aspect, 0, 0, 0, 0, cot, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 2 * far * near / (near - far), 0]);
    matrix = multiply(gpuProjectionFromGL(gl), view);
    camera.matrix = matrix;
    renderer.setUniform("unity_MatrixVP", matrix);
  }
  projection();
  const nativeParticles = await connectHomeParticles(renderer, particles, camera);
  status.particles = nativeParticles;
  status.layers += nativeParticles.layers.length;
  let frame = 0, closed = false;
  const started = performance.now();
  function tick(now) {
    if (closed) return;
    if (!document.hidden && (!document.body.dataset.wishPhase || document.body.dataset.wishPhase === "ready")) {
      status.time = (now - started) / 1e3;
      nativeParticles.update(status.time);
      renderer.draw(status.time);
      status.frames++;
    }
    frame = requestAnimationFrame(tick);
  }
  frame = requestAnimationFrame(tick);
  const resize = new ResizeObserver(projection);
  resize.observe(home);
  return { source, status, destroy() {
    closed = true;
    cancelAnimationFrame(frame);
    resize.disconnect();
    renderer.destroy();
    canvas.remove();
  } };
}
export {
  mountWishBackground
};
