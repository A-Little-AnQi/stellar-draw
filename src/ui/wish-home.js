import { fetchAsset } from "../assets.js";
import { createSourceUi } from "./renderer.js";
import { platformForPanel } from "./platform.js";
import { selectSourceControllerLayers } from "./motion.js";
import { mountWishBackground } from "../rendering/wish-background.js";
import { defaultCounts, validCounts } from "../app/draw.js";
function compose(ui, source, supplement, fontInput, labels = {}, activeObjects = null, layout = null) {
  const panel = structuredClone(source), textValues = {}, wrapTextPointers = [], fonts = structuredClone(fontInput);
  const nodes = new Map(Object.values(panel.nodes).map((n) => [n.pointer, n]));
  for (const n of nodes.values()) if (activeObjects?.has(n.gameObject)) n.active = activeObjects.get(n.gameObject);
  if (layout) for (const record of layout.records) {
    const owner = nodes.get(record.sourceNode), widget = owner?.widgets?.find((w) => w.pointer === record.source);
    if (widget?.class !== "MonoLayoutAdaptor" || widget.sourceSha256 !== record.sourceSha256) throw new Error("平台布局与原组件身份不符");
    for (const event of record.events) {
      const node = nodes.get(event.target);
      if (!node) throw new Error("平台布局写入越出原页面");
      if (event.operation === "active" && typeof event.value === "boolean") node.active = event.value;
      else if (["anchoredPosition", "sizeDelta", "localScale"].includes(event.operation) && Array.isArray(event.value) && event.value.length === (event.operation === "localScale" ? 3 : 2) && event.value.every(Number.isFinite)) node[event.operation] = [...event.value];
      else throw new Error("平台布局包含未识别的属性写入");
    }
  }
  const originalWidgets = new Map(ui.panels.flatMap((p) => Object.values(p.nodes)).flatMap((n) => n.widgets ?? []).map((w) => [w.pointer, w]));
  const selectors = Object.values(fontInput.texts).filter((t) => t.fontResolution).map((t) => ({
    record: t,
    fields: originalWidgets.get(t.fontResolution.sourceCompanionPointer)?.fields
  }));
  function attach(template, parent, prefix) {
    const remap = new Map();
    for (const n of Object.values(template.nodes)) {
      remap.set(n.pointer, `${prefix}/${n.pointer}`);
      remap.set(n.gameObject, `${prefix}/${n.gameObject}`);
      for (const w of n.widgets ?? []) remap.set(w.pointer, `${prefix}/${w.pointer}`);
    }
    function bind(value) {
      if (typeof value === "string") return remap.get(value) ?? value;
      if (Array.isArray(value)) return value.map(bind);
      if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, bind(v)]));
      return value;
    }
    for (const original of Object.values(template.nodes)) {
      const n = bind(original);
      n.sourcePointer = original.pointer;
      n.sourcePanel = template.root;
      for (let i = 0; i < (n.widgets?.length ?? 0); i++) n.widgets[i].sourcePointer = original.widgets[i].pointer;
      n.children = n.children.filter((p) => [...remap.values()].includes(p));
      nodes.set(n.pointer, n);
    }
    const root = nodes.get(remap.get(template.rootNode));
    root.father = parent.pointer;
    parent.children.push(root.pointer);
    return root;
  }
  function path(root, relative) {
    let n = root;
    for (const part of relative.split("/")) n = n?.children.map((p) => nodes.get(p)).find((c) => c?.name === part);
    return n;
  }
  function expand(node, depth = 0) {
    if (depth > 48) throw new Error("UI prefab nesting exceeds its source closure");
    for (const w of node.widgets ?? []) {
      if (w.class !== "MonoUIContainer") continue;
      const b = supplement.bindings[w.sourcePointer ?? w.pointer];
      if (!b?.prefab) continue;
      const template = supplement.templates[b.prefab];
      if (!template) throw new Error(`Missing UI prefab: ${b.prefab}`);
      const root = attach(template, node, node.pointer);
      for (const [key, value] of Object.entries(b.text)) {
        const text = path(root, key)?.widgets?.find((w2) => w2.class === "Text");
        if (text) textValues[text.pointer] = value;
      }
      for (const [key, value] of Object.entries(b.icons)) {
        const image = path(root, key)?.widgets?.find((w2) => w2.class === "Image");
        if (image) image.fields.m_Sprite = value;
      }
    }
    for (const p of node.children) if (nodes.has(p)) expand(nodes.get(p), depth + 1);
  }
  if (source.root.endsWith("/InLevelGachaPage")) {
    const slot = [...nodes.values()].find((n) => n.name === "GachaShowPanel");
    attach(ui.panels.find((p) => p.root.endsWith("/GachaShowPanel_A016")), slot, slot.pointer);
    const scroll = [...nodes.values()].find((n) => n.name === "Tab_Scroll");
    const content = [...nodes.values()].find((n) => {
      if (n.name !== "Content") return false;
      for (let p = n; p; p = nodes.get(p.father)) if (p === scroll) return true;
      return false;
    });
    if (!content || !supplement.tabPrefab) throw new Error("Original pool tab container missing");
    for (const [index, banner] of ui.panels.filter((p) => p.root.includes("/GachaShowPanel_")).entries()) {
      const root = attach(supplement.templates[supplement.tabPrefab], content, `${content.pointer}/tab-${index}`);
      const icon = Object.entries(ui.assets.sprites).find(([, s]) => s.name === "UI_Tab_" + banner.root.split("/").at(-1));
      if (!icon) throw new Error("Original pool tab sprite missing: " + banner.root);
      for (const n of nodes.values()) {
        let p = n;
        while (p && p !== root) p = nodes.get(p.father);
        if (!p) continue;
        if (n.name === "ImgAvatar") n.widgets.find((w) => w.class === "Image").fields.m_Sprite = icon[0];
        if (n.name === "Light" && index === 0) n.widgets.find((w) => w.class === "CanvasGroup").alpha = 1;
      }
      root.selectedPool = index === 0;
    }
  }
  expand(nodes.get(panel.rootNode));
  if (source.root.endsWith("/InLevelGachaPage")) {
    const backgroundMasks = [...nodes.values()].filter((n) => n.name === "Mask" && nodes.get(n.father)?.name === "BG" && nodes.get(nodes.get(n.father)?.father)?.name === "GrpBg");
    if (backgroundMasks.length !== 1) throw new Error("原首页整页遮罩源控件无法唯一定位");
    backgroundMasks[0].active = false;
    for (const n of nodes.values()) {
      if (["ImgBarLeft", "ImgBarTop_Fill"].includes(n.name)) n.active = false;
      for (const w of n.widgets ?? []) if (w.class === "Text") {
        if (w.fields.m_Text === "Title") textValues[w.pointer] = "祈愿";
        if (w.fields.m_Text === "Gacha Type Name") textValues[w.pointer] = "初行者祈愿";
      }
    }
  }
  if (source.root.endsWith("/InLevelGachaPage")) {
    const draws = [...nodes.values()].filter((n) => ["BtnOnce", "BtnTenTimes"].includes(n.name));
    for (const n of nodes.values()) {
      if (n.name !== "ImgIcon") continue;
      let p = n;
      while (p && !draws.includes(p)) p = nodes.get(p.father);
      if (p) n.widgets.find((w) => w.class === "Image").fields.m_Sprite = supplement.wishCostIcon;
    }
  }
  for (const [name, changes] of Object.entries(labels)) {
    const root = [...nodes.values()].find((n) => n.name === name);
    if (!root) continue;
    for (const n of nodes.values()) {
      let p = n;
      while (p && p !== root) p = nodes.get(p.father);
      if (!p) continue;
      for (const w of n.widgets ?? []) if (w.class === "Text" && changes[n.name] !== void 0) textValues[w.pointer] = changes[n.name];
    }
  }
  for (const n of nodes.values()) for (const w of n.widgets ?? []) {
    if (w.class !== "Text") continue;
    const original = fontInput.texts[w.sourcePointer ?? w.pointer];
    const companion = n.widgets.find((w2) => w2.class === "MihoyoText");
    const selector = selectors.find((s) => JSON.stringify(s.fields) === JSON.stringify(companion?.fields));
    if (!original && !selector) throw new Error(`Missing original font selector: ${n.name}`);
    const record = structuredClone(original ?? selector.record);
    record.nodePointer = n.pointer;
    record.fontPointer = w.fields.m_FontData.m_Font;
    record.sourceFontData = structuredClone(w.fields.m_FontData);
    record.text = w.fields.m_Text;
    if (companion) {
      record.fontResolution.sourceCompanionPointer = companion.pointer;
      record.fontResolution.sourceCompanionSha256 = companion.sourceSha256;
    }
    fonts.texts[w.pointer] = record;
    if (source.root.endsWith("/InLevelGachaPage") && n.name === "TxtDesc" && n.sourcePanel?.endsWith("/GachaShowPanel_A016")) {
      textValues[w.pointer] = w.fields.m_Text;
      wrapTextPointers.push(w.pointer);
    }
  }
  panel.nodes = Object.fromEntries(nodes);
  const clips = structuredClone(ui.assets.clips);
  function hash(value) {
    let crc = 4294967295;
    for (const byte of new TextEncoder().encode(value)) {
      crc ^= byte;
      for (let i = 0; i < 8; i++) crc = crc >>> 1 ^ (crc & 1 ? 3988292384 : 0);
    }
    return (crc ^ 4294967295) >>> 0;
  }
  for (const root of nodes.values()) for (const animator of root.widgets ?? []) {
    if (animator.class !== "Animator") continue;
    const controller = ui.assets.animators[animator.controller];
    if (!controller) continue;
    for (const clipRef of controller.clipRefs) {
      const clip = clips[clipRef];
      if (!clip) throw new Error("Original animator clip missing");
      clip.sourceAnimatorRoots ??= [];
      if (!clip.sourceAnimatorRoots.some((o) => o.panelRoot === panel.root && o.animatorRoot === root.pointer)) {
        clip.sourceAnimatorRoots.push({ panelRoot: panel.root, animatorRoot: root.pointer, nodeName: root.name, animator: animator.pointer, controller: animator.controller });
      }
      for (const node of nodes.values()) {
        const parts = [];
        let parent = node;
        while (parent && parent !== root) {
          parts.unshift(parent.name);
          parent = nodes.get(parent.father);
        }
        if (!parent) continue;
        const path2 = parts.join("/");
        for (const binding of clip.bindings) if (binding.path === hash(path2)) {
          binding.sourcePaths ??= [];
          if (!binding.sourcePaths.some((p) => p.panelRoot === panel.root && p.animatorRoot === root.pointer && p.node === node.pointer)) {
            binding.sourcePaths.push({ panelRoot: panel.root, animatorRoot: root.pointer, animator: animator.pointer, controller: animator.controller, node: node.pointer, path: path2, nodeName: root.name });
          }
        }
      }
    }
  }
  return { panel, fonts, textValues, wrapTextPointers, assets: { ...ui.assets, clips } };
}
async function mountWishHome({ ui, uiSha256, containers, fontInputs, canvasInputs, platformInputs, maskInputs, aspectInputs, originalMaterial, onDraw }) {
  if (containers.sourceUiSha256 !== uiSha256) throw new Error("Container/UI identity mismatch");
  const response = await fetchAsset("/data/home-ui-layout-native.json");
  if (!response.ok) throw new Error("原生首页平台布局缺失");
  const layout = await response.json();
  if (layout.format !== "stellar-draw/native-ui-layout/1" || !layout.completed || !layout.nativeCheckpointPassesMatched || !layout.ownedWorkersTerminated || layout.sourceUiSha256 !== uiSha256 || layout.clientSha256 !== platformInputs.clientExeSha256 || layout.mode !== platformInputs.hostCase.mode || layout.records.length !== 2 || layout.records.some((record) => !["UnityEngine.Vector2", "UnityEngine.Vector3"].every((type) => record.staticInitializers?.some((p) => p.type === type && p.instructions > 0 && /^[a-f0-9]{64}$/.test(p.traceSha256))) || record.localPlatformArithmetic?.localJoystick !== 0)) throw new Error("原生首页平台布局与当前客户端不符");
  ui = { ...ui, assets: { ...ui.assets, sprites: { ...ui.assets.sprites, ...containers.assets?.sprites }, textures: { ...ui.assets.textures, ...containers.assets?.textures } } };
  const home = document.createElement("section");
  home.id = "wish-home";
  home.setAttribute("aria-label", "祈愿");
  document.querySelector("main").prepend(home);
  const source = ui.panels.find((p) => p.root.endsWith("/InLevelGachaPage"));
  const binding = canvasInputs.pageBindings[source.root];
  const options = {
    previewSize: binding.referenceResolution,
    uiSha256,
    originalMaterial,
    maskInputs,
    aspectInputs,
    canvasInputs,
    fontState: "persisted-source-state",
    layoutMetrics: "browser-source-font",
    inheritedCanvas: {
      referencePixelsPerUnit: binding.referencePixelsPerUnit,
      pixelPerfect: binding.pixelPerfect,
      sourceScalerParameters: binding.sourceScalerParameters
    }
  };
  const platform = platformForPanel(platformInputs, ui, uiSha256, source, platformInputs.hostCase.id);
  const prepared = compose(ui, source, containers, fontInputs, {
    BtnOnce: { Text: "祈愿1次", TxtNum: "×1" },
    BtnTenTimes: { Text: "祈愿10次", TxtNum: "×10" },
    Label: { Label: "祈愿" },
    TxtTabName: { TxtTabName: "初行者祈愿" },
    BtnNotice: { Text: "详情" },
    BtnHistory: { Text: "历史记录" },
    BtnExchange: { Text: "结果配置" }
  }, platform.objects, layout);
  const view = await createSourceUi(home, { ...ui, assets: prepared.assets, panels: [prepared.panel] }, { ...options, fontInputs: prepared.fonts, textValues: prepared.textValues, wrapTextPointers: prepared.wrapTextPointers, truncateTextPointers: prepared.wrapTextPointers });
  await view.showPanel(0);
  view.report.platformLayout = {
    source: layout.format,
    records: layout.records.length,
    propertyWrites: layout.records.reduce((count, record) => count + record.events.length, 0),
    mode: layout.mode
  };
  const sky = await mountWishBackground(home);
  function nodeIn(host, name) {
    return [...host.querySelectorAll("[data-source-name]")].find((n) => n.dataset.sourceName === name);
  }
  function hit(host, name, label, action) {
    const node = nodeIn(host, name);
    if (!node) throw new Error(`Original UI control missing: ${name}`);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "wish-source-hit";
    button.setAttribute("aria-label", label);
    button.onclick = action;
    node.append(button);
    return button;
  }
  let transitioning = false;
  const once = hit(home, "BtnOnce", "祈愿1次", () => onDraw(1));
  once.id = "wish-once";
  const ten = hit(home, "BtnTenTimes", "祈愿10次", () => onDraw(10));
  ten.id = "wish-ten";
  once.disabled = ten.disabled = true;
  const key = "stellar-draw:counts:v1";
  let counts = structuredClone(defaultCounts);
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    for (const total of [1, 10]) if (validCounts(total, ...saved?.[total] ?? [])) counts[total] = saved[total];
  } catch {
  }
  const dialog = document.createElement("dialog");
  dialog.id = "wish-config";
  dialog.setAttribute("aria-label", "结果配置");
  const shell = document.createElement("div");
  shell.className = "wish-config-source";
  dialog.append(shell);
  document.body.append(dialog);
  const prompt = compose(ui, ui.panels.find((p) => p.root.endsWith("/GachaWishPromptDialog")), containers, fontInputs, {
    Title: { Text: "结果配置" },
    BtnContinue: { Text: "取消" },
    BtnGoto: { Text: "确定" },
    TxtDesc: { TxtDesc: "" }
  });
  for (const n of Object.values(prompt.panel.nodes)) if (["Image", "Icon", "Line", "ActionButton_PS"].includes(n.name)) n.active = false;
  const dialogView = await createSourceUi(shell, { ...ui, assets: prompt.assets, panels: [prompt.panel] }, { ...options, fontInputs: prompt.fonts, textValues: prompt.textValues });
  dialog.show();
  dialog.style.visibility = "hidden";
  await dialogView.showPanel(0);
  dialog.close();
  dialog.style.visibility = "";
  const form = document.createElement("form");
  form.id = "wish-counts";
  form.innerHTML = "<fieldset><legend>单抽</legend><label>五星<input name=\"singleGold\" type=\"number\" min=\"0\" max=\"1\" required></label><label>四星<input name=\"singlePurple\" type=\"number\" min=\"0\" max=\"1\" required></label><output></output></fieldset><fieldset><legend>十连</legend><label>五星<input name=\"tenGold\" type=\"number\" min=\"0\" max=\"10\" required></label><label>四星<input name=\"tenPurple\" type=\"number\" min=\"0\" max=\"10\" required></label><output></output></fieldset>";
  nodeIn(shell, "TxtDesc").replaceChildren();
  nodeIn(shell, "Content").append(form);
  let origin, closing = false;
  async function closeDialog() {
    if (closing) return;
    closing = true;
    await runLayers(dialogView, dialogState(true));
    dialog.close();
    origin?.focus({ preventScroll: true });
    closing = false;
  }
  hit(shell, "BtnContinue", "取消", closeDialog);
  const confirm = hit(shell, "BtnGoto", "确定", () => {
    if (!validate()) return;
    counts = { 1: [...form.querySelectorAll("fieldset")[0].querySelectorAll("input")].map((i) => Number(i.value)), 10: [...form.querySelectorAll("fieldset")[1].querySelectorAll("input")].map((i) => Number(i.value)) };
    try {
      localStorage.setItem(key, JSON.stringify(counts));
    } catch {
    }
    closeDialog();
  });
  hit(shell, "BtnClose", "关闭结果配置", closeDialog);
  function validate() {
    let valid = true;
    [...form.querySelectorAll("fieldset")].forEach((field, index) => {
      const total = [1, 10][index], inputs = [...field.querySelectorAll("input")];
      const values = inputs.map((i) => i.value === "" ? NaN : Number(i.value));
      const ok = validCounts(total, ...values);
      valid &&= ok;
      field.querySelector("output").textContent = ok ? `三星 ${total - values[0] - values[1]}` : `数量之和需在 0–${total} 之间`;
      field.querySelector("output").classList.toggle("error", !ok);
      inputs.forEach((i) => i.setAttribute("aria-invalid", String(!ok)));
    });
    confirm.disabled = !valid;
    return valid;
  }
  form.addEventListener("input", validate);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    confirm.click();
  });
  const config = hit(home, "BtnExchange", "结果配置", () => {
    origin = config;
    [...form.querySelectorAll("fieldset")].forEach((field, index) => [...field.querySelectorAll("input")].forEach((input, i) => {
      input.value = counts[[1, 10][index]][i];
    }));
    validate();
    dialog.showModal();
    dialogView.resize();
    runLayers(dialogView, dialogState(false));
    form.querySelector("input").focus({ preventScroll: true });
  });
  dialog.addEventListener("cancel", (e) => {
    e.preventDefault();
    closeDialog();
  });
  dialog.addEventListener("click", (e) => {
    if (e.target !== dialog) return;
    const box = nodeIn(shell, "Dialog").getBoundingClientRect();
    if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) closeDialog();
  });
  function states(renderer, prepared2, rootName, leaving) {
    const node = Object.values(prepared2.panel.nodes).find((n) => n.name === rootName);
    const animator = node.widgets.find((w) => w.class === "Animator");
    return selectSourceControllerLayers(
      prepared2.assets.animators[animator.controller],
      renderer.animations,
      node.pointer,
      { triggerParameters: new Set(leaving ? ["FadeOut"] : []) }
    ).layers;
  }
  const pageState = (leaving) => states(view, prepared, "GrpGacha", leaving);
  const dialogState = (leaving) => states(dialogView, prompt, "GachaWishPromptDialog", leaving);
  async function runLayers(renderer, layers, onFrame) {
    renderer.stopAnimation();
    const started = performance.now(), end = Math.max(...layers.map((l) => (l.stop - l.start) / l.speed));
    while (true) {
      const time = Math.min(end, (performance.now() - started) / 1e3);
      const report = await renderer.sampleAnimationLayers(layers.map((l) => ({ id: l.id, time: Math.min(l.stop, l.start + time * l.speed) })));
      onFrame?.(report, time);
      if (time === end) return report;
      await new Promise(requestAnimationFrame);
    }
  }
  await view.sampleAnimationLayers(pageState(false).map((l) => ({ id: l.id, time: l.stop })));
  for (const control of [once, ten, config]) {
    let feedback = function(name) {
      if (transitioning || control.disabled) return;
      const choice = view.animations.find((a) => roots.includes(a.animatorRoot) && a.name === name);
      if (choice) view.playAnimation(choice.id).catch((error) => {
        view.report.interactionError = error.message;
      });
    };
    const parent = control.parentElement;
    const roots = [...parent.querySelectorAll("[data-source-pointer]")].map((n) => n.dataset.sourcePointer);
    control.addEventListener("pointerenter", () => feedback("Highlighted"));
    control.addEventListener("pointerdown", () => feedback("Pressed"));
    control.addEventListener("pointerup", () => feedback("Highlighted"));
    control.addEventListener("pointerleave", () => feedback("Normal"));
  }
  const resize = new ResizeObserver(() => {
    view.resize();
    if (dialog.open) dialogView.resize();
  });
  resize.observe(home);
  return {
    report: view.report,
    dialogReport: dialogView.report,
    backgroundReport: sky.status,
    readCounts(total = 10) {
      const [gold, purple] = counts[total];
      return { total, gold, purple, valid: validCounts(total, gold, purple) };
    },
    ready() {
      once.disabled = ten.disabled = false;
    },
    async enter() {
      transitioning = true;
      const disabled = [once.disabled, ten.disabled, config.disabled];
      once.disabled = ten.disabled = config.disabled = true;
      try {
        await runLayers(view, pageState(false));
      } finally {
        [once.disabled, ten.disabled, config.disabled] = disabled;
        transitioning = false;
      }
    },
    async leave(onFrame) {
      transitioning = true;
      once.disabled = ten.disabled = config.disabled = true;
      try {
        return await runLayers(view, pageState(true), onFrame);
      } finally {
        once.disabled = ten.disabled = config.disabled = false;
      }
    },
    focus() {
      ten.focus({ preventScroll: true });
    },
    destroy() {
      resize.disconnect();
      sky.destroy();
      view.destroy();
      dialogView.destroy();
      home.remove();
      dialog.remove();
    }
  };
}
export {
  mountWishHome
};
