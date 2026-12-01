import { fetchAsset } from "../assets.js";
const pages = new Map();
let inputPromise;
const checksum = async (bytes) => Array.from(
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  (value) => value.toString(16).padStart(2, "0")
).join("");
async function inputs() {
  if (!inputPromise) {
    inputPromise = (async () => {
      const response = await fetchAsset("/ui-font-glyph-inputs.json.gz");
      if (!response.ok) throw new Error(`原字形索引读取失败 (${response.status})`);
      return new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
    })();
    inputPromise.catch(() => {
      inputPromise = null;
    });
  }
  return inputPromise;
}
async function loadSourceGlyphFont(source, fontInput) {
  const index = await inputs();
  const record = index.fonts?.[source.sourcePointer];
  if (index.format !== "stellar-draw/ui-font-glyph-inputs/1" || index.sourceUiSha256 !== fontInput.sourceUiSha256 || index.client?.exeSha256 !== fontInput.client?.exeSha256 || record?.payloadSha256 !== source.payloadSha256 || !(index.density > 0) || !index.validation?.development?.cases?.every((row) => row.equal) || !index.validation?.blind?.cases?.every((row) => row.equal)) {
    throw new Error("原字形栅格、字体或客户端身份不符");
  }
  function glyphs(text, size) {
    const pixelSize = size * index.density;
    const set = record.sizes[pixelSize];
    if (!set) throw new Error(`原字形尚无 ${pixelSize}px 栅格`);
    return [...text].map((char) => {
      const glyph = set[char.codePointAt(0)];
      if (!glyph) throw new Error(`原字形未包含 U+${char.codePointAt(0).toString(16)}`);
      return glyph;
    });
  }
  async function loadPage(sha) {
    if (!pages.has(sha)) {
      const pending = (async () => {
        const page = index.pages[sha];
        if (page?.url !== `/ui-font-glyphs/${sha}.png`) throw new Error("原字形页引用无效");
        const response = await fetchAsset(page.url);
        if (!response.ok) throw new Error("原字形页读取失败");
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength !== page.bytes || await checksum(bytes) !== sha) throw new Error("原字形页完整性校验失败");
        return createImageBitmap(new Blob([bytes], { type: "image/png" }), { premultiplyAlpha: "none", colorSpaceConversion: "none" });
      })();
      pages.set(sha, pending);
      pending.catch(() => pages.delete(sha));
    }
    return pages.get(sha);
  }
  return {
    sourcePointer: source.sourcePointer,
    sha256: source.payloadSha256,
    bytes: source.bytes,
    rasterizer: index.rasterizerVersion,
    density: index.density,
    measure(text, size) {
      return glyphs(text, size).reduce((sum, glyph) => sum + glyph.advance, 0) / index.density;
    },
    async draw(context, text, x, baseline, size, color) {
      const rows = glyphs(text, size);
      const bitmaps = new Map(await Promise.all([...new Set(rows.filter((row) => row.page).map((row) => row.page))].map(async (sha) => [sha, await loadPage(sha)])));
      const layer = document.createElement("canvas");
      layer.width = context.canvas.width;
      layer.height = context.canvas.height;
      const target = layer.getContext("2d");
      target.setTransform(context.getTransform());
      for (const glyph of rows) {
        if (glyph.page) target.drawImage(
          bitmaps.get(glyph.page),
          glyph.x,
          glyph.y,
          glyph.width,
          glyph.height,
          x + glyph.left / index.density,
          baseline - glyph.top / index.density,
          glyph.width / index.density,
          glyph.height / index.density
        );
        x += glyph.advance / index.density;
      }
      target.resetTransform();
      target.globalCompositeOperation = "source-in";
      target.fillStyle = color;
      target.fillRect(0, 0, layer.width, layer.height);
      context.save();
      context.resetTransform();
      context.drawImage(layer, 0, 0);
      context.restore();
    }
  };
}
export {
  loadSourceGlyphFont
};
