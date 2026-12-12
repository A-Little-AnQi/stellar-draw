import { fetchAsset } from "../assets.js";
import { createSourceArt } from "../ui/art.js";
import "./wish-flow.css";
import { mountResultSlot } from "../ui/result-slot.js";
import { createOriginalUiMaterial } from "../ui/material.js";
import { createSourceAudio } from "./audio.js";
import { mountResultPoster } from "../ui/result-poster.js";
import { mountWishHome } from "../ui/wish-home.js";
import { applyCanvasResolution } from "../ui/canvas.js";
const packet = async (url, identity = false) => {
  const response = await fetchAsset(url);
  if (!response.ok) throw new Error(`${url} (${response.status})`);
  if (!identity) return new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
  const bytes = await response.arrayBuffer();
  const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((v) => v.toString(16).padStart(2, "0")).join("");
  return { packet: await new Response(new Response(bytes).body.pipeThrough(new DecompressionStream("gzip"))).json(), sha256 };
};
const pick = (values) => {
  if (!values.length) throw new Error("此品质没有已导出的原始结果图片");
  return values[crypto.getRandomValues(new Uint32Array(1))[0] % values.length];
};
async function startWishFlow(playbackReady) {
  let homeView;
  const state = {
    ready: false,
    phase: "loading",
    initialization: "catalog-and-ui",
    results: [],
    index: 0,
    error: null,
    scope: ""
  };
  globalThis.stellarWish = { status: state };
  let closed = false, generation = 0;
  const host = document.createElement("section");
  host.id = "wish-flow";
  host.hidden = true;
  host.innerHTML = "<div class=\"wish-tools\"><span id=\"wish-progress\"></span><button id=\"wish-skip\" type=\"button\">跳过</button><button id=\"wish-close\" type=\"button\" hidden>返回祈愿</button></div><div id=\"wish-content\"></div><button id=\"wish-next\" type=\"button\" hidden>继续</button>";
  document.body.append(host);
  const content = host.querySelector("#wish-content"), progress = host.querySelector("#wish-progress");
  const next = host.querySelector("#wish-next"), skip = host.querySelector("#wish-skip"), close = host.querySelector("#wish-close");
  try {
    let reset = function() {
      generation++;
      clearPoster();
      clearSlots();
      audio.stop();
      globalThis.stellarPreview?.pause?.();
      host.hidden = true;
      document.body.dataset.wishPhase = "ready";
      summaryOrigin = void 0;
      state.phase = "ready";
      content.replaceChildren();
      homeView.enter().catch(showError);
      homeView.focus();
      if (globalThis.stellarSourceRefreshPending) location.reload();
    }, showError = function(error) {
      state.error = error.message;
      progress.textContent = "原资源加载失败：" + error.message;
      close.hidden = false;
      next.disabled = false;
    };
    const [catalog, uiRecord] = await Promise.all([packet("/draw-catalog.json.gz"), packet("/ui-inputs.json.gz", true)]);
    const ui = uiRecord.packet;
    if (catalog.format !== "stellar-draw/draw-catalog/1" || !catalog.items.length) throw new Error("原结果资源索引无效");
    const assets = { sprites: { ...ui.assets.sprites, ...catalog.assets.sprites }, textures: { ...ui.assets.textures, ...catalog.assets.textures } };
    const art = createSourceArt(assets);
    state.art = art.state;
    state.initialization = "audio-inputs";
    const audio = await createSourceAudio();
    globalThis.stellarWish.audio = audio.state;
    audio.prepare().catch((error) => {
      audio.state.error = error.message;
    });
    const sound = document.createElement("button");
    sound.type = "button";
    sound.textContent = "声音：开";
    sound.onclick = async () => {
      audio.setEnabled(!audio.state.enabled);
      sound.textContent = audio.state.enabled ? "声音：开" : "声音：关";
      if (!audio.state.enabled || state.phase !== "cutscene") return;
      const token = generation;
      try {
        await audio.unlock();
        if (!closed && token === generation && state.phase === "cutscene") {
          await audio.play(stellarPreview.status.audioSchedule ?? [], () => stellarPreview.status.time);
        }
      } catch (error) {
        audio.state.error = error.message;
      }
    };
    host.querySelector(".wish-tools").insertBefore(sound, skip);
    state.initialization = "ui-material-pipelines";
    const [baseMaterial, lightMaterial] = await Promise.all([
      createOriginalUiMaterial(),
      createOriginalUiMaterial("/ui-light-programs.json")
    ]);
    const itemMaterial = {
      source: baseMaterial.source,
      get verified() {
        return [...baseMaterial.verified, ...lightMaterial.verified];
      },
      supports(pointer) {
        return baseMaterial.supports(pointer) || lightMaterial.supports(pointer);
      },
      render(source, pointer) {
        return (baseMaterial.supports(pointer) ? baseMaterial : lightMaterial).render(source, pointer);
      },
      destroy() {
        baseMaterial.destroy();
        lightMaterial.destroy();
      }
    };
    globalThis.stellarWish.material = itemMaterial;
    state.initialization = "ui-runtime-inputs";
    const [qualityInputs, sourceCanvasInputs, maskInputs, aspectInputs, setupInputs] = await Promise.all([
      fetchAsset("/gacha-quality-inputs.json").then((r) => r.json()),
      packet("/ui-canvas-runtime-inputs.json.gz"),
      packet("/ui-smooth-mask-inputs.json.gz"),
      packet("/ui-aspect-inputs.json.gz"),
      fetchAsset("/gacha-setup-inputs.json").then((r) => {
        if (!r.ok) throw new Error("原ShowStar输入缺失");
        return r.json();
      })
    ]);
    let slots = [];
    let posterView = null;
    let summaryOrigin;
    Object.defineProperty(globalThis.stellarWish, "posterReport", { get: () => posterView?.report ?? null });
    const clearPoster = () => {
      posterView?.destroy();
      posterView = null;
    };
    Object.defineProperty(globalThis.stellarWish, "slotReports", { get: () => slots.map((slot) => slot.report) });
    const clearSlots = () => {
      slots.forEach((slot) => slot.destroy());
      slots = [];
    };
    const starPointer = art.pointer("UI_IconStar");
    state.initialization = "settlement-background";
    const background = await art.image(art.pointer("UI_GachaSettlement_Bg2"), "wish-background");
    host.prepend(background);
    state.initialization = "original-wish-page";
    const [fontResponse, containers, platformInputs] = await Promise.all([
      packet("/ui-font-inputs.json.gz"),
      packet("/ui-container-inputs.json.gz"),
      packet("/ui-platform-inputs.json.gz")
    ]);
    const canvasInputs = await applyCanvasResolution(sourceCanvasInputs, platformInputs, ui);
    homeView = await mountWishHome({
      ui,
      uiSha256: uiRecord.sha256,
      containers,
      fontInputs: fontResponse,
      canvasInputs,
      platformInputs,
      maskInputs,
      aspectInputs,
      originalMaterial: itemMaterial,
      onDraw: (total) => begin(total).catch(showError)
    });
    Object.defineProperty(globalThis.stellarWish, "backgroundReport", { get: () => homeView.backgroundReport });
    Object.defineProperty(globalThis.stellarWish, "homeReport", { get: () => homeView.report });
    Object.defineProperty(globalThis.stellarWish, "configReport", { get: () => homeView.dialogReport });
    const font = Object.values(fontResponse.fonts).find((f) => f.status === "original-sfnt-payload");
    if (font) {
      state.initialization = "result-font";
      const response = await fetchAsset(font.url), bytes = await response.arrayBuffer();
      const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((v) => v.toString(16).padStart(2, "0")).join("");
      if (bytes.byteLength !== font.bytes || sha !== font.payloadSha256) throw new Error("原字体校验失败");
      const face = await new FontFace("WishOriginal", bytes).load();
      document.fonts.add(face);
      document.body.style.fontFamily = "WishOriginal";
    }
    async function summary(returnToIndex) {
      audio.stop();
      clearPoster();
      const token = ++generation;
      clearSlots();
      summaryOrigin = void 0;
      state.phase = "summary";
      document.body.dataset.wishPhase = "summary";
      progress.textContent = `祈愿结果 \xB7 ${state.results.length} 件`;
      skip.hidden = true;
      next.hidden = true;
      close.hidden = false;
      const grid = document.createElement("div");
      grid.className = "wish-result-grid";
      grid.dataset.count = state.results.length;
      content.replaceChildren(grid);
      for (const [index, item] of state.results.entries()) {
        const card = document.createElement("button");
        card.type = "button";
        card.className = "wish-result-card";
        card.disabled = true;
        card.dataset.resultIndex = String(index);
        card.setAttribute("aria-label", `${item.name}，${item.rank} 星`);
        card.dataset.rank = item.rank;
        card.style.setProperty("--order", index);
        const sourceSlot = document.createElement("div");
        sourceSlot.className = "wish-source-slot";
        card.append(sourceSlot);
        grid.append(card);
        let slot;
        try {
          const starImages = await Promise.all(Array.from({ length: item.rank }, () => art.image(starPointer)));
          if (closed || generation !== token) return;
          slot = await mountResultSlot(
            sourceSlot,
            ui,
            assets,
            qualityInputs,
            canvasInputs,
            item,
            itemMaterial,
            maskInputs,
            background,
            { stars: starImages, font: fontResponse, uiSha256: uiRecord.sha256 }
          );
        } catch (error) {
          if (!closed && generation === token) throw error;
          return;
        }
        if (closed || generation !== token) {
          slot.destroy();
          return;
        }
        slots.push(slot);
        card.disabled = false;
        card.addEventListener("click", () => reveal(index, true).catch(showError));
      }
      if (!closed && generation === token && returnToIndex !== void 0) {
        grid.children[returnToIndex]?.focus();
      }
    }
    async function reveal(index, fromSummary = false) {
      audio.stop();
      const token = ++generation;
      clearSlots();
      clearPoster();
      summaryOrigin = fromSummary ? index : void 0;
      state.phase = "reveal";
      state.index = index;
      document.body.dataset.wishPhase = "reveal";
      progress.textContent = `${index + 1} / ${state.results.length}`;
      skip.hidden = fromSummary;
      close.hidden = true;
      next.hidden = false;
      next.textContent = fromSummary ? "返回结果" : index + 1 === state.results.length ? "查看结果" : "下一件";
      const item = state.results[index];
      const poster = document.createElement("div");
      poster.className = "wish-source-poster";
      poster.dataset.rank = item.rank;
      content.replaceChildren(poster);
      next.disabled = true;
      let view;
      try {
        view = await mountResultPoster(poster, ui, assets, item, {
          setup: setupInputs,
          canvas: canvasInputs,
          mask: maskInputs,
          aspect: aspectInputs,
          font: fontResponse,
          uiSha256: uiRecord.sha256,
          material: itemMaterial,
          equipStyles: catalog.equipStyles
        });
      } catch (error) {
        if (!closed && token === generation) throw error;
        return;
      }
      if (closed || token !== generation) {
        view.destroy();
        return;
      }
      posterView = view;
      next.disabled = false;
      next.onclick = () => (fromSummary ? summary(index) : index + 1 === state.results.length ? summary() : reveal(index + 1)).catch(showError);
      if (fromSummary || document.activeElement === document.body) next.focus();
    }
    async function begin(drawTotal = 10) {
      if (!state.ready || !["ready", "summary"].includes(state.phase)) return;
      const { total, gold, purple, valid } = homeView.readCounts(drawTotal);
      if (!valid) return;
      const unlock = audio.unlock().catch((error) => {
        audio.state.error = error.message;
      });
      const ranks = [...Array(gold).fill(5), ...Array(purple).fill(4), ...Array(total - gold - purple).fill(3)];
      state.results = ranks.map((rank) => ({ ...pick(catalog.items.filter((item) => item.rank === rank)) }));
      state.phase = "transition";
      state.index = 0;
      const token = ++generation;
      const isCurrentDraw = () => !closed && token === generation && ["transition", "cutscene"].includes(state.phase);
      state.startedAt = performance.now();
      state.error = null;
      host.hidden = true;
      document.body.dataset.wishPhase = "transition";
      content.replaceChildren();
      progress.textContent = "祈愿";
      skip.hidden = false;
      next.hidden = true;
      close.hidden = true;
      for (let i = 0; i < 300 && isCurrentDraw() && !globalThis.stellarPreview?.status.ready; i++) {
        await new Promise(requestAnimationFrame);
      }
      if (!isCurrentDraw()) return;
      const preview = globalThis.stellarPreview;
      if (!preview?.status.ready) throw new Error("原演出画布未就绪");
      preview.setResults(ranks);
      await preview.seek(0);
      if (!isCurrentDraw()) return;
      preview.play();
      unlock.then(() => {
        if (isCurrentDraw()) {
          return audio.play(preview.status.audioSchedule ?? [], () => preview.status.time);
        }
      }).catch((error) => {
        audio.state.error = error.message;
      });
      await homeView.leave((report, time) => {
        state.transition = { time, report };
      });
      if (!isCurrentDraw()) return;
      state.phase = "cutscene";
      document.body.dataset.wishPhase = "cutscene";
      host.hidden = false;
      async function tick() {
        if (!isCurrentDraw()) return;
        if (preview.status.errors.length) {
          audio.stop();
          showError(new Error(preview.status.errors.at(-1)));
          return;
        }
        if (preview.status.time >= preview.duration()) {
          try {
            await preview.seek(preview.duration());
          } catch (error) {
            if (isCurrentDraw()) {
              preview.pause();
              audio.stop();
              showError(error);
            }
            return;
          }
          if (!isCurrentDraw()) return;
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          if (!isCurrentDraw()) return;
          preview.pause();
          await reveal(0).catch(showError);
        } else requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    }
    skip.onclick = () => {
      stellarPreview?.pause();
      (state.phase === "cutscene" ? reveal(0) : summary(summaryOrigin)).catch(showError);
    };
    close.onclick = reset;
    document.addEventListener("keydown", (event) => {
      if (host.hidden || event.repeat) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (state.phase === "summary") reset();
        else skip.click();
      } else if ((event.key === " " || event.key === "Enter") && state.phase === "reveal" && !event.target?.closest?.("button, a[href], input, select, textarea")) {
        event.preventDefault();
        next.click();
      }
    });
    document.querySelector("#wish-loading").remove();
    document.body.dataset.wishPhase = "ready";
    homeView.enter().catch(showError);
    state.initialization = "cutscene-resources";
    await playbackReady;
    if (!globalThis.stellarPreview?.status.ready) throw new Error(globalThis.stellarPreview?.status.errors.at(-1) ?? "演出资源载入失败");
    state.initialization = "complete";
    state.ready = true;
    state.phase = "ready";
    homeView.ready();
    globalThis.stellarWish.start = begin;
    globalThis.stellarWish.skip = () => skip.click();
    globalThis.stellarWish.next = () => next.click();
    globalThis.stellarWish.reset = reset;
    globalThis.stellarWish.catalog = catalog.items;
    document.body.dataset.wishPhase = "ready";
    const cleanup = () => {
      closed = true;
      generation++;
      clearPoster();
      clearSlots();
      homeView.destroy();
      audio.destroy();
      itemMaterial.destroy();
      art.destroy();
      host.remove();
    };
    window.addEventListener("pagehide", cleanup, { once: true });
    if (import.meta.hot) import.meta.hot.dispose(cleanup);
  } catch (error) {
    state.error = error.message;
    state.phase = "error";
    (document.querySelector("#wish-loading") ?? document.body.appendChild(Object.assign(document.createElement("div"), { id: "wish-loading" }))).textContent = "载入失败：" + error.message;
  }
}
export {
  startWishFlow
};
