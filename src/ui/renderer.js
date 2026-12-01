import "./renderer.css";
import { createUiTextureDecoder } from "./textures.js";
import { createSourceUiMotion, sourceUiAnimationOptions } from "./motion.js";
import { attachSourceGraphic, createSourceGraphicSlot, createSourceTextGraphicSlot } from "./graphic.js";
import { sourceGridLayout } from "./grid.js";
import { createSourceTextRenderer } from "./text.js";
import { applySourceTextEffects } from "./text-effects.js";
import { sourceLinearLayout } from "./linear.js";
import { canvasRuntimeForPanel } from "./canvas.js";
import { platformForPanel } from "./platform.js";
import { createSourceMaskRenderer } from "./mask.js";
import { sourceAspectPose } from "./aspect.js";
import { createSourceLayoutMetrics } from "./metrics.js";
const layoutClasses = new Set([
  "HorizontalLayoutGroup",
  "VerticalLayoutGroup",
  "GridLayoutGroup",
  "ContentSizeFitter"
]);
const nonVisualClasses = new Set([
  "CanvasRenderer",
  "CanvasGroup",
  "RectTransform",
  "LayoutElement",
  "MonoGachaPanel",
  "MihoyoText",
  "MonoLocalizedText"
]);
function finiteVector(value, length, label) {
  if (!Array.isArray(value) || value.length !== length || !value.every(Number.isFinite)) {
    throw new Error(`${label}: 原始向量不完整`);
  }
  return value;
}
function enabled(widget) {
  return widget.enabled !== false && ![0, false].includes(widget.header?.m_Enabled) && widget.m_Enabled !== 0 && widget.m_Enabled !== false;
}
function sourcePointer(pointer, panel) {
  if (pointer === null || pointer === void 0) return null;
  if (typeof pointer === "string") return pointer;
  const path = pointer.pathID ?? pointer.m_PathID;
  const file = pointer.fileID ?? pointer.m_FileID;
  if (path === 0 || path === "0") return null;
  if (typeof path !== "string" && !Number.isSafeInteger(path)) {
    throw new Error("PPtr.pathID 未按字符串保存，不能恢复原始对象身份");
  }
  if (!Number.isInteger(file) || file < 0) throw new Error("PPtr.fileID 缺失");
  const cab = file === 0 ? panel.cab : panel.externals?.[file - 1];
  if (!cab) throw new Error("原始 PPtr 缺少外部 CAB 映射");
  return `${cab}:${path}`;
}
function rectForNode(node, parentSize) {
  const min = finiteVector(node.anchorMin, 2, node.name);
  const max = finiteVector(node.anchorMax, 2, node.name);
  const delta = finiteVector(node.sizeDelta, 2, node.name);
  const pivot = finiteVector(node.pivot, 2, node.name);
  const position = finiteVector(node.anchoredPosition, 2, node.name);
  const size = parentSize.map((value, axis) => value * (max[axis] - min[axis]) + delta[axis]);
  if (size.some((value) => value < 0)) throw new Error("RectTransform 尺寸为负，父级布局未闭合");
  const offset = parentSize.map((value, axis) => value * (min[axis] + (max[axis] - min[axis]) * pivot[axis]) + position[axis] - size[axis] * pivot[axis]);
  return { size, left: offset[0], top: parentSize[1] - offset[1] - size[1] };
}
function applyNodeTransform(element, node, rect) {
  const scale = finiteVector(node.localScale, 3, node.name);
  const rotation = finiteVector(node.localRotation, 4, node.name);
  if (Math.abs(rotation[0]) > 1e-6 || Math.abs(rotation[1]) > 1e-6) {
    throw new Error("原始 UI 含三维旋转，尚缺 Canvas 相机投影");
  }
  const angle = -2 * Math.atan2(rotation[2], rotation[3]);
  Object.assign(element.style, {
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.size[0]}px`,
    height: `${rect.size[1]}px`,
    transformOrigin: `${node.pivot[0] * 100}% ${(1 - node.pivot[1]) * 100}%`,
    transform: angle === 0 && scale[0] === 1 && scale[1] === 1 ? "none" : `rotate(${angle}rad) scale(${scale[0]}, ${scale[1]})`
  });
}
function sourceFixedChildLayout(node, size, nodes, metricProvider = null, fitted = false) {
  const widgets = (node.widgets ?? []).filter(enabled);
  const groups = widgets.filter((widget) => ["HorizontalLayoutGroup", "VerticalLayoutGroup", "GridLayoutGroup"].includes(widget.class));
  if (groups.length !== 1 || !fitted && widgets.some((widget) => widget.class === "ContentSizeFitter")) return null;
  const group = groups[0], fields = group.fields;
  if (group.parseMode !== "exact" || !fields) return null;
  const grid = group.class === "GridLayoutGroup";
  const padding = finiteVector(fields.m_Padding, 4, "LayoutGroup.m_Padding");
  if (!grid && (!Number.isFinite(fields.m_Spacing) || !Number.isInteger(fields.m_ChildAlignment) || fields.m_ChildAlignment < 0 || fields.m_ChildAlignment > 8 || ![0, 1].includes(fields.m_ChildForceExpandWidth) || ![0, 1].includes(fields.m_ChildForceExpandHeight))) {
    throw new Error("原始 LayoutGroup 参数不完整");
  }
  const children = [];
  for (const pointer of node.children ?? []) {
    const child = nodes.get(pointer);
    if (!child) throw new Error(`原始布局缺少子节点 ${pointer}`);
    if (child.active === false) continue;
    const ignorer = child.widgets?.find((widget) => widget.class === "LayoutElement" && enabled(widget));
    if (ignorer && (ignorer.parseMode !== "exact" || ![0, 1].includes(ignorer.fields?.m_IgnoreLayout))) {
      throw new Error("原始 LayoutElement.ignoreLayout 未识别");
    }
    if (ignorer?.fields.m_IgnoreLayout === 1) continue;
    finiteVector(child.sizeDelta, 2, child.name);
    if (!grid && child.sizeDelta.some((value, axis) => value < 0 && !(axis === 0 ? fields.m_ChildControlWidth : fields.m_ChildControlHeight))) throw new Error("原始布局子项 sizeDelta 为负");
    children.push(child);
  }
  if (grid) return sourceGridLayout(group, size, children);
  return sourceLinearLayout(group, size, children, metricProvider);
}
function spriteRect(sprite, texture) {
  const logical = finiteVector(sprite.rect, 4, sprite.name);
  const rect = sprite.textureRect ?? sprite.renderData?.textureRect;
  if (!rect) throw new Error(`${sprite.name}: 缺少已解析 SpriteRenderData.textureRect`);
  finiteVector(rect, 4, sprite.name);
  const rotation = sprite.packingRotation ?? sprite.renderData?.packingRotation;
  if (rotation !== 0 && rotation !== "None") {
    throw new Error(`${sprite.name}: 原始图集旋转未支持或未解析`);
  }
  if (rect[0] < 0 || rect[1] < 0 || rect[2] <= 0 || rect[3] <= 0 || Math.fround(rect[0] + rect[2]) - texture.width > 2 ** (Math.floor(Math.log2(texture.width)) - 23) || Math.fround(rect[1] + rect[3]) - texture.height > 2 ** (Math.floor(Math.log2(texture.height)) - 23)) {
    throw new Error(`${sprite.name}: 原始图集裁切范围无效`);
  }
  let offset = sprite.textureRectOffset ?? sprite.renderData?.textureRectOffset;
  if (!offset && rect[2] === logical[2] && rect[3] === logical[3]) offset = [0, 0];
  finiteVector(offset, 2, sprite.name);
  return { logical, rect, offset };
}
function slicedGeometry(widget, sprite, texture, crop, size, pivot, canvas) {
  const reference = canvas?.referencePixelsPerUnit;
  const effective = widget.pixelsPerUnit ?? (Number.isFinite(reference) && reference > 0 ? sprite.pixelsToUnits / reference : NaN);
  if (!Number.isFinite(effective) || effective <= 0) {
    throw new Error("Image sliced 缺少 Canvas.referencePixelsPerUnit 或已验证的有效 pixelsPerUnit");
  }
  let adjusted = widget.pixelAdjustedRect;
  if (!adjusted) {
    if (canvas?.pixelPerfect !== false && canvas?.renderMode !== 2) {
      throw new Error("Image sliced 缺少 Canvas.pixelPerfect/renderMode 或原生 pixelAdjustedRect");
    }
    adjusted = [-pivot[0] * size[0], -pivot[1] * size[1], ...size];
  }
  finiteVector(adjusted, 4, "Image.pixelAdjustedRect");
  let outer = sprite.outerUV;
  let inner = sprite.innerUV;
  let padding = sprite.padding;
  const border = finiteVector(sprite.border, 4, sprite.name);
  if (!outer || !inner || !padding) {
    const untrimmed = crop.offset.every((value) => value === 0) && crop.rect[2] === crop.logical[2] && crop.rect[3] === crop.logical[3];
    if (!untrimmed) {
      throw new Error("Image sliced 已裁边 Sprite 缺少原生 outerUV/innerUV/padding");
    }
    outer = [
      crop.rect[0] / texture.width,
      crop.rect[1] / texture.height,
      (crop.rect[0] + crop.rect[2]) / texture.width,
      (crop.rect[1] + crop.rect[3]) / texture.height
    ];
    inner = [
      (crop.rect[0] + border[0]) / texture.width,
      (crop.rect[1] + border[1]) / texture.height,
      (crop.rect[0] + crop.rect[2] - border[2]) / texture.width,
      (crop.rect[1] + crop.rect[3] - border[3]) / texture.height
    ];
    padding = [0, 0, 0, 0];
  }
  finiteVector(outer, 4, "Sprite.outerUV");
  finiteVector(inner, 4, "Sprite.innerUV");
  finiteVector(padding, 4, "Sprite.padding");
  const scaled = border.map((value) => value / effective);
  for (let axis = 0; axis < 2; axis++) {
    const ratio = size[axis] === 0 ? 1 : adjusted[axis + 2] / size[axis];
    scaled[axis] *= ratio;
    scaled[axis + 2] *= ratio;
    const total = scaled[axis] + scaled[axis + 2];
    if (total > adjusted[axis + 2] && total !== 0) {
      const shrink = adjusted[axis + 2] / total;
      scaled[axis] *= shrink;
      scaled[axis + 2] *= shrink;
    }
  }
  const origin = [adjusted[0] + pivot[0] * size[0], adjusted[1] + pivot[1] * size[1]];
  return {
    x: [
      padding[0] / effective,
      scaled[0],
      adjusted[2] - scaled[2],
      adjusted[2] - padding[2] / effective
    ].map((value) => value + origin[0]),
    y: [
      padding[1] / effective,
      scaled[1],
      adjusted[3] - scaled[3],
      adjusted[3] - padding[3] / effective
    ].map((value) => value + origin[1]),
    u: [outer[0], inner[0], inner[2], outer[2]].map((value) => value * texture.width),
    v: [outer[1], inner[1], inner[3], outer[3]].map((value) => value * texture.height),
    fillCenter: widget.fields.m_FillCenter !== 0
  };
}
function paintSliced(canvas, pixels, texture, geometry, size, color) {
  const sampler = texture.sampler;
  if (![0, 1].includes(sampler?.filter) || ![0, 1].includes(sampler?.wrapU) || ![0, 1].includes(sampler?.wrapV)) {
    throw new Error("Image sliced 原始贴图采样器尚未支持");
  }
  const image = new ImageData(canvas.width, canvas.height);
  const wrap = (index, count, mode) => mode === 0 ? (index % count + count) % count : Math.min(count - 1, Math.max(0, index));
  function channel(x, y, lane) {
    const px = wrap(x, texture.width, sampler.wrapU);
    const py = wrap(y, texture.height, sampler.wrapV);
    return pixels[(py * texture.width + px) * 4 + lane];
  }
  function sample(x, y, lane) {
    if (sampler.filter === 0) return channel(Math.floor(x), Math.floor(y), lane);
    const left = Math.floor(x - 0.5);
    const bottom = Math.floor(y - 0.5);
    const tx = x - 0.5 - left;
    const ty = y - 0.5 - bottom;
    const low = channel(left, bottom, lane) * (1 - tx) + channel(left + 1, bottom, lane) * tx;
    const high = channel(left, bottom + 1, lane) * (1 - tx) + channel(left + 1, bottom + 1, lane) * tx;
    return low * (1 - ty) + high * ty;
  }
  for (let y = 0; y < canvas.height; y++) {
    const localY = size[1] - (y + 0.5) * size[1] / canvas.height;
    const row = geometry.y.findIndex((value, index) => index < 3 && localY >= value && localY < geometry.y[index + 1]);
    if (row < 0) continue;
    const v = geometry.v[row] + (geometry.v[row + 1] - geometry.v[row]) * (localY - geometry.y[row]) / (geometry.y[row + 1] - geometry.y[row]);
    for (let x = 0; x < canvas.width; x++) {
      const localX = (x + 0.5) * size[0] / canvas.width;
      const column = geometry.x.findIndex((value, index) => index < 3 && localX >= value && localX < geometry.x[index + 1]);
      if (column < 0 || !geometry.fillCenter && column === 1 && row === 1) continue;
      const u = geometry.u[column] + (geometry.u[column + 1] - geometry.u[column]) * (localX - geometry.x[column]) / (geometry.x[column + 1] - geometry.x[column]);
      const at = (y * canvas.width + x) * 4;
      for (let lane = 0; lane < 4; lane++) image.data[at + lane] = sample(u, v, lane) * color[lane];
    }
  }
  canvas.getContext("2d").putImageData(image, 0, 0);
}
async function imageForWidget(widget, panel, assets, decoder, size, pivot, sourceCanvas, originalMaterial = null) {
  if (widget.parseMode !== "exact" || !widget.fields) {
    throw new Error("Image 字段尚未完整解析");
  }
  const fields = widget.fields;
  const material = sourcePointer(widget.material ?? fields.m_Material, panel);
  if (material && !originalMaterial?.supports(material)) throw new Error("原始 Image 使用自定义材质，尚缺对应 UI 绘制程序");
  async function finish(canvas2, color2) {
    if (material) {
      const processed = await originalMaterial.render(canvas2, material);
      processed.className = canvas2.className;
      Object.assign(processed.dataset, canvas2.dataset);
      canvas2 = processed;
    }
    return attachSourceGraphic(canvas2, widget, color2);
  }
  const spriteId = sourcePointer(widget.sprite ?? fields.m_Sprite, panel);
  if (!spriteId) {
    let adjusted = widget.pixelAdjustedRect;
    if (!adjusted) {
      if (sourceCanvas && sourceCanvas.pixelPerfect !== false && sourceCanvas.renderMode !== 2) {
        throw new Error("原始 Graphic 色块缺少 Canvas 像素对齐或 pixelAdjustedRect");
      }
      adjusted = [-pivot[0] * size[0], -pivot[1] * size[1], ...size];
    }
    finiteVector(adjusted, 4, "Graphic.pixelAdjustedRect");
    const color2 = finiteVector(fields.m_Color, 4, "Graphic.m_Color");
    const canvas2 = document.createElement("canvas");
    canvas2.className = "source-ui__image";
    canvas2.width = Math.max(1, Math.ceil(size[0]));
    canvas2.height = Math.max(1, Math.ceil(size[1]));
    canvas2.setAttribute("aria-hidden", "true");
    canvas2.dataset.sourceGraphicQuad = "true";
    const context2 = canvas2.getContext("2d");
    context2.scale(canvas2.width / size[0], canvas2.height / size[1]);
    context2.fillStyle = "white";
    context2.fillRect(
      adjusted[0] + pivot[0] * size[0],
      size[1] - adjusted[1] - pivot[1] * size[1] - adjusted[3],
      adjusted[2],
      adjusted[3]
    );
    return finish(canvas2, color2);
  }
  const sprite = assets.sprites[spriteId];
  if (!sprite) throw new Error(`缺少原始 Sprite ${spriteId}`);
  if (sprite.alphaTexture) throw new Error(`${sprite.name}: 分离 Alpha 贴图尚未接通`);
  if (sprite.downscaleMultiplier !== void 0 && sprite.downscaleMultiplier !== 1) {
    throw new Error(`${sprite.name}: 原始图集缩放尚未接通`);
  }
  const texture = assets.textures[sprite.texture];
  if (!texture) throw new Error(`${sprite.name}: Sprite.texture 尚未解析到原始贴图`);
  const crop = spriteRect(sprite, texture);
  const type = fields.m_Type;
  const border = finiteVector(sprite.border, 4, sprite.name);
  if (type !== 0 && type !== 1 && type !== 2) {
    throw new Error("原始 Image 的平铺或填充模式尚未接通");
  }
  const color = finiteVector(fields.m_Color, 4, "Image.m_Color");
  const canvas = document.createElement("canvas");
  canvas.className = "source-ui__image";
  canvas.width = Math.max(1, Math.ceil(size[0]));
  canvas.height = Math.max(1, Math.ceil(size[1]));
  canvas.setAttribute("aria-hidden", "true");
  canvas.dataset.sourceImageType = String(type);
  if (type === 1 && border.some((value) => value !== 0)) {
    const geometry = slicedGeometry(widget, sprite, texture, crop, size, pivot, sourceCanvas);
    paintSliced(canvas, await decoder.pixels(texture), texture, geometry, size, [1, 1, 1, 1]);
    return finish(canvas, color);
  }
  const original = await decoder.decode(texture);
  const tile = document.createElement("canvas");
  tile.width = Math.ceil(crop.rect[2]);
  tile.height = Math.ceil(crop.rect[3]);
  const tileContext = tile.getContext("2d");
  tileContext.drawImage(
    original,
    crop.rect[0],
    texture.height - crop.rect[1] - crop.rect[3],
    crop.rect[2],
    crop.rect[3],
    0,
    0,
    tile.width,
    tile.height
  );
  let [width, height] = size;
  if (type === 0 && fields.m_PreserveAspect) {
    const ratio = crop.logical[2] / crop.logical[3];
    if (width / height > ratio) width = height * ratio;
    else height = width / ratio;
  }
  const context = canvas.getContext("2d");
  context.scale(canvas.width / size[0], canvas.height / size[1]);
  context.imageSmoothingEnabled = texture.sampler?.filter !== 0;
  if (type === 2) {
    const reference = sourceCanvas?.referencePixelsPerUnit;
    const ppu = widget.pixelsPerUnit ?? sprite.pixelsToUnits / reference;
    if (!(ppu > 0) || border.some((value) => value !== 0)) throw new Error("源平铺 Image 边框或 Canvas PPU 未闭合");
    if (fields.m_FillCenter) {
      const tileWidth = crop.logical[2] / ppu, tileHeight = crop.logical[3] / ppu;
      for (let y = 0; y < size[1]; y += tileHeight) for (let x = 0; x < size[0]; x += tileWidth) {
        const w = Math.min(tileWidth, size[0] - x), h = Math.min(tileHeight, size[1] - y);
        context.drawImage(tile, 0, tile.height - h / tileHeight * tile.height, w / tileWidth * tile.width, h / tileHeight * tile.height, x, size[1] - y - h, w, h);
      }
    }
    tile.width = tile.height = 0;
    return finish(canvas, color);
  }
  context.drawImage(
    tile,
    (size[0] - width) * pivot[0] + crop.offset[0] / crop.logical[2] * width,
    (size[1] - height) * (1 - pivot[1]) + (crop.logical[3] - crop.offset[1] - crop.rect[3]) / crop.logical[3] * height,
    crop.rect[2] / crop.logical[2] * width,
    crop.rect[3] / crop.logical[3] * height
  );
  tile.width = tile.height = 0;
  return finish(canvas, color);
}
async function createSourceUi(container, packet, { previewSize, nativeQualityInputs = null, fontInputs = null, canvasInputs = null, platformInputs = null, platformHostCase = null, uiSha256 = null, fontState = "serialized", originalMaterial = null, maskInputs = null, aspectInputs = null, textValues = {}, wrapTextPointers = [], truncateTextPointers = [], layoutMetrics = "explicit", inheritedCanvas = null, maskBindings = {}, deferMaskUntilMotion = false } = {}) {
  if (!(container instanceof HTMLElement)) throw new TypeError("原始 UI 容器无效");
  if (!["stellar-draw/ui-inputs/1", "stellar-draw/ui-inputs/2", "stellar-draw/ui-inputs/3", "stellar-draw/ui-inputs/4", "stellar-draw/ui-inputs/5"].includes(packet?.format) || !Array.isArray(packet.panels) || !packet.assets?.sprites || !packet.assets?.textures) {
    throw new Error("原始 UI 输入包格式无效");
  }
  finiteVector(previewSize, 2, "previewSize");
  if (previewSize.some((value) => value <= 0)) throw new Error("previewSize 必须为正数");
  const viewport = document.createElement("div");
  viewport.className = "source-ui";
  container.append(viewport);
  const decoder = createUiTextureDecoder();
  const maskRenderer = createSourceMaskRenderer(maskInputs, packet, decoder, maskBindings);
  const textRenderer = createSourceTextRenderer(fontInputs, packet, uiSha256, fontState);
  const wrapText = new Set(wrapTextPointers);
  const report = {
    panel: null,
    renderedImages: 0,
    gaps: [],
    previewSize: [...previewSize],
    scope: "",
    renderedSlicedImages: 0,
    slicedInputs: [],
    renderedGraphicQuads: 0,
    renderedTexts: 0,
    fontState
  };
  Object.defineProperty(report, "texturePayloads", {
    enumerable: true,
    get: () => decoder.verifiedPayloads
  });
  Object.defineProperty(report, "fontPayloads", {
    enumerable: true,
    get: () => textRenderer.verifiedFonts
  });
  let revision = 0;
  let closed = false;
  let selection = null;
  let currentPanel = null;
  let currentMounted = null;
  let currentCanvas = null;
  let motion = null;
  let motionPromise = null;
  let motionPoseReady = !deferMaskUntilMotion;
  const runtimeActives = new Map();
  const nativeActivationRecords = new Map();
  const qualityBindings = new Map();
  function qualityForPanel(panel) {
    if (!nativeQualityInputs) return null;
    if (qualityBindings.has(panel.root)) return qualityBindings.get(panel.root);
    const input = nativeQualityInputs;
    const scripts = Object.values(panel.nodes).flatMap((node) => (node.widgets ?? []).filter((widget) => widget.pointer === input.source).map((widget) => ({ node, widget })));
    if (!scripts.length) {
      qualityBindings.set(panel.root, null);
      return null;
    }
    const clientExe = Object.entries(input.identity?.client ?? {}).filter(([path]) => /\.exe$/i.test(path));
    const packetExe = packet.generator?.inputs?.clientPanelsManifest?.client?.exeSha256;
    if (input.format !== "stellar-draw/gacha-quality-inputs/1" || scripts.length !== 1 || scripts[0].widget.sourceSha256 !== input.identity?.prefabScript || clientExe.length !== 1 || !packetExe || clientExe[0][1] !== packetExe || !input.fieldProof?.passesMatched) {
      throw new Error("原生品质显隐与当前客户端或源 Slot 脚本身份不符");
    }
    const images = new Map();
    for (const node of Object.values(panel.nodes)) for (const widget of node.widgets ?? []) {
      if (widget.class === "Image") images.set(widget.pointer, { node, widget });
    }
    if (!Array.isArray(input.arrays) || !input.arrays.length) throw new Error("原生品质 Image 数组缺失");
    const expected = new Set();
    for (const group of input.arrays) {
      if (!Array.isArray(group.images) || !group.images.length || new Set(group.images).size !== group.images.length) {
        throw new Error("原生品质 Image 数组身份不完整");
      }
      for (const pointer of group.images) {
        const owner = images.get(pointer);
        if (!owner || owner.widget.parseMode !== "exact" || typeof owner.node.gameObject !== "string" || owner.widget.header?.m_GameObject !== owner.node.gameObject) {
          throw new Error("原生品质 Image 未匹配到已证明的所属 GameObject");
        }
        expected.add(pointer);
      }
    }
    const cases = new Map();
    for (const [key, value] of Object.entries(input.cases ?? {})) {
      if (!/^\d+$/.test(key) || !value.permutationsMatched || !Array.isArray(value.proof) || value.proof.length < 2 || value.proof.some((proof) => !proof.passesMatched || proof.events?.["ui-set-active"] !== expected.size) || Object.keys(value.activeImages ?? {}).length !== expected.size || [...expected].some((pointer) => typeof value.activeImages[pointer] !== "boolean") || input.arrays.some((group) => group.images.filter((pointer) => value.activeImages[pointer]).length !== 1)) {
        throw new Error("原生品质显隐缺少完整双回放或有效 Image 状态");
      }
      const objects = new Map(), targets = [];
      for (const pointer of expected) {
        const { node, widget } = images.get(pointer), active = value.activeImages[pointer];
        if (objects.has(node.gameObject) && objects.get(node.gameObject) !== active) {
          throw new Error("原生品质显隐对同一 GameObject 给出冲突状态");
        }
        objects.set(node.gameObject, active);
        targets.push({
          image: pointer,
          node: node.pointer,
          name: node.name,
          gameObject: node.gameObject,
          active,
          imageEnabled: enabled(widget)
        });
      }
      cases.set(key, { objects, targets, proof: value.proof });
    }
    const result = { input, cases };
    qualityBindings.set(panel.root, result);
    return result;
  }
  async function ensureMotion() {
    if (closed || !currentPanel) throw new Error("原始 UI 面板尚未准备完成");
    if (!motionPromise) {
      const token = revision, panel = currentPanel, mounted = currentMounted;
      motionPromise = (async () => {
        const device = await decoder.device();
        const controller = await createSourceUiMotion(
          device,
          packet.assets.clips ?? {},
          panel,
          mounted,
          (entry, pose) => {
            entry.pose = pose;
            applyNodeTransform(entry.element, pose, rectForNode(pose, entry.parentSize));
          },
          packet.assets.animators ?? {}
        );
        if (closed || token !== revision) {
          controller.destroy();
          throw new Error("原始 UI 面板已切换");
        }
        motion = controller;
        report.motion = controller.report;
        return controller;
      })();
    }
    try {
      return await motionPromise;
    } catch (error) {
      motionPromise = null;
      throw error;
    }
  }
  function gap(node, widget, reason) {
    report.gaps.push({
      node: node?.pointer ?? null,
      name: node?.name ?? null,
      component: widget?.class ?? null,
      pointer: widget?.pointer ?? null,
      reason
    });
  }
  function canvasSize(binding = currentCanvas) {
    const source = (binding ?? inheritedCanvas)?.sourceScalerParameters;
    if (!source) return [...previewSize];
    if (source.m_UiScaleMode !== 1 || source.m_ScreenMatchMode !== 1) throw new Error("页面 CanvasScaler 需要已识别的 Expand 模式");
    finiteVector(source.m_ReferenceResolution, 2, "CanvasScaler.referenceResolution");
    const scale = Math.min(...source.m_ReferenceResolution.map((v, i) => Math.fround(Math.fround([viewport.offsetWidth, viewport.offsetHeight][i]) / v)));
    return [viewport.offsetWidth, viewport.offsetHeight].map((v) => Math.fround(Math.fround(v) / scale));
  }
  function fitStage(stage, size = canvasSize()) {
    const width = viewport.offsetWidth, height = viewport.offsetHeight;
    if (width <= 0 || height <= 0) return false;
    const scale = Math.min(width / size[0], height / size[1]);
    Object.assign(stage.style, {
      left: `${(width - size[0] * scale) / 2}px`,
      top: `${(height - size[1] * scale) / 2}px`,
      width: `${size[0]}px`,
      height: `${size[1]}px`,
      transformOrigin: "0 0",
      transform: `scale(${scale})`
    });
    return true;
  }
  async function showPanel(rootOrIndex = 0) {
    if (closed) throw new Error("原始 UI 已关闭");
    maskRenderer.clear();
    const panel = typeof rootOrIndex === "number" ? packet.panels[rootOrIndex] : packet.panels.find((candidate) => candidate.root === rootOrIndex);
    if (!panel) throw new Error("找不到指定的原始 UI prefab");
    let root = Object.values(panel.nodes).find((node) => node.pointer === panel.rootNode);
    if (!root) throw new Error(`${panel.root}: 缺少原始根 RectTransform`);
    const token = ++revision;
    motion?.destroy();
    motion = null;
    motionPromise = null;
    report.motion = null;
    selection = rootOrIndex;
    report.panel = panel.root;
    report.renderedImages = 0;
    report.renderedSlicedImages = 0;
    report.renderedGraphicQuads = 0;
    report.renderedTexts = 0;
    report.gaps = [];
    report.masks = [];
    report.aspectLayouts = [];
    const activeChanges = runtimeActives.get(panel.root);
    const platform = platformForPanel(platformInputs, packet, uiSha256, panel, platformHostCase);
    report.platform = platform ? {
      hostCase: platform.hostCase,
      eventCount: platform.eventCount,
      fullModeSelectorExecuted: platform.fullModeSelectorExecuted,
      sourceCloudRegistryExecuted: platform.sourceCloudRegistryExecuted,
      scope: platform.scope
    } : null;
    const nodes = new Map(Object.values(panel.nodes).map((source) => {
      const inherited = platform?.objects.has(source.gameObject) ? { ...source, active: platform.objects.get(source.gameObject) } : source;
      const node = activeChanges?.has(source.gameObject) ? { ...inherited, active: activeChanges.get(source.gameObject) } : inherited;
      return [node.pointer, node];
    }));
    root = nodes.get(root.pointer);
    const sourceCanvas = panel.canvas ?? inheritedCanvas ?? packet.canvas;
    const textMetrics = new Map();
    if (layoutMetrics === "browser-source-font") {
      await Promise.all([...nodes.values()].map(async (node) => {
        const text = node.widgets?.filter((w) => w.class === "Text" && enabled(w));
        if (text?.length === 1) {
          try {
            textMetrics.set(node.pointer, await textRenderer.measure(text[0], node, textValues[text[0].pointer], wrapText.has(text[0].pointer)));
          } catch (error) {
            gap(node, text[0], error.message);
          }
        }
      }));
      report.layoutMetricScope = "original uGUI layout rules with browser metrics from original fonts; native preferred geometry unverified";
    } else if (layoutMetrics !== "explicit") throw new Error("未识别的布局度量输入");
    const metricProvider = layoutMetrics === "browser-source-font" ? createSourceLayoutMetrics(nodes, packet.assets, textMetrics, sourceCanvas?.referencePixelsPerUnit) : null;
    const runtimeCanvas = canvasRuntimeForPanel(canvasInputs, packet, uiSha256, panel);
    report.runtimeCanvas = runtimeCanvas ? {
      referencePixelsPerUnit: runtimeCanvas.referencePixelsPerUnit,
      pixelPerfect: runtimeCanvas.pixelPerfect,
      renderModeProven: runtimeCanvas.renderModeProven,
      fullContextConstructionExecuted: runtimeCanvas.fullContextConstructionExecuted,
      fullUiInitializationExecuted: runtimeCanvas.fullUiInitializationExecuted
    } : null;
    report.canvases = Object.values(panel.nodes).flatMap((node) => (node.widgets ?? []).filter((widget) => widget.class === "Canvas" && enabled(widget)).map((widget) => ({
      node: node.pointer,
      name: node.name,
      pointer: widget.pointer,
      ownerActive: node.active,
      renderMode: widget.m_RenderMode,
      camera: widget.m_Camera,
      planeDistance: widget.m_PlaneDistance,
      pixelPerfect: widget.m_PixelPerfect,
      overridePixelPerfect: widget.m_OverridePixelPerfect,
      sortingOrder: widget.m_SortingOrder,
      sortingLayerId: widget.m_SortingLayerID,
      overrideSorting: widget.m_OverrideSorting,
      targetDisplay: widget.m_TargetDisplay,
      additionalShaderChannels: widget.m_AdditionalShaderChannelsFlag,
      updateBatchByTransformChanged: widget.m_UpdateBatchByTransformChanged,
      nativeReadProof: widget.nativeReadProof
    })));
    const canvasScopes = new Map();
    for (const node of nodes.values()) {
      let ancestor = node, scope = sourceCanvas;
      const visitedAncestors = new Set();
      while (ancestor) {
        if (visitedAncestors.has(ancestor.pointer)) throw new Error("原始 Canvas 祖先包含循环");
        visitedAncestors.add(ancestor.pointer);
        const canvases = (ancestor.widgets ?? []).filter((widget) => widget.class === "Canvas" && enabled(widget));
        if (canvases.length > 1) throw new Error("原始节点存在多个 Canvas，作用域尚未闭合");
        const canvas = canvases[0];
        if (canvas) {
          const runtime = runtimeCanvas?.canvases[canvas.pointer];
          scope = {
            node: ancestor.pointer,
            sourceRenderMode: canvas.m_RenderMode,
            ...inheritedCanvas ? {
              referencePixelsPerUnit: inheritedCanvas.referencePixelsPerUnit,
              pixelPerfect: inheritedCanvas.pixelPerfect,
              parameterScope: "explicit host parent Canvas input"
            } : {},
            ...runtime ? {
              referencePixelsPerUnit: runtime.referencePixelsPerUnit,
              pixelPerfect: runtime.pixelPerfect,
              ppuGetterTraceSha256: runtime.getterProof.traceSha256,
              ...runtimeCanvas.renderModeProven ? { renderMode: runtimeCanvas.renderMode } : {}
            } : canvas.nativeReadProof?.roundtripMatched ? {
              renderMode: canvas.m_RenderMode,
              pixelPerfect: canvas.m_PixelPerfect
            } : {}
          };
          break;
        }
        ancestor = nodes.get(ancestor.father);
      }
      canvasScopes.set(node.pointer, scope);
    }
    report.completedLayouts = [];
    report.slicedInputs = Object.values(panel.nodes).flatMap((node) => (node.widgets ?? []).filter((widget) => widget.class === "Image" && enabled(widget) && widget.fields?.m_Type === 1).map((widget) => ({
      node: node.pointer,
      name: node.name,
      component: widget.pointer,
      sprite: widget.fields.m_Sprite,
      sourcePixelsPerUnit: packet.assets.sprites[widget.fields.m_Sprite]?.pixelsToUnits ?? null,
      canvasNode: canvasScopes.get(node.pointer)?.node ?? null,
      referencePixelsPerUnit: canvasScopes.get(node.pointer)?.referencePixelsPerUnit ?? null,
      effectivePixelsPerUnit: widget.pixelsPerUnit ?? null
    })));
    const stage = document.createElement("div");
    stage.className = "source-ui__node";
    const parentSize = canvasSize(runtimeCanvas);
    if (!fitStage(stage, parentSize)) throw new Error("原始 UI 容器没有可用尺寸");
    gap(root, null, runtimeCanvas ? "已接原挂载父链及 Canvas PPU/pixelPerfect；实际相机、renderMode 与完整初始化仍未闭合" : report.canvases.length ? "已读取此 prefab 的原始 Canvas；相机、CanvasScaler 与运行时 PPU 尚未闭合，当前仅查看源平面部件" : sourceCanvas ? "previewSize 为宿主显式预览输入；当前未按原版 CanvasScaler 还原完整页面" : "父 Canvas 与 CanvasScaler 尚未导出；previewSize 为宿主显式预览输入，非原版设计分辨率");
    if (report.slicedInputs.some((input) => !(input.referencePixelsPerUnit > 0) && input.effectivePixelsPerUnit === null)) {
      gap(root, { class: "Image" }, "Image sliced 缺少该图所属 Canvas 的运行时 referencePixelsPerUnit，源边框宽度尚未闭合");
    }
    const jobs = [];
    const visited = new Set();
    const mounted = new Map();
    function appendNode(node, parent, size, ancestorBlocked = false, ancestorActive = true) {
      if (visited.has(node.pointer)) throw new Error("原始 UI 层级包含重复或循环引用");
      visited.add(node.pointer);
      try {
        node = sourceAspectPose(node, size, aspectInputs, panel, report.aspectLayouts);
      } catch (error) {
        gap(node, null, error.message);
      }
      const availableTextWidth = size[0] * (node.anchorMax[0] - node.anchorMin[0]) + node.sizeDelta[0];
      if (metricProvider && availableTextWidth > 0) metricProvider.setWidth(node, availableTextWidth);
      let fitted = false;
      const fitters = (node.widgets ?? []).filter((w) => w.class === "ContentSizeFitter" && enabled(w));
      if (metricProvider && fitters.length === 1 && fitters[0].parseMode === "exact") {
        const fields = fitters[0].fields, delta = [...node.sizeDelta];
        let complete = true;
        for (const axis of [0, 1]) {
          const fit = axis === 0 ? fields.m_HorizontalFit : fields.m_VerticalFit;
          if (fit === 0) continue;
          const values = metricProvider(node, axis);
          if (![1, 2].includes(fit) || !values) {
            complete = false;
            break;
          }
          delta[axis] = values[fit - 1] - size[axis] * (node.anchorMax[axis] - node.anchorMin[axis]);
        }
        if (complete) {
          node = { ...node, sizeDelta: delta };
          fitted = true;
        }
      }
      const element = document.createElement("div");
      const active = ancestorActive && node.active !== false;
      element.hidden = node.active === false;
      element.className = "source-ui__node";
      element.dataset.sourcePointer = node.pointer;
      element.dataset.sourceName = node.name;
      let rect;
      try {
        rect = rectForNode(node, size);
        applyNodeTransform(element, node, rect);
      } catch (error) {
        gap(node, null, error.message);
        return;
      }
      parent.append(element);
      const entry = { node, element, parentSize: [...size], graphics: new Map(), texts: [] };
      mounted.set(node.pointer, entry);
      const animatedImage = Object.values(packet.assets.clips ?? {}).some((clip) => clip.bindings.some((binding) => binding.scriptClass === "UnityEngine.UI.Image" && binding.sourcePaths?.some((path) => path.panelRoot === panel.root && path.node === node.pointer)));
      const widgets = (node.widgets ?? []).filter((widget) => enabled(widget) || widget.class === "Image" && animatedImage);
      let layout = null;
      try {
        layout = sourceFixedChildLayout(node, rect.size, nodes, metricProvider, fitted);
      } catch (error) {
        gap(node, null, error.message);
      }
      if (layout) report.completedLayouts.push({
        node: node.pointer,
        component: layout.group.pointer,
        type: layout.group.class,
        scope: "",
        children: [...layout.children].map(([pointer, child]) => ({ pointer, size: child.sizeDelta, position: child.anchoredPosition }))
      });
      let blocked = ancestorBlocked;
      for (const widget of widgets) {
        if (layoutClasses.has(widget.class)) {
          if (widget.class === "ContentSizeFitter" && fitted) continue;
          if (layout?.group === widget) continue;
          gap(node, widget, "原始自动布局尚未接通，此节点的子级不按静态坐标冒充布局结果");
          blocked = true;
        } else if (widget.class === "CanvasGroup") {
          if (Number.isFinite(widget.alpha)) element.style.opacity = String(widget.alpha);
          else gap(node, widget, "CanvasGroup.alpha 缺失");
        } else if (widget.class === "Animator") {
          gap(node, widget, "原始 Animator 状态机尚未执行；可单独查看已接通属性的原始动画片段");
        } else if (widget.class === "Image") {
          if (ancestorBlocked) continue;
          if (widget.parseMode !== "exact" || !widget.fields) {
            gap(node, widget, "Image 字段尚未完整解析");
            continue;
          }
          if (rect.size.some((value) => value === 0)) {
            gap(node, widget, "原始 Image 静态尺寸为零，尚缺运行时布局结果");
            continue;
          }
          const renderedKinds = new Set();
          const graphic = createSourceGraphicSlot(widget, async (sourceWidget) => {
            const image = await imageForWidget(
              sourceWidget,
              panel,
              packet.assets,
              decoder,
              rect.size,
              node.pivot,
              canvasScopes.get(node.pointer),
              originalMaterial
            );
            if (closed || revision !== token) {
              image.width = image.height = 0;
              throw new Error("原始 UI 面板已切换");
            }
            element.prepend(image);
            const kind = image.dataset.sourceGraphicQuad === "true" ? "quad" : "bitmap";
            if (!renderedKinds.has(kind) && kind === "quad") report.renderedGraphicQuads++;
            else if (!renderedKinds.has(kind)) {
              report.renderedImages++;
              if (widget.fields.m_Type === 1) report.renderedSlicedImages++;
            }
            renderedKinds.add(kind);
            return image;
          });
          entry.graphics.set(widget.pointer, graphic);
          if (active && enabled(widget)) jobs.push(graphic.update().catch((error) => {
            if (!closed && revision === token) gap(node, widget, error.message);
          }));
        } else if (widget.class === "Text") {
          if (rect.size.some((value) => value === 0)) {
            gap(node, widget, "原始 Text 尺寸为零，尚缺运行时布局");
            continue;
          }
          let counted = false;
          const slot = createSourceTextGraphicSlot(widget, async (runtimeWidget) => {
            const canvas = await textRenderer.render(runtimeWidget, node, rect.size, textValues[widget.pointer], wrapText.has(widget.pointer), truncateTextPointers.includes(widget.pointer));
            if (closed || revision !== token) {
              canvas.width = canvas.height = 0;
              return canvas;
            }
            applySourceTextEffects(canvas, node.widgets);
            element.prepend(canvas);
            if (!counted) {
              report.renderedTexts++;
              counted = true;
            }
            return canvas;
          });
          entry.graphics.set(widget.pointer, slot);
          const ensureText = () => slot.update();
          entry.texts.push(ensureText);
          if (active) jobs.push(ensureText().catch((error) => {
            if (!closed && revision === token) gap(node, widget, error.message);
          }));
        } else if (widget.class === "RectMask2D" && widget.bytes === 32 && widget.consumed === 32) {
          element.style.overflow = "hidden";
        } else if (widget.class === "SmoothMask") {
          jobs.push(maskRenderer.apply(element, widget, node, panel, packet.assets).then((result) => {
            if (!closed && revision === token) report.masks.push(result);
          }).catch((error) => {
            if (!closed && revision === token) gap(node, widget, error.message);
          }));
        } else if (widget.class === "AspectRatioFitter") {
        } else if (widget.class === "Canvas") {
          gap(node, widget, widget.m_RenderMode === 2 ? "原始 Canvas 为 WorldSpace；相机与投影未接通，当前仅为源平面部件查看" : "原始 Canvas 的相机、缩放与像素对齐尚未闭合");
        } else if (!nonVisualClasses.has(widget.class)) {
          gap(node, widget, `原始 ${widget.class} 行为尚未接通`);
          if (["Mask", "RectMask2D"].includes(widget.class)) blocked = true;
        }
      }
      if (blocked) return;
      for (const pointer of node.children ?? []) {
        const child = layout?.children.get(pointer) ?? nodes.get(pointer);
        if (child?.active === false && layout) {
          gap(child, layout.group, "源 inactive 子项不参与当前布局；运行时激活后须重新执行布局");
          continue;
        }
        if (child) appendNode(child, element, rect.size, false, active);
        else gap(node, null, `原始层级缺少子节点 ${pointer}`);
      }
    }
    appendNode(root, stage, parentSize);
    await Promise.all(jobs);
    if (closed || revision !== token) return report;
    stage.style.width = `${parentSize[0]}px`;
    stage.style.height = `${parentSize[1]}px`;
    fitStage(stage, parentSize);
    viewport.replaceChildren(stage);
    if (motionPoseReady) await maskRenderer.refresh();
    else stage.style.visibility = "hidden";
    currentPanel = panel;
    currentMounted = mounted;
    currentCanvas = runtimeCanvas;
    report.canvasSize = parentSize;
    const record = nativeActivationRecords.get(panel.root);
    report.nativeActivation = record ? { ...record, targets: record.targets.map((target) => {
      let effectiveActive = target.active, parent = nodes.get(target.node);
      const visitedParents = new Set();
      while (parent) {
        if (visitedParents.has(parent.pointer)) throw new Error("原生显隐目标的祖先包含循环");
        visitedParents.add(parent.pointer);
        if (parent.active === false) effectiveActive = false;
        parent = nodes.get(parent.father);
      }
      const entry = mounted.get(target.node);
      return {
        ...target,
        effectiveActive,
        mounted: Boolean(entry),
        graphicMounted: Boolean(entry?.element.querySelector(":scope > canvas"))
      };
    }) } : null;
    return report;
  }
  return {
    panels: packet.panels.map((panel) => ({ root: panel.root, rootNode: panel.rootNode })),
    report,
    get animations() {
      const panel = currentPanel ?? packet.panels[0];
      return sourceUiAnimationOptions(packet.assets.clips ?? {}, packet.assets.animators ?? {}, panel);
    },
    async sampleAnimation(id, time) {
      return (await ensureMotion()).sample(id, time);
    },
    async sampleAnimationLayers(layers) {
      const value = await (await ensureMotion()).sampleLayers(layers);
      motionPoseReady = true;
      await maskRenderer.refresh();
      viewport.firstElementChild.style.visibility = "";
      report.motionLayers = value;
      return value;
    },
    async playAnimation(id, onFrame) {
      return (await ensureMotion()).play(id, onFrame);
    },
    get qualityOptions() {
      const panel = currentPanel ?? packet.panels[0], binding = qualityForPanel(panel);
      return binding ? [...binding.cases.keys()].sort((a, b) => Number(a) - Number(b)) : [];
    },
    async applyNativeQuality(key) {
      if (closed || !currentPanel) throw new Error("原始 UI 面板尚未准备完成");
      const binding = qualityForPanel(currentPanel), state = binding?.cases.get(String(key));
      if (!state) throw new Error("当前 prefab 没有此已回放的原生品质输入");
      const changes = new Map(runtimeActives.get(currentPanel.root));
      for (const [gameObject, active] of state.objects) changes.set(gameObject, active);
      runtimeActives.set(currentPanel.root, changes);
      nativeActivationRecords.set(currentPanel.root, {
        quality: String(key),
        source: binding.input.source,
        sourceSha256: binding.input.identity.prefabScript,
        method: binding.input.method,
        targets: state.targets,
        proof: state.proof,
        scope: ""
      });
      return showPanel(selection);
    },
    async resetNativeActivation() {
      if (closed || !currentPanel) throw new Error("原始 UI 面板尚未准备完成");
      runtimeActives.delete(currentPanel.root);
      nativeActivationRecords.delete(currentPanel.root);
      return showPanel(selection);
    },
    stopAnimation() {
      motion?.stop();
    },
    resetAnimation() {
      motion?.reset();
      report.motion = null;
    },
    showPanel,
    async resize() {
      const stage = viewport.firstElementChild;
      if (!closed && stage) {
        const size = canvasSize();
        fitStage(stage, size);
        for (const entry of currentMounted.values()) {
          const parent = currentMounted.get(entry.node.father);
          entry.parentSize = parent ? rectForNode(parent.pose ?? parent.node, parent.parentSize).size : size;
          const pose = entry.pose ?? entry.node;
          applyNodeTransform(entry.element, pose, rectForNode(pose, entry.parentSize));
        }
        report.canvasSize = size;
      }
      if (motionPoseReady) await maskRenderer.refresh();
      return report;
    },
    destroy() {
      if (closed) return;
      closed = true;
      revision++;
      motion?.destroy();
      decoder.destroy();
      maskRenderer.destroy();
      viewport.remove();
    }
  };
}
export {
  createSourceUi
};
