import { fetchAsset } from "../assets.js";
import { createSourceRenderer, loadRenderInputs } from "./renderer.js";
import { adaptRenderInputs } from "./inputs.js";
import { loadCutsceneInputs } from "./clip-sampler.js";
import { createCameraAnimation } from "./camera-animation.js";
import { connectCloudBirth } from "./cloud-frame.js";
import { connectMeteorFrames } from "./meteor-frame.js";
import { connectLotteryTrail } from "./lottery-trail.js";
import { connectLotteryMeteors } from "./lottery-meteor.js";
import { connectCompanionTrails } from "./companion-trails.js";
import { connectMeteorEffects } from "./meteor-effects.js";
import { loadParticleStreamPacking } from "./particle-streams.js";
import { loadMaterialColors } from "./material-colors.js";
import { loadParticleSpecializations } from "./particle-specializations.js";
import { createGachaPostprocess } from "./gacha-postprocess.js";
import { loadNativeUniformDefaults } from "./uniform-defaults.js";
import { connectNativeBillboards } from "./billboards.js";
import { connectSourcePointBillboards } from "./point-effects.js";
import { connectSourceNativeBillboards, sourceNativeIndex } from "./mesh-effects.js";
import { connectSceneBackgrounds } from "./scene-backgrounds.js";
import { loadGpuDepth } from "./gpu-depth.js";
async function startSourcePreview() {
  const canvas = document.querySelector("#source-canvas");
  const surface = document.querySelector("#source-preview");
  const abort = new AbortController();
  const state = { ready: false, playing: false, time: 0, errors: [], source: null };
  if (import.meta.hot) import.meta.hot.on("source-particles-updated", () => {
    const phase = globalThis.stellarWish?.status.phase;
    if (phase && phase !== "ready") globalThis.stellarSourceRefreshPending = true;
    else location.reload();
  });
  globalThis.stellarPreview = { status: state };
  let renderer;
  let animation;
  let frame = 0;
  let playbackGeneration = 0;
  let previous = 0;
  let duration = 0;
  let renderQueue = Promise.resolve();
  let renderRequest = 0;
  function render() {
    const request = ++renderRequest;
    const time = state.time;
    renderQueue = renderQueue.catch(() => null).then(async () => {
      if (request !== renderRequest || abort.signal.aborted) return;
      if (animation) {
        const sampled = await animation.sample(time);
        if (!sampled || request !== renderRequest || abort.signal.aborted) return;
        renderer.setUniform("unity_MatrixVP", sampled.matrix);
        state.cameraMatrix = Array.from(sampled.matrix);
        state.cameraSample = sampled;
        state.cloud?.update(time, sampled);
        state.backgrounds?.update(time, sampled);
        state.meteor?.update(time, sampled);
        state.trail?.update(time, sampled);
        state.lateMeteors?.update(time, sampled);
        state.companions?.update(time, sampled);
        state.meteorEffects?.update(time, sampled);
        state.trailEffects?.update(time, sampled);
        state.billboards?.update(time, sampled);
        state.endingEffects?.update(time, sampled);
        state.pointBillboards?.update(time, sampled);
        state.sourceNativeBillboards?.update(time, sampled);
      }
      renderer.draw(time);
    });
    return renderQueue;
  }
  function setPlaying(playing) {
    const generation = ++playbackGeneration;
    state.playing = playing;
    previous = 0;
    cancelAnimationFrame(frame);
    if (playing) frame = requestAnimationFrame((now) => tick(now, generation));
  }
  function fail(error) {
    setPlaying(false);
    state.errors.push(error.message);
  }
  async function tick(now, generation) {
    if (generation !== playbackGeneration) return;
    if (previous) state.time = Math.min(duration, state.time + (now - previous) / 1e3);
    previous = now;
    try {
      await render();
    } catch (error) {
      if (generation === playbackGeneration) fail(error);
      return;
    }
    if (generation !== playbackGeneration) return;
    if (state.time === duration) setPlaying(false);
    else frame = requestAnimationFrame((next) => tick(next, generation));
  }
  function setCount(total) {
    if (![1, 10].includes(total)) throw new Error("祈愿次数无效");
    state.total = total;
    state.companions?.setCount(total);
  }
  function setQuality(quality) {
    if (![3, 4, 5].includes(quality)) throw new Error("祈愿品质无效");
    state.quality = quality;
    state.trail?.setQuality(quality);
    state.lateMeteors?.setQuality(quality);
    state.trailEffects?.setQuality(quality);
    state.endingEffects?.setQuality(quality);
    state.billboards?.setQuality(quality);
    state.pointBillboards?.setQuality(quality);
    state.sourceNativeBillboards?.setQuality(quality);
  }
  Object.assign(globalThis.stellarPreview, {
    play() {
      if (!state.ready) throw new Error("原资源演出仍在加载");
      state.time = 0;
      render().catch(fail);
      setPlaying(true);
    },
    pause() {
      setPlaying(false);
    },
    async seek(time) {
      if (!state.ready) throw new Error("原资源演出仍在加载");
      state.time = Math.max(0, Math.min(duration, time));
      await render();
    },
    duration() {
      return duration;
    },
    setCount,
    setQuality,
    setResults(ranks) {
      if (!Array.isArray(ranks) || ![1, 10].includes(ranks.length) || [...ranks].some((rank) => ![3, 4, 5].includes(rank))) {
        throw new Error("演出抽取结果无效");
      }
      setQuality(Math.max(...ranks));
      setCount(ranks.length);
    }
  });
  let observer;
  try {
    const [packet, response, cutscene] = await Promise.all([
      loadRenderInputs(abort.signal),
      fetchAsset("/graphics-inputs.json.gz", { signal: abort.signal }),
      loadCutsceneInputs("/cutscene-inputs.json.gz", abort.signal)
    ]);
    if (!response.ok) throw new Error("原始相机输入读取失败");
    const graphics = await new Response(
      response.body.pipeThrough(new DecompressionStream("gzip"))
    ).json();
    state.materialColors = await loadMaterialColors(cutscene.client);
    state.gpuDepth = await loadGpuDepth(cutscene.client);
    state.client = cutscene.client;
    state.nativeUniformDefaults = await loadNativeUniformDefaults(cutscene.client);
    state.specializedPrograms = await loadParticleSpecializations(cutscene.client);
    state.streamPacking = await loadParticleStreamPacking(cutscene);
    state.streamPackingReport = state.streamPacking?.report ?? { scope: "" };
    const input = adaptRenderInputs(packet, graphics, cutscene);
    const timeline = cutscene.scenes[packet.firstShot.scene].timeline;
    const isMuted = (track) => track.muted || (track.parent && timeline.tracksById[track.parent] ? isMuted(timeline.tracksById[track.parent]) : false);
    state.audioSchedule = Object.values(timeline.tracksById).filter((track) => !isMuted(track)).flatMap((track) => track.clips.map((clip) => ({ clip, asset: timeline.assetsById[clip.asset] }))).filter(({ asset }) => asset?.class === "WwiseAudioClip").map(({ clip, asset }) => ({
      start: clip.start,
      duration: clip.duration,
      soundName: asset.soundName,
      stopBehaviour: asset.stopBehaviour,
      stopEvent: asset.stopEvent,
      clipIn: clip.clipIn,
      timeScale: clip.timeScale
    }));
    duration = input.duration;
    state.source = input.source.name;
    renderer = await createSourceRenderer(canvas, input.source, {
      onError: fail,
      postprocessFactory: createGachaPostprocess
    });
    state.renderer = renderer;
    state.postprocess = renderer.postprocessReport;
    state.graphicsCapabilities = {
      provider: "current-preview-webgpu-device",
      maxTextureDimension2D: renderer.device.limits.maxTextureDimension2D,
      capturedAt: (new Date()).toISOString(),
      deviceRequestLimits: renderer.deviceRequestLimits,
      vertexTransport: renderer.vertexTransport
    };
    animation = await createCameraAnimation(renderer.device, packet, cutscene);
    state.cameraShots = animation.shots;
    duration = animation.duration;
    surface.hidden = false;
    await render();
    state.backgrounds = await connectSceneBackgrounds(renderer, cutscene, packet, state.cameraSample);
    state.cloud = await connectCloudBirth(renderer, packet, state.cameraSample, cutscene, state.streamPacking);
    state.meteor = await connectMeteorFrames(renderer, state.cameraSample, cutscene, packet, { reconstruction: true });
    state.trail = await connectLotteryTrail(renderer, state.cameraSample, cutscene, state.streamPacking);
    state.trail.setQuality(state.quality ?? 3);
    state.lateMeteors = await connectLotteryMeteors(renderer, state.cameraSample, cutscene, state.streamPacking);
    state.lateMeteors.setQuality(state.quality ?? 3);
    state.companions = await connectCompanionTrails(renderer, state.cameraSample, cutscene);
    state.companions.setCount(state.total ?? 10);
    state.meteorEffects = await connectMeteorEffects(renderer, state.cameraSample, cutscene, state.streamPacking);
    state.trailEffects = await connectMeteorEffects(renderer, state.cameraSample, cutscene, state.streamPacking, "trail");
    state.trailEffects.setQuality(state.quality ?? 3);
    state.billboards = await connectNativeBillboards(renderer, state.cameraSample, cutscene, state.streamPacking);
    state.billboards.setQuality(state.quality ?? 3);
    state.endingEffects = await connectMeteorEffects(renderer, state.cameraSample, cutscene, state.streamPacking, "ending");
    state.endingEffects.setQuality(state.quality ?? 3);
    const nativeIndex = await sourceNativeIndex(cutscene.client);
    state.pointBillboards = await connectSourcePointBillboards(
      renderer,
      state.cameraSample,
      cutscene,
      new Set(nativeIndex?.items.map((entry) => entry.pointLayout).filter(Boolean))
    );
    state.pointBillboards.setQuality(state.quality ?? 3);
    state.sourceNativeBillboards = await connectSourceNativeBillboards(renderer, state.cameraSample, cutscene);
    state.sourceNativeBillboards.setQuality(state.quality ?? 3);
    if (state.cloud || state.meteor) await render();
    state.ready = true;
    observer = new ResizeObserver(() => {
      if (state.ready && !state.playing) render().catch(fail);
    });
    observer.observe(canvas.parentElement);
  } catch (error) {
    if (!abort.signal.aborted) fail(error);
  }
  const destroy = () => {
    abort.abort();
    state.ready = false;
    setPlaying(false);
    observer?.disconnect();
    animation?.destroy();
    renderer?.destroy();
  };
  window.addEventListener("pagehide", destroy, { once: true });
  if (import.meta.hot) import.meta.hot.dispose(destroy);
  return destroy;
}
export {
  startSourcePreview
};
