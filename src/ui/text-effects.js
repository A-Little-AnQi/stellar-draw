function applySourceTextEffects(canvas, widgets) {
  const active = widgets.filter((widget) => ["Outline", "Shadow"].includes(widget.class) && widget.enabled !== false && ![0, false].includes(widget.header?.m_Enabled));
  for (const widget of active) {
    const fields = widget.fields;
    if (widget.parseMode !== "exact" || !Array.isArray(fields?.m_EffectColor) || fields.m_EffectColor.length !== 4 || !fields.m_EffectColor.every(Number.isFinite) || !Array.isArray(fields.m_EffectDistance) || fields.m_EffectDistance.length !== 2 || !fields.m_EffectDistance.every(Number.isFinite) || fields.m_UseGraphicAlpha !== 1) {
      throw new Error("Text effect needs exact color/distance and supported graphic-alpha input");
    }
    const source = document.createElement("canvas");
    source.width = canvas.width;
    source.height = canvas.height;
    source.getContext("2d").drawImage(canvas, 0, 0);
    const tint = document.createElement("canvas");
    tint.width = canvas.width;
    tint.height = canvas.height;
    const shadow = tint.getContext("2d");
    shadow.drawImage(source, 0, 0);
    shadow.globalCompositeOperation = "source-in";
    const [r, g, b, a] = fields.m_EffectColor.map((value) => Math.trunc(Math.min(1, Math.max(0, value)) * 255));
    shadow.fillStyle = `rgba(${r},${g},${b},${a / 255})`;
    shadow.fillRect(0, 0, tint.width, tint.height);
    const context = canvas.getContext("2d");
    const rasterTransform = context.getTransform();
    context.save();
    context.resetTransform();
    context.clearRect(0, 0, canvas.width, canvas.height);
    const [x, y] = fields.m_EffectDistance;
    const offsets = widget.class === "Outline" ? [[x, y], [x, -y], [-x, y], [-x, -y]] : [[x, y]];
    for (const [dx, dy] of offsets) context.drawImage(
      tint,
      rasterTransform.a * dx - rasterTransform.c * dy,
      rasterTransform.b * dx - rasterTransform.d * dy
    );
    context.drawImage(source, 0, 0);
    context.restore();
  }
  if (active.length) canvas.dataset.sourceTextEffects = active.map((widget) => widget.class).join(",");
}
export {
  applySourceTextEffects
};
