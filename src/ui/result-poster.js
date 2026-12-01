import { createSourceUi } from "./renderer.js";
import { selectSourceControllerLayers } from "./motion.js";
function sourceLayerClips(ui, panel, animations, rank, element) {
  const root = Object.values(panel.nodes).find((node) => node.pointer === panel.rootNode);
  const animator = root.widgets.find((w) => w.class === "Animator");
  const controller = ui.assets.animators[animator.controller];
  const selection = selectSourceControllerLayers(controller, animations, root.pointer, {
    intParameters: new Map([["Quality", rank]]),
    triggerParameters: new Set(["Element_" + element])
  });
  if (!selection.layers.length) throw new Error("原Poster没有可播放片段");
  return selection;
}
async function mountResultPoster(container, ui, assets, item, inputs) {
  const source = ui.panels.find((p) => p.root.endsWith("/GachaSettlement_Poster"));
  const panel = structuredClone(source);
  const nodes = new Map(Object.values(panel.nodes).map((n) => [n.pointer, n]));
  const path = (node) => {
    const names = [];
    for (let current = node; current && current.pointer !== panel.rootNode; current = nodes.get(current.father)) names.push(current.name);
    return names.reverse().join("/");
  };
  const byPath = new Map([...nodes.values()].map((n) => [path(n), n]));
  byPath.get("Pic_Character").active = item.kind === "avatar";
  byPath.get("Pic_Weapon").active = item.kind === "weapon";
  const imageNode = byPath.get(item.kind === "avatar" ? "Pic_Character/Image" : "Pic_Weapon/Image");
  const images = imageNode?.widgets.filter((w) => w.class === "Image");
  if (images?.length !== 1) throw new Error("原Poster图片绑定不唯一");
  images[0].fields.m_Sprite = item.art;
  images[0].sprite = item.art;
  let weaponStyle = null;
  if (item.kind === "weapon") {
    const packet = inputs.equipStyles;
    weaponStyle = packet?.styles?.[item.weaponType];
    if (packet?.format !== "stellar-draw/equip-styles/1" || packet.source?.allSourceBytesRoundtripped !== true || !weaponStyle || assets.sprites[weaponStyle.gachaBgIcon]?.name !== weaponStyle.sourceBackgroundName || assets.sprites[weaponStyle.gachaIcon]?.name !== weaponStyle.sourceIconName) {
      throw new Error("原武器背景与类型图标绑定缺失：" + item.weaponType);
    }
    const background = byPath.get("Pic_Weapon/ImgWeaponBg")?.widgets.filter((w) => w.class === "Image");
    if (background?.length !== 1) throw new Error("原Poster武器背景Image不唯一");
    background[0].fields.m_Sprite = weaponStyle.gachaBgIcon;
    background[0].sprite = weaponStyle.gachaBgIcon;
  }
  const elementClips = Object.values(ui.assets.clips).filter((clip) => clip.name.endsWith("_Element_" + item.element) && clip.sourceAnimatorRoots?.some((owner) => owner.panelRoot.endsWith("/GachaItemSlotV2")) && clip.pptrCurveMapping?.length === 1);
  const elementSprites = [...new Set(elementClips.map((clip) => clip.pptrCurveMapping[0]))];
  const maskBindings = {};
  const icon = byPath.get("UpLayout/Content/Bg/Element/Icon");
  if (!icon) throw new Error("原Poster元素Icon节点缺失");
  if (weaponStyle || elementSprites.length === 1 && elementSprites[0]) {
    const masks = icon.widgets.filter((w) => w.class === "SmoothMask");
    if (masks.length !== 1) throw new Error("原元素Icon蒙版不唯一");
    maskBindings[masks[0].pointer] = {
      sprite: weaponStyle?.gachaIcon ?? elementSprites[0],
      scope: weaponStyle ? "original EquipLevelUpEffectStyle.gachaIcon and Poster callback element-mask target" : "source item element foreign-key join and original Slot element clip PPtr"
    };
  } else {
    icon.active = false;
  }
  const starInput = inputs.setup;
  const sourceScript = Object.values(panel.nodes).flatMap((n) => n.widgets ?? []).find((w) => w.pointer === starInput.poster.cab + ":" + starInput.source);
  const starCase = starInput.cases[String(item.rank)];
  const exe = Object.entries(starInput.identity?.client ?? {}).filter(([path2]) => /\.exe$/i.test(path2));
  if (!sourceScript || sourceScript.sourceSha256 !== starInput.poster.rawSha256 || !starCase?.proof.passesMatched || exe.length !== 1 || exe[0][1] !== ui.generator.inputs.clientPanelsManifest.client.exeSha256) {
    throw new Error("原Poster.ShowStar与此源脚本身份不符");
  }
  for (const entry of starInput.poster.starArray.elements) {
    const candidates = [...nodes.values()].filter((n) => n.gameObject === starInput.poster.cab + ":" + entry.pathId);
    if (candidates.length !== 1 || typeof starCase.activeStars[entry.name] !== "boolean") throw new Error("原ShowStar目标不是唯一源GO");
    candidates[0].active = starCase.activeStars[entry.name];
  }
  const nameNode = [...nodes.values()].filter((n) => n.name === "TxtName");
  if (nameNode.length !== 1) throw new Error("原Poster名字节点不唯一");
  const text = nameNode[0].widgets.filter((w) => w.class === "Text");
  if (text.length !== 1) throw new Error("原Poster名字Text不唯一");
  const settlement = ui.panels.find((p) => p.root.endsWith("/InLevelGachaSettlementPage"));
  const parent = inputs.canvas.pageBindings[settlement.root];
  const view = await createSourceUi(container, { ...ui, panels: [panel], assets: { ...ui.assets, ...assets } }, {
    previewSize: parent.referenceResolution,
    originalMaterial: inputs.material,
    maskInputs: inputs.mask,
    aspectInputs: inputs.aspect,
    fontInputs: inputs.font,
    uiSha256: inputs.uiSha256,
    fontState: "persisted-source-state",
    inheritedCanvas: {
      referencePixelsPerUnit: parent.referencePixelsPerUnit,
      pixelPerfect: parent.pixelPerfect,
      scope: ""
    },
    textValues: { [text[0].pointer]: item.name },
    wrapTextPointers: [text[0].pointer],
    layoutMetrics: "browser-source-font",
    deferMaskUntilMotion: true,
    maskBindings
  });
  await view.showPanel(0);
  if (weaponStyle) view.report.weaponStyle = {
    weaponType: item.weaponType,
    sourceWeaponType: weaponStyle.weaponType,
    backgroundSprite: weaponStyle.gachaBgIcon,
    iconSprite: weaponStyle.gachaIcon,
    source: inputs.equipStyles.source
  };
  const selection = sourceLayerClips(ui, panel, view.animations, item.rank, item.element ?? "None");
  const layers = selection.layers;
  const base = layers[0];
  let stopped = false, frame = 0, busy = false, resizePending = false;
  async function sample(time) {
    const value = await view.sampleAnimationLayers(layers.map((layer) => ({
      id: layer.id,
      time: layer.start + Math.min(layer.stop - layer.start, Math.max(0, time * layer.speed))
    })));
    view.report.posterPlayback = {
      time,
      sourceLayers: layers.map((l) => ({ layer: l.layer, state: l.sourceState, clip: l.clipId })),
      triggerParameters: {
        boundInts: { Quality: item.rank },
        boundTriggers: ["Element_" + (item.element ?? "None")],
        unbound: selection.unboundTriggers
      },
      scope: ""
    };
    return value;
  }
  await sample(0);
  const started = performance.now(), duration = (base.stop - base.start) / base.speed;
  let sampledTime = 0;
  function enqueue() {
    if (!stopped && !busy && !frame) frame = requestAnimationFrame(tick);
  }
  async function tick() {
    frame = 0;
    if (stopped || busy) return;
    busy = true;
    try {
      if (resizePending) {
        resizePending = false;
        await view.resize();
      }
      sampledTime = Math.min(duration, (performance.now() - started) / 1e3);
      await sample(sampledTime);
    } catch (error) {
      view.report.gaps.push({ component: "Poster playback", reason: error.message });
      stopped = true;
    } finally {
      busy = false;
    }
    if (!stopped && (resizePending || sampledTime < duration)) enqueue();
  }
  enqueue();
  const resize = new ResizeObserver(() => {
    resizePending = true;
    enqueue();
  });
  resize.observe(container);
  const destroy = view.destroy;
  view.destroy = () => {
    stopped = true;
    cancelAnimationFrame(frame);
    resize.disconnect();
    destroy();
  };
  return view;
}
export {
  mountResultPoster
};
