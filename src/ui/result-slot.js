import { fetchAsset } from "../assets.js";
import { createSourceUi } from "./renderer.js";
import { selectSourceControllerLayers } from "./motion.js";
let slotSetupCallers = null;
async function slotShowParameter(ui, rank) {
  if (!slotSetupCallers) {
    slotSetupCallers = fetchAsset("/data/slot-setup-callers.json").then((response) => {
      if (!response.ok) throw new Error("原Slot.SetupItem caller证明缺失");
      return response.json();
    }).catch((error) => {
      slotSetupCallers = null;
      throw error;
    });
  }
  const evidence = await slotSetupCallers;
  const exe = Object.entries(evidence.client ?? {}).filter(([path]) => /\.exe$/i.test(path));
  const packetExe = ui.generator?.inputs?.clientPanelsManifest?.client?.exeSha256;
  if (evidence.format !== "stellar-draw/slot-setup-callers/1" || exe.length !== 1 || exe[0][1] !== packetExe || !Array.isArray(evidence.callers) || !evidence.callers.length) {
    throw new Error("原Slot.SetupItem caller证明与当前客户端或UI输入不符");
  }
  const flags = new Set(evidence.callers.map((caller) => caller.branchFlag));
  if (flags.size !== 1 || typeof [...flags][0] !== "boolean") {
    throw new Error("原Slot.SetupItem caller的branchFlag不一致");
  }
  const branchFlag = [...flags][0];
  const cases = (evidence.cases ?? []).filter((entry) => entry.quality === rank && entry.branchFlag === branchFlag);
  if (cases.length !== 1 || cases[0].proof?.passesMatched !== true || typeof cases[0].selectedParameter !== "string") {
    throw new Error(`原Slot.SetupItem缺少品质${rank}且branchFlag=${branchFlag}的已回放选择分支`);
  }
  return cases[0].selectedParameter;
}
async function mountResultSlot(container, ui, assets, qualityInputs, canvasInputs, item, material, maskInputs, backdropImage, extras) {
  const template = ui.panels.find((p) => p.root.endsWith("/GachaItemSlotV2"));
  const settlement = ui.panels.find((p) => p.root.endsWith("/InLevelGachaSettlementPage"));
  if (!template || !settlement) throw new Error("原结果 prefab 缺失");
  const grid = Object.values(settlement.nodes).flatMap((node) => (node.widgets ?? []).filter((w) => w.class === "GridLayoutGroup" && w.fields?.m_Constraint === 2).map((w) => w.fields))[0];
  if (!grid) throw new Error("原结算 GridLayoutGroup 缺失");
  const [width, height] = grid.m_CellSize;
  const panel = structuredClone(template);
  const nodes = new Map(Object.values(panel.nodes).map((n) => [n.pointer, n]));
  const root = nodes.get(panel.rootNode);
  Object.assign(root, {
    anchorMin: [0, 1],
    anchorMax: [0, 1],
    sizeDelta: [width, height],
    anchoredPosition: [width * root.pivot[0], -height * (1 - root.pivot[1])]
  });
  function path(node) {
    const names = [];
    for (let current = node; current && current.pointer !== panel.rootNode; current = nodes.get(current.father)) names.push(current.name);
    return names.reverse().join("/");
  }
  const imageNode = [...nodes.values()].filter((n) => path(n) === "GachaItemSlot/Mask/Scale/Image");
  if (imageNode.length !== 1) throw new Error("原卡槽图片节点不唯一");
  const image = imageNode[0].widgets.filter((w) => w.class === "Image");
  if (image.length !== 1) throw new Error("原卡槽 Image 绑定不唯一");
  image[0].fields.m_Sprite = item.icon;
  image[0].sprite = item.icon;
  const nameNode = [...nodes.values()].find((n) => path(n) === "GachaItemSlot/TxtName");
  const nameText = nameNode?.widgets.find((w) => w.class === "Text");
  const starNode = [...nodes.values()].find((n) => path(n) === "GachaItemSlot/StarQuality");
  if (!nameText || !starNode) throw new Error("原卡槽名称或星级锚点缺失");
  nameNode.active = true;
  const newBadge = [...nodes.values()].find((n) => path(n) === "GachaItemSlot/Notice/New");
  if (newBadge) newBadge.active = item.isNew === true;
  if (item.kind !== "weapon" || item.weaponType !== "WEAPON_SWORD_ONE_HAND") {
    for (const node of nodes.values()) if (node.name === "IconWeapon") node.active = false;
  }
  const parent = canvasInputs?.pageBindings?.[settlement.root];
  if (parent?.actualPagePpuProven) panel.canvas = {
    referencePixelsPerUnit: parent.referencePixelsPerUnit,
    pixelPerfect: parent.pixelPerfect,
    scope: ""
  };
  const page = container.closest("#wish-flow"), card = container.closest(".wish-result-card");
  const resultGrid = container.closest(".wish-result-grid"), scaler = parent?.sourceScalerParameters;
  if (!page || !card || !resultGrid || !parent?.actualPagePpuProven || scaler?.m_UiScaleMode !== 1 || scaler.m_ScreenMatchMode !== 1 || JSON.stringify(scaler.m_ReferenceResolution) !== JSON.stringify(parent.referenceResolution) || grid.m_Constraint !== 2 || grid.m_ConstraintCount !== 1 || grid.m_StartAxis !== 0) {
    throw new Error("原结果卡缺少父Canvas Expand比例或单行Grid宿主");
  }
  let hostScale;
  const sizeHost = () => {
    const [referenceWidth, referenceHeight] = parent.referenceResolution;
    const scale = Math.min(page.clientWidth / referenceWidth, page.clientHeight / referenceHeight);
    if (!(scale > 0) || !Number.isFinite(scale)) throw new Error("原结果父Canvas没有可用视口");
    const cardScale = matchMedia("(max-width: 800px)").matches ? Math.max(scale, 0.75) : scale;
    Object.assign(card.style, {
      width: `${width * cardScale}px`,
      height: `${height * cardScale}px`,
      minWidth: "0",
      flex: "0 0 auto"
    });
    const [left, right, top, bottom] = grid.m_Padding;
    Object.assign(resultGrid.style, {
      width: "100%",
      maxWidth: "none",
      flexWrap: "nowrap",
      columnGap: `${grid.m_Spacing[0] * cardScale}px`,
      rowGap: `${grid.m_Spacing[1] * cardScale}px`,
      padding: `${top * cardScale}px ${right * cardScale}px ${bottom * cardScale}px ${left * cardScale}px`
    });
    hostScale = {
      viewport: [page.clientWidth, page.clientHeight],
      referenceResolution: parent.referenceResolution,
      sourceCanvas: settlement.root,
      scaler: parent.sourceScalerParameters,
      scale: cardScale,
      cell: [width, height],
      physicalCell: [width * cardScale, height * cardScale],
      spacing: grid.m_Spacing,
      padding: grid.m_Padding,
      scope: scale === cardScale ? "source Settlement Canvas Expand and source Grid cell" : "browser narrow viewport card scale with scrollable results"
    };
  };
  sizeHost();
  const packet = { ...ui, panels: [panel], assets: { ...ui.assets, ...assets } };
  const renderer = await createSourceUi(container, packet, {
    previewSize: [width, height],
    nativeQualityInputs: qualityInputs,
    originalMaterial: material,
    maskInputs,
    fontInputs: extras.font,
    uiSha256: extras.uiSha256,
    fontState: "persisted-source-state",
    layoutMetrics: "browser-source-font",
    textValues: { [nameText.pointer]: item.name },
    wrapTextPointers: [nameText.pointer]
  });
  Object.defineProperty(renderer.report, "resultCanvasScale", { enumerable: true, get: () => hostScale });
  await renderer.showPanel(0);
  await renderer.applyNativeQuality(String(item.rank));
  const showTrigger = await slotShowParameter(ui, item.rank);
  const animatorWidget = root.widgets.find((widget) => widget.class === "Animator");
  const controller = ui.assets.animators[animatorWidget.controller];
  const selection = selectSourceControllerLayers(controller, renderer.animations, root.pointer, {
    intParameters: new Map([["Quality", item.rank]]),
    triggerParameters: new Set([showTrigger, "Element_" + (item.element ?? "None")])
  });
  if (!selection.layers.length) throw new Error("原Slot没有可播放的Show分支片段");
  const layers = selection.layers;
  const base = layers.find((layer) => layer.sourceState.startsWith("Show")) ?? layers[0];
  const duration = (base.stop - base.start) / base.speed;
  let stopped = false, frame = 0, busy = false, finished = false;
  const started = performance.now();
  async function sample(time) {
    return renderer.sampleAnimationLayers(layers.map((layer) => ({
      id: layer.id,
      time: layer.start + Math.min(layer.stop - layer.start, Math.max(0, time * layer.speed))
    })));
  }
  function enqueue() {
    if (!stopped && !busy && !frame) frame = requestAnimationFrame(tick);
  }
  async function tick() {
    frame = 0;
    if (stopped || busy) return;
    busy = true;
    let transient = false;
    try {
      const time = Math.min(duration, (performance.now() - started) / 1e3);
      await sample(time);
      if (time >= duration) finished = true;
    } catch (error) {
      if (error.message === "原始 UI 面板已切换") transient = true;
      else {
        renderer.report.gaps.push({ component: "Slot show playback", reason: error.message });
        stopped = true;
      }
    } finally {
      busy = false;
    }
    if (!stopped && (!finished || transient)) enqueue();
  }
  enqueue();
  function bindBackdrop() {
    const stage = container.querySelector(".source-ui > .source-ui__node");
    const backdropWidth = backdropImage?.naturalWidth ?? backdropImage?.width;
    const backdropHeight = backdropImage?.naturalHeight ?? backdropImage?.height;
    if (!stage || !backdropWidth || !backdropHeight) return;
    stage.querySelector(":scope > [data-source-backdrop]")?.remove();
    const box = stage.getBoundingClientRect(), viewport = backdropImage.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return;
    const scale = Math.max(viewport.width / backdropWidth, viewport.height / backdropHeight);
    const x = viewport.x + (viewport.width - backdropWidth * scale) / 2;
    const y = viewport.y + (viewport.height - backdropHeight * scale) / 2;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.dataset.sourceBackdrop = "true";
    Object.assign(canvas.style, { position: "absolute", inset: "0", width: "100%", height: "100%", pointerEvents: "none" });
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = getComputedStyle(backdropImage.parentElement).backgroundColor;
    ctx.fillRect(0, 0, width, height);
    ctx.globalAlpha = Number(getComputedStyle(backdropImage).opacity);
    ctx.drawImage(
      backdropImage,
      (box.x - x) / scale,
      (box.y - y) / scale,
      box.width / scale,
      box.height / scale,
      0,
      0,
      width,
      height
    );
    stage.prepend(canvas);
    const starHost = [...container.querySelectorAll("[data-source-pointer]")].find((n) => n.dataset.sourcePointer === starNode.pointer);
    if (starHost) {
      starHost.replaceChildren();
      const row = document.createElement("div");
      Object.assign(row.style, { display: "flex", justifyContent: "center", alignItems: "center", width: "100%", height: "100%" });
      for (const image2 of extras.stars) {
        Object.assign(image2.style, { width: `${starNode.sizeDelta[1]}px`, height: "100%", objectFit: "contain" });
        row.append(image2);
      }
      starHost.append(row);
    }
  }
  bindBackdrop();
  renderer.report.itemBinding = {
    sourceSprite: item.icon,
    sourceItem: item.id,
    setupItemExecuted: false,
    originalMaterialProgramsExecuted: true,
    smoothMaskTextureTransported: renderer.report.masks?.some((mask) => mask.applied),
    nativeSmoothMaskParametersVerified: false,
    materialSourceShaderSha256: material.source.sourceShaderSha256,
    layout: "original SlotV2 RectTransforms driven by original Settlement grid cell"
  };
  renderer.report.itemBinding.nameNode = nameNode.pointer;
  renderer.report.itemBinding.starNode = starNode.pointer;
  renderer.report.itemBinding.starCount = extras.stars.length;
  renderer.report.itemBinding.inventoryNewStatus = typeof item.isNew === "boolean" ? item.isNew : "unknown; serialized New placeholder suppressed";
  renderer.report.itemBinding.starInstantiationScope = "host inserts original star sprites at the original StarQuality anchor; native star prefab setup remains unverified";
  renderer.report.itemBinding.showBranch = {
    trigger: showTrigger,
    state: base.sourceState,
    clip: base.clipId,
    rule: "both original direct SetupItem callers store branchFlag=1 at caller RSP+0x20 (callee frame base from the original prologue); the bounded stored-hash selection replay picks this parameter for the item quality",
    unboundTriggers: selection.unboundTriggers,
    hashEvidence: "data/slot-setup-callers.json caller stores and per-quality selection proofs; data/reveal-animator-hashes.json accepted=true, controllerComparison.allMatched=true; frontend binds by controller m_TOS parameter name with a crc32(name)===m_ID guard"
  };
  let pending = 0, disposed = false, resizeGeneration = 0;
  const observer = new ResizeObserver(() => {
    sizeHost();
    cancelAnimationFrame(pending);
    pending = requestAnimationFrame(() => {
      const token = ++resizeGeneration;
      renderer.report.resizing = true;
      if (!disposed) renderer.resize().then(() => {
        if (!disposed) bindBackdrop();
      }).catch((error) => {
        if (!disposed) renderer.report.gaps.push({ component: "Resize", reason: error.message });
      }).finally(() => {
        if (token === resizeGeneration) renderer.report.resizing = false;
      });
    });
  });
  observer.observe(container);
  observer.observe(page);
  const dispose = renderer.destroy;
  renderer.destroy = () => {
    disposed = true;
    stopped = true;
    cancelAnimationFrame(frame);
    cancelAnimationFrame(pending);
    observer.disconnect();
    dispose();
  };
  return renderer;
}
export {
  mountResultSlot
};
