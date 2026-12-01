import { fetchAsset } from "../assets.js";
import { loadSourceGlyphFont } from "./font-glyphs.js";
const loadedFonts = new Map();
const graphemes = new Intl.Segmenter("zh", { granularity: "grapheme" });
const checksum = async (bytes) => Array.from(
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  (value) => value.toString(16).padStart(2, "0")
).join("");
function richRuns(text, base, richText) {
  if (!richText) return [{ text, color: base, size: null }];
  const runs = [], stack = [{ tag: null, color: base, size: null }];
  for (const token of text.split(/(<[^>]*>)/)) {
    if (!token) continue;
    const current = stack.at(-1);
    if (token[0] !== "<") {
      runs.push({ ...current, text: token });
      continue;
    }
    const color = /^<color=#([a-f0-9]{6}|[a-f0-9]{8})>$/i.exec(token);
    const size = /^<size=(\d+)>$/i.exec(token);
    const close = /^<\/(color|size)>$/i.exec(token);
    if (color) {
      const value = color[1], lanes = value.match(/../g).map((v) => parseInt(v, 16) / 255);
      if (lanes.length === 3) lanes.push(1);
      lanes[3] *= base[3];
      stack.push({ ...current, tag: "color", color: lanes });
    } else if (size && Number(size[1]) > 0 && Number.isSafeInteger(Number(size[1]))) {
      stack.push({ ...current, tag: "size", size: Number(size[1]) });
    } else if (close && current.tag === close[1].toLowerCase()) stack.pop();
    else throw new Error("此原 Text 含尚未接通的富文本标记");
  }
  if (stack.length !== 1) throw new Error("原 Text 富文本标记未闭合");
  return runs;
}
function createSourceTextRenderer(input, ui, uiSha256, fontState = "serialized") {
  const verified = new Map();
  async function loadFont(source) {
    if (!loadedFonts.has(source.payloadSha256)) {
      const pending = (async () => {
        const response = await fetchAsset(source.url);
        if (!response.ok) throw new Error(`原字体读取失败 (${response.status})`);
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength !== source.bytes || await checksum(bytes) !== source.payloadSha256) {
          throw new Error("原字体完整载荷长度或 SHA-256 不符");
        }
        return loadSourceGlyphFont(source, input);
      })();
      loadedFonts.set(source.payloadSha256, pending);
      pending.catch(() => loadedFonts.delete(source.payloadSha256));
    }
    const result = await loadedFonts.get(source.payloadSha256);
    verified.set(source.sourcePointer, result);
    return result;
  }
  function resolve(widget, node, overrideText) {
    if (input?.format !== "stellar-draw/ui-font-inputs/1" || input.sourceUiSha256 !== uiSha256 || input.client?.exeSha256 !== ui.generator?.inputs?.clientPanelsManifest?.client?.exeSha256) {
      throw new Error("原字体索引缺失或与当前 UI/客户端身份不符");
    }
    let text = input.texts?.[widget.pointer], f = widget.fields?.m_FontData;
    if (!text || text.nodePointer !== node.pointer || text.fontPointer !== f?.m_Font || widget.parseMode !== "exact" || widget.consumed !== widget.bytes || text.text !== widget.fields.m_Text || JSON.stringify(text.sourceFontData) !== JSON.stringify(f)) {
      throw new Error("Text 与原字体引用/完整字段读取不符");
    }
    let fontPointer = f.m_Font, coverage = text.glyphCoverage;
    if (fontState === "persisted-source-state") {
      const resolution = text.fontResolution;
      const companion = node.widgets.find((w) => w.pointer === resolution?.sourceCompanionPointer);
      if (resolution?.fontState !== fontState || !companion || companion.sourceSha256 !== resolution.sourceCompanionSha256 || !Number.isSafeInteger(resolution.sourceLanguage) || !["sourceLanguagePayloadSha256", "selectorEvidenceSha256", "resourceEvidenceSha256", "selectorTraceSha256"].every((key) => /^[a-f0-9]{64}$/.test(resolution[key]))) {
        throw new Error("此 Text 缺少原 companion/保存语言/字体选择来源");
      }
      fontPointer = resolution.fontPointer;
      coverage = resolution.glyphCoverage;
    } else if (fontState !== "serialized") throw new Error("字体预览输入状态未识别");
    const source = input.fonts?.[fontPointer];
    if (source?.status !== "original-sfnt-payload" || source.sourcePointer !== fontPointer || !/^[a-f0-9]{64}$/.test(source.payloadSha256) || source.url !== `/ui-fonts/${source.payloadSha256}.ttf` || !Number.isSafeInteger(source.bytes) || source.bytes <= 0 || !source.readProof?.roundtripMatched || source.readProof.consumed !== source.readProof.bytes) {
      throw new Error(source?.gap ?? "此 Text 没有已确认的原始字体字节");
    }
    if (overrideText !== void 0) {
      if (typeof overrideText !== "string" || !source.cmapRanges?.length || [...overrideText].some((char) => !source.cmapRanges.some(([lo, hi]) => char.codePointAt(0) >= lo && char.codePointAt(0) <= hi))) {
        throw new Error("动态源文字包含原字体 cmap 未覆盖字符");
      }
      text = { ...text, text: overrideText };
      coverage = { allPresent: true, missingCodepoints: [] };
    }
    if (!coverage?.allPresent || coverage.missingCodepoints.length) {
      throw new Error("原字体 cmap 未覆盖全部源字符，不启用浏览器字体回退");
    }
    return { text, f, source };
  }
  return {
    get verifiedFonts() {
      return [...verified.values()].map(({ sourcePointer, sha256, bytes, rasterizer, density }) => ({ sourcePointer, sha256, bytes, rasterizer, density }));
    },
    async measure(widget, node, overrideText, wrapPlainText = false) {
      const { text, f, source } = resolve(widget, node, overrideText);
      if (/[\r\n]/.test(text.text) || f.m_FontStyle !== 0 || f.m_AlignByGeometry !== 0) {
        throw new Error("此源文字没有已接通的单行度量");
      }
      const font = await loadFont(source);
      let width = 0, height = 0;
      for (const run of richRuns(text.text, widget.fields.m_Color, f.m_RichText === 1)) {
        const size = run.size ?? f.m_FontSize;
        width += font.measure(run.text, size);
        height = Math.max(height, source.fontData.m_LineSpacing * size / source.fontData.m_FontSize * f.m_LineSpacing);
      }
      return {
        min: [0, 0],
        preferred: [width, height],
        flexible: [0, 0],
        heightForWidth: wrapPlainText ? (available) => {
          if (!(available > 0)) return height;
          let rows = 1, used = 0;
          for (const char of text.text) {
            const advance = font.measure(char, f.m_FontSize);
            if (used && used + advance > available) {
              rows++;
              used = 0;
            }
            used += advance;
          }
          return height * rows;
        } : null,
        scope: "",
        nativePreferredVerified: false,
        sourceFont: source.sourcePointer,
        sourceText: text.text
      };
    },
    async render(widget, node, size, overrideText, wrapPlainText = false, truncateText = false) {
      const { text, f, source } = resolve(widget, node, overrideText);
      if (![0, 1].includes(f.m_BestFit) || f.m_FontStyle !== 0 || f.m_AlignByGeometry !== 0 || !Number.isSafeInteger(f.m_FontSize) || f.m_FontSize <= 0 || !Number.isFinite(f.m_LineSpacing) || !Number.isInteger(f.m_Alignment) || f.m_Alignment < 0 || f.m_Alignment > 8 || /[\r\n]/.test(text.text) || widget.fields.m_Material) {
        throw new Error("此原 Text 的多行/几何对齐/材质消费者尚未接通");
      }
      const font = await loadFont(source);
      const canvas = document.createElement("canvas");
      canvas.className = "source-ui__image";
      canvas.width = Math.max(1, Math.ceil(size[0] * font.density));
      canvas.height = Math.max(1, Math.ceil(size[1] * font.density));
      canvas.dataset.sourceText = widget.pointer;
      canvas.dataset.sourceFont = source.sourcePointer;
      canvas.dataset.fontState = fontState;
      canvas.setAttribute("aria-hidden", "true");
      const context = canvas.getContext("2d");
      context.fontKerning = "none";
      context.scale(canvas.width / size[0], canvas.height / size[1]);
      const native = source.fontData;
      if (!(native?.m_FontSize > 0) || !Number.isFinite(native.m_LineSpacing) || !Number.isFinite(native.m_Ascent)) {
        throw new Error("原 Font 缺少基准字号/行高/上升线");
      }
      const color = widget.fields.m_Color;
      if (!Array.isArray(color) || color.length !== 4 || !color.every(Number.isFinite)) throw new Error("原 Text 颜色无效");
      const runs = richRuns(text.text, color, f.m_RichText === 1);
      async function drawWrappedName(minSize, maxSize) {
        if (!wrapPlainText || overrideText === void 0 || runs.length !== 1 || runs[0].size !== null) return false;
        const letters = [...graphemes.segment(runs[0].text)].map((entry) => entry.segment);
        for (let candidate = maxSize; candidate >= minSize; candidate--) {
          const line2 = Math.floor(native.m_LineSpacing * candidate * font.density / native.m_FontSize) / font.density * f.m_LineSpacing;
          const ascent2 = Math.ceil(native.m_Ascent * candidate * font.density / native.m_FontSize) / font.density;
          if (!(line2 > 0) || line2 > size[1]) continue;
          const rows = [""];
          for (const letter of letters) {
            const last = rows.length - 1;
            if (rows[last] && font.measure(rows[last] + letter, candidate) > size[0]) rows.push(letter);
            else rows[last] += letter;
          }
          if (rows.some((row) => font.measure(row, candidate) > size[0])) continue;
          if (rows.length * line2 > size[1]) {
            if (!truncateText || f.m_VerticalOverflow !== 0) continue;
            rows.splice(Math.max(1, Math.floor(size[1] / line2)));
          }
          const [r, g, b, a] = runs[0].color;
          context.fillStyle = `rgba(${r * 255},${g * 255},${b * 255},${a})`;
          context.textBaseline = "alphabetic";
          const y = Math.floor(((size[1] - rows.length * line2) * Math.floor(f.m_Alignment / 3) / 2 + ascent2) * font.density) / font.density;
          for (const [index, row] of rows.entries()) {
            const x2 = (size[0] - font.measure(row, candidate)) * (f.m_Alignment % 3) / 2;
            await font.draw(context, row, x2, y + index * line2, candidate, context.fillStyle);
          }
          canvas.dataset.sourceFontSize = String(candidate);
          canvas.dataset.sourceTextLines = String(rows.length);
          return true;
        }
        return false;
      }
      function measure(fontSize2) {
        let width2 = 0, line2 = 0, ascent2 = 0;
        for (const run of runs) {
          const glyphSize = run.size ?? fontSize2;
          width2 += font.measure(run.text, glyphSize);
          line2 = Math.max(line2, Math.floor(native.m_LineSpacing * glyphSize * font.density / native.m_FontSize) / font.density * f.m_LineSpacing);
          ascent2 = Math.max(ascent2, Math.ceil(native.m_Ascent * glyphSize * font.density / native.m_FontSize) / font.density);
        }
        return { width: width2, line: line2, ascent: ascent2 };
      }
      let fontSize = f.m_FontSize, metrics;
      if (f.m_BestFit) {
        if (![f.m_MinSize, f.m_MaxSize].every((v) => Number.isSafeInteger(v) && v > 0) || f.m_MaxSize < f.m_MinSize) {
          throw new Error("原 Text BestFit 字号范围无效");
        }
        for (fontSize = f.m_MaxSize; fontSize >= f.m_MinSize; fontSize--) {
          metrics = measure(fontSize);
          if (metrics.width <= size[0] && metrics.line <= size[1]) break;
        }
        if (fontSize < f.m_MinSize) {
          if (await drawWrappedName(f.m_MinSize, f.m_MaxSize)) return canvas;
          throw new Error("原 Text 在源字号范围内不能单行容纳，尚缺换行/截断");
        }
      } else metrics = measure(fontSize);
      const { width, line, ascent } = metrics;
      if (f.m_HorizontalOverflow === 0 && width > size[0] || f.m_VerticalOverflow === 0 && line > size[1]) {
        if (await drawWrappedName(fontSize, fontSize)) return canvas;
        throw new Error("源 Text 超出单行范围，需要原 TextGenerator 换行/截断");
      }
      context.textBaseline = "alphabetic";
      const baseline = Math.floor(((size[1] - line) * Math.floor(f.m_Alignment / 3) / 2 + ascent) * font.density) / font.density;
      let x = (size[0] - width) * (f.m_Alignment % 3) / 2;
      for (const run of runs) {
        context.fillStyle = `rgba(${run.color[0] * 255},${run.color[1] * 255},${run.color[2] * 255},${run.color[3]})`;
        await font.draw(context, run.text, x, baseline, run.size ?? fontSize, context.fillStyle);
        x += font.measure(run.text, run.size ?? fontSize);
      }
      canvas.dataset.sourceFontSize = String(fontSize);
      canvas.dataset.sourceGlyphRaster = font.rasterizer.join(".");
      return canvas;
    }
  };
}
export {
  createSourceTextRenderer
};
