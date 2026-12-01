import { fetchAsset } from "../assets.js";
import { createOriginalUiMaterial } from "./material.js";
let rectangleMaterial = null, rectangleUsers = 0, rectangleProof = null;
function leaseRectangleMaterial() {
  rectangleUsers++;
  rectangleMaterial ??= createOriginalUiMaterial("/ui-mask-programs.json");
  return rectangleMaterial;
}
function releaseRectangleMaterial() {
  if (--rectangleUsers === 0) {
    const old = rectangleMaterial;
    rectangleMaterial = null;
    old?.then((material) => material.destroy());
  }
}
function normalizationProof() {
  rectangleProof ??= fetchAsset("/data/rect-mask-native-kernel.json").then(async (response) => {
    if (!response.ok) throw new Error("原矩形蒙版参数证明缺失");
    return response.json();
  });
  return rectangleProof;
}
function createSourceMaskRenderer(input, ui, decoder, bindings = {}) {
  const urls = new Map();
  const rectangles = new Map();
  let material = null, closed = false;
  return {
    async apply(element, widget, node, panel, assets) {
      const record = input?.instances?.[widget.sourcePointer ?? widget.pointer];
      const exe = Object.entries(input?.client ?? {}).filter(([path]) => /\.exe$/i.test(path));
      if (input?.format !== "stellar-draw/ui-smooth-mask-inputs/1" || !input.fieldProof?.passesMatched || exe.length !== 1 || exe[0][1] !== ui.generator?.inputs?.clientPanelsManifest?.client?.exeSha256 || record?.panel !== (node.sourcePanel ?? panel.root) || record.node !== (node.sourcePointer ?? node.pointer) || record.sourceSha256 !== widget.sourceSha256 || !record.proof?.roundtripMatched || record.proof.bytes !== widget.bytes || record.proof.consumed !== widget.bytes) {
        throw new Error("原 SmoothMask 对象/字段证明与当前 prefab 不符");
      }
      const assignment = bindings[widget.pointer];
      const f = assignment ? { ...record.fields, m_Type: input.typeCodes?.sprite, m_Texture: null, m_Sprite: assignment.sprite } : record.fields;
      if (f.m_Type === 0) return { source: widget.pointer, type: 0, applied: false };
      if (f.m_FillType !== 0 || f.m_FillAmount !== 1 || f.m_ReverseMask !== 0) {
        throw new Error("原 SmoothMask 的填充/反向分支尚未接通");
      }
      if (f.m_Type === input.typeCodes?.sprite && f.m_Sprite && f.m_SpriteImageType === 0) {
        if (!input.spriteTypeProof || input.channelProof?.channel !== "alpha") throw new Error("源Sprite蒙版类型/Alpha读取未绑定");
        const sprite = assets.sprites[f.m_Sprite], texture = sprite && assets.textures[sprite.texture];
        if (!sprite || !texture || ![0, "None"].includes(sprite.packingRotation)) throw new Error("原Sprite蒙版/图集数据未支持");
        const key = "sprite:" + f.m_Sprite;
        if (!urls.has(key)) urls.set(key, decoder.decode(texture).then((raw) => {
          const r = sprite.textureRect, logical = sprite.rect, offset = sprite.textureRectOffset ?? [0, 0];
          const canvas = document.createElement("canvas");
          canvas.width = logical[2];
          canvas.height = logical[3];
          canvas.getContext("2d").drawImage(raw, r[0], texture.height - r[1] - r[3], r[2], r[3], offset[0], logical[3] - offset[1] - r[3], r[2], r[3]);
          return canvas.toDataURL();
        }));
        const url = await urls.get(key);
        Object.assign(element.style, { maskImage: `url(${url})`, maskMode: "alpha", maskSize: "100% 100%", maskRepeat: "no-repeat" });
        return {
          source: widget.pointer,
          type: f.m_Type,
          applied: true,
          sprite: f.m_Sprite,
          assignmentScope: assignment?.scope ?? "source serialized Sprite",
          nativeSetterExecuted: false,
          nativeRecalculateParamsExecuted: false,
          nativeSoftnessVerified: false
        };
      }
      if (f.m_Type === 1 && f.m_Texture && !f.m_Sprite) {
        if (input.channelProof?.channel !== "alpha" || !input.channelProof.samples?.length || input.channelProof.samples.some((sample) => sample.channel !== "w")) throw new Error("原 SmoothMask Alpha 采样来源缺失");
        const texture = assets.textures[f.m_Texture];
        if (!texture) throw new Error("原 SmoothMask 贴图未导出：" + f.m_Texture);
        if (!urls.has(f.m_Texture)) {
          urls.set(f.m_Texture, decoder.decode(texture).then((canvas) => canvas.toDataURL()));
        }
        const url = await urls.get(f.m_Texture);
        Object.assign(element.style, {
          maskImage: `url(${url})`,
          maskMode: "alpha",
          maskSize: "100% 100%",
          maskRepeat: "no-repeat",
          maskPosition: "center"
        });
        return {
          source: widget.pointer,
          type: 1,
          applied: true,
          texture: f.m_Texture,
          textureSha256: texture.payloadSha256,
          channel: "alpha",
          sourceFields: f,
          scope: "",
          nativeRecalculateParamsExecuted: false
        };
      }
      if (f.m_Type === 2 && [0, 1].includes(f.m_SoftRangeType)) {
        const values = f.m_SoftRangeType === 1 ? [f.m_HorizontalSoftPixel, f.m_VerticalSoftPixel] : [f.m_HorizontalSoftRange, f.m_VerticalSoftRange];
        if (values.some((value) => !Number.isFinite(value) || value < 0)) throw new Error("原矩形软边参数无效");
        if (values.every((value) => value === 0)) {
          element.style.overflow = "hidden";
          return { source: widget.pointer, type: 2, applied: true, scope: "" };
        }
        const proof = await normalizationProof();
        if (proof.format !== "stellar-draw/rect-mask-native-kernel/1" || proof.completed !== true || proof.nativeCheckpointPassesMatched !== true || proof.samplesMatched !== 24 || proof.clientSha256 !== exe[0][1] || proof.fieldBindingSha256 !== input.schemaSha256) {
          throw new Error("原矩形蒙版参数与当前字段/客户端不符");
        }
        const report = {
          source: widget.pointer,
          type: 2,
          applied: true,
          sourceFields: f,
          sourceProgram: "UNITY_UI_SMOOTHMASK",
          nativeNormalizationSamples: proof.samplesMatched,
          gpuFrames: 0,
          scope: ""
        };
        rectangles.set(element, { fields: f, values, report, key: null });
        return report;
      }
      throw new Error("原 SmoothMask 的切片/软边/圆形参数分支尚未接通");
    },
    clear() {
      rectangles.clear();
    },
    async refresh() {
      if (closed) return;
      for (const [element, entry] of rectangles) {
        if (!element.isConnected || !element.getClientRects().length) continue;
        let matrix = new DOMMatrix();
        for (let node = element; node instanceof HTMLElement; node = node.parentElement) {
          const value = getComputedStyle(node).transform;
          if (value !== "none") {
            const transform = new DOMMatrix(value);
            if (!transform.is2D) throw new Error("矩形蒙版当前变换超出源平面分支");
            matrix = transform.multiply(matrix);
          }
        }
        const css = getComputedStyle(element);
        const size = [
          parseFloat(css.width) * Math.hypot(matrix.a, matrix.b),
          parseFloat(css.height) * Math.hypot(matrix.c, matrix.d)
        ].map((value) => Math.fround(value * devicePixelRatio));
        if (size.some((value) => !Number.isFinite(value) || value <= 0)) continue;
        if (matrix.b === 0 && matrix.c === 0) {
          const bounds = element.getBoundingClientRect(), clip = element.closest(".source-ui").getBoundingClientRect();
          const inset = entry.values.map((value, axis) => entry.fields.m_SoftRangeType === 1 ? value / devicePixelRatio : value * (axis === 0 ? bounds.width : bounds.height));
          if (bounds.left + inset[0] <= clip.left && bounds.right - inset[0] >= clip.right && bounds.top + inset[1] <= clip.top && bounds.bottom - inset[1] >= clip.bottom) {
            element.style.maskImage = "none";
            entry.key = null;
            entry.report.visibleAlpha = 1;
            entry.report.viewportInsideOpaquePlateau = true;
            continue;
          }
        }
        const pixels = size.map((value) => Math.max(1, Math.round(value)));
        const softRanges = entry.values.map((value, axis) => entry.fields.m_SoftRangeType === 1 ? Math.fround(Math.fround(value) * Math.fround(1 / size[axis])) : Math.fround(value));
        const key = [...pixels, ...softRanges].join(":");
        if (key === entry.key) continue;
        material ??= leaseRectangleMaterial();
        const renderer = await material;
        if (closed) return;
        if (pixels.some((value) => value > renderer.maxTextureDimension2D)) throw new Error("原蒙版可见软边超出当前 GPU 纹理范围");
        const source = document.createElement("canvas");
        source.width = pixels[0];
        source.height = pixels[1];
        const context = source.getContext("2d");
        context.fillStyle = "white";
        context.fillRect(0, 0, ...pixels);
        const mask = await renderer.render(source, renderer.source.materialPointer, { softRanges });
        if (closed || !element.isConnected) return;
        Object.assign(element.style, {
          maskImage: `url(${mask.toDataURL()})`,
          maskMode: "alpha",
          maskSize: "100% 100%",
          maskRepeat: "no-repeat",
          maskPosition: "center"
        });
        entry.key = key;
        Object.assign(entry.report, {
          pixelSize: size,
          rasterSize: pixels,
          softRanges,
          viewportInsideOpaquePlateau: false,
          sourceShaderSha256: mask.sourceMask.sourceShaderSha256,
          gpuFrames: entry.report.gpuFrames + 1
        });
      }
    },
    destroy() {
      closed = true;
      rectangles.clear();
      urls.clear();
      if (material) releaseRectangleMaterial();
    }
  };
}
export {
  createSourceMaskRenderer
};
