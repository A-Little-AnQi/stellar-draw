function sourceEnabled(widget) {
  return widget.enabled !== false && ![0, false].includes(widget.header?.m_Enabled) && ![0, false].includes(widget.m_Enabled);
}
function attachSourceGraphic(canvas, widget, sourceColor) {
  const context = canvas.getContext("2d");
  const original = context.getImageData(0, 0, canvas.width, canvas.height);
  const base = [...sourceColor];
  let previous = null;
  const state = { color: [...base], enabled: sourceEnabled(widget), sprite: widget.sprite ?? widget.fields.m_Sprite };
  function setColor(color) {
    if (color.length !== 4 || !color.every(Number.isFinite)) throw new Error("原始 Graphic.color 动画值无效");
    if (!previous || color.slice(0, 3).some((value, i) => value !== previous[i])) {
      const pixels = new Uint8ClampedArray(original.data);
      for (let at = 0; at < pixels.length; at += 4) {
        for (let lane = 0; lane < 3; lane++) pixels[at + lane] *= color[lane];
      }
      context.putImageData(new ImageData(pixels, canvas.width, canvas.height), 0, 0);
    }
    canvas.style.opacity = String(Math.max(0, Math.min(1, color[3])));
    state.color = [...color];
    previous = [...color];
  }
  function setEnabled(value) {
    if (typeof value !== "boolean") throw new Error("原始 Behaviour.enabled 不是已识别布尔值");
    state.enabled = value;
    canvas.hidden = !value;
  }
  const api = {
    widget: widget.pointer,
    state,
    setColor,
    setEnabled,
    reset() {
      setColor(base);
      setEnabled(sourceEnabled(widget));
    }
  };
  Object.defineProperty(canvas, "sourceGraphic", { value: api });
  api.reset();
  return canvas;
}
function createSourceGraphicSlot(widget, render) {
  const base = [...widget.fields.m_Color];
  let color = [...base];
  let enabled = sourceEnabled(widget);
  const baseSprite = widget.sprite ?? widget.fields.m_Sprite;
  let sprite = baseSprite;
  let canvas = null;
  const canvases = new Map();
  const pending = new Map();
  const keyFor = (value) => JSON.stringify(value);
  function applyCurrent() {
    canvas = canvases.get(keyFor(sprite)) ?? null;
    for (const value of canvases.values()) value.sourceGraphic.setEnabled(false);
    if (canvas) {
      canvas.sourceGraphic.setColor(color);
      canvas.sourceGraphic.setEnabled(enabled);
    }
  }
  async function update(patch = {}) {
    if (patch.component !== void 0) {
      const [lane, value] = patch.component;
      if (![0, 1, 2, 3].includes(lane) || !Number.isFinite(value)) throw new Error("原 Graphic.color 分量无效");
      color[lane] = value;
    }
    if (patch.alpha !== void 0) {
      if (!Number.isFinite(patch.alpha)) throw new Error("原始 Image alpha 非有限值");
      color[3] = patch.alpha;
    }
    if (patch.enabled !== void 0) {
      if (typeof patch.enabled !== "boolean") throw new Error("原始 Image.enabled 值无效");
      enabled = patch.enabled;
    }
    if (Object.hasOwn(patch, "sprite")) sprite = patch.sprite;
    const key = keyFor(sprite);
    if (enabled && !canvases.has(key)) {
      if (!pending.has(key)) {
        const source = { ...widget, sprite, fields: { ...widget.fields, m_Sprite: sprite } };
        pending.set(key, render(source).then((value) => {
          canvases.set(key, value);
          return value;
        }).finally(() => pending.delete(key)));
      }
      await pending.get(key);
    }
    applyCurrent();
    return { loaded: Boolean(canvas), color: [...color], enabled, sprite };
  }
  return {
    widget,
    get canvas() {
      return canvas;
    },
    update,
    reset() {
      color = [...base];
      enabled = sourceEnabled(widget);
      sprite = baseSprite;
      applyCurrent();
    }
  };
}
function createSourceTextGraphicSlot(widget, render) {
  const base = [...widget.fields.m_Color], canvases = new Map(), pending = new Map();
  let color = [...base], enabled = sourceEnabled(widget), canvas = null;
  function show() {
    canvas = canvases.get(JSON.stringify(color)) ?? null;
    for (const value of canvases.values()) value.hidden = value !== canvas || !enabled;
  }
  return {
    widget,
    get canvas() {
      return canvas;
    },
    async update(patch = {}) {
      if (patch.component) color[patch.component[0]] = patch.component[1];
      if (patch.alpha !== void 0) color[3] = patch.alpha;
      if (patch.enabled !== void 0) enabled = patch.enabled;
      if (Object.hasOwn(patch, "sprite")) throw new Error("Text has no Sprite binding");
      const key = JSON.stringify(color);
      if (enabled && !canvases.has(key)) {
        if (!pending.has(key)) pending.set(key, render({ ...widget, fields: { ...widget.fields, m_Color: [...color] } }).then((value) => canvases.set(key, value)).finally(() => pending.delete(key)));
        await pending.get(key);
      }
      show();
      return { loaded: Boolean(canvas), color: [...color], enabled };
    },
    reset() {
      color = [...base];
      enabled = sourceEnabled(widget);
      show();
    }
  };
}
export {
  attachSourceGraphic,
  createSourceGraphicSlot,
  createSourceTextGraphicSlot
};
