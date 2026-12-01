const enabled = (w) => w.enabled !== false && ![0, false].includes(w.header?.m_Enabled);
const inert = new Set([
  "RectTransform",
  "CanvasRenderer",
  "CanvasGroup",
  "Animator",
  "Canvas",
  "Outline",
  "Shadow",
  "MihoyoText",
  "MonoLocalizedText",
  "ContentSizeFitter",
  "AspectRatioFitter"
]);
function createSourceLayoutMetrics(nodes, assets, texts, referencePixelsPerUnit) {
  const cache = new Map(), pending = new Set(), widths = new Map();
  const children = (node) => (node.children ?? []).map((id) => nodes.get(id)).filter((child) => child && child.active !== false && !child.widgets?.some((w) => w.class === "LayoutElement" && enabled(w) && w.fields?.m_IgnoreLayout === 1));
  function measure(node, axis) {
    const key = `${node.pointer}/${axis}/${axis === 1 ? widths.get(node.pointer) : ""}`;
    if (cache.has(key)) return cache.get(key);
    if (pending.has(key)) throw new Error("源布局度量出现循环");
    pending.add(key);
    try {
      const widgets = (node.widgets ?? []).filter(enabled);
      const candidates = [];
      for (const widget of widgets) {
        if (widget.class === "LayoutElement") {
          if (widget.parseMode !== "exact") return null;
          const f = widget.fields, suffix = axis === 0 ? "Width" : "Height";
          candidates.push({
            priority: f.m_LayoutPriority,
            values: ["Min", "Preferred", "Flexible"].map((name) => f[`m_${name}${suffix}`])
          });
        } else if (widget.class === "Text") {
          const input = texts.get(node.pointer);
          if (!input) return null;
          candidates.push({ priority: 0, values: [input.min[axis], axis === 1 && input.heightForWidth && widths.has(node.pointer) ? input.heightForWidth(widths.get(node.pointer)) : input.preferred[axis], input.flexible[axis]] });
        } else if (widget.class === "Image") {
          if (widget.parseMode !== "exact") return null;
          const f = widget.fields, sprite = assets.sprites[f.m_Sprite];
          if (sprite && !(referencePixelsPerUnit > 0)) return null;
          const ppu = sprite ? sprite.pixelsToUnits / referencePixelsPerUnit : 1;
          if (!(ppu > 0) || ![0, 1].includes(f.m_Type)) return null;
          const min = sprite && f.m_Type === 1 ? (sprite.border[axis] + sprite.border[axis + 2]) / ppu : 0;
          candidates.push({ priority: 0, values: [min, sprite ? sprite.rect[axis + 2] / ppu : 0, 0] });
        } else if (widget.class === "GridLayoutGroup") {
          if (widget.parseMode !== "exact") return null;
          const f = widget.fields, n = children(node).length, p = f.m_Padding;
          if (![1, 2].includes(f.m_Constraint)) return null;
          const columns = f.m_Constraint === 1 ? f.m_ConstraintCount : Math.ceil(n / f.m_ConstraintCount - 1e-3);
          const rows = f.m_Constraint === 2 ? f.m_ConstraintCount : Math.ceil(n / f.m_ConstraintCount - 1e-3);
          const count = axis === 0 ? columns : rows;
          const size = p[axis * 2] + p[axis * 2 + 1] + count * (f.m_CellSize[axis] + f.m_Spacing[axis]) - f.m_Spacing[axis];
          candidates.push({ priority: 0, values: [size, size, 0] });
        } else if (["HorizontalLayoutGroup", "VerticalLayoutGroup"].includes(widget.class)) {
          if (widget.parseMode !== "exact") return null;
          const f = widget.fields, groupChildren = children(node), main = widget.class === "HorizontalLayoutGroup" ? 0 : 1;
          if (axis === 1 && widths.has(node.pointer) && groupChildren.length) {
            const width = widths.get(node.pointer), space = width - f.m_Padding[0] - f.m_Padding[1];
            const metrics = groupChildren.map((child) => measure(child, 0));
            if (metrics.every(Boolean)) {
              if (main === 0) {
                const min = metrics.reduce((s, m) => s + m[0], 0) + f.m_Spacing * (metrics.length - 1);
                const preferred = metrics.reduce((s, m) => s + m[1], 0) + f.m_Spacing * (metrics.length - 1);
                const flexible = metrics.reduce((s, m) => s + Math.max(m[2], f.m_ChildForceExpandWidth), 0);
                const blend = preferred === min ? 0 : Math.max(0, Math.min(1, (space - min) / (preferred - min)));
                const stretch = space > preferred && flexible > 0 ? (space - preferred) / flexible : 0;
                groupChildren.forEach((child, i) => widths.set(child.pointer, metrics[i][0] + (metrics[i][1] - metrics[i][0]) * blend + Math.max(metrics[i][2], f.m_ChildForceExpandWidth) * stretch));
              } else groupChildren.forEach((child, i) => widths.set(child.pointer, Math.max(metrics[i][0], Math.min(space, Math.max(metrics[i][2], f.m_ChildForceExpandWidth) > 0 ? width : metrics[i][1]))));
            }
          }
          const padding = f.m_Padding[axis * 2] + f.m_Padding[axis * 2 + 1];
          const total = [padding, padding, 0];
          for (const child of groupChildren) {
            const control = axis === 0 ? f.m_ChildControlWidth : f.m_ChildControlHeight;
            const input = control ? measure(child, axis) : [child.sizeDelta[axis], child.sizeDelta[axis], 0];
            if (!input) return null;
            const values2 = [...input];
            values2[2] = Math.max(values2[2], axis === 0 ? f.m_ChildForceExpandWidth : f.m_ChildForceExpandHeight);
            if (axis === main) {
              total[0] += values2[0] + f.m_Spacing;
              total[1] += values2[1] + f.m_Spacing;
              total[2] += values2[2];
            } else {
              total[0] = Math.max(total[0], values2[0] + padding);
              total[1] = Math.max(total[1], values2[1] + padding);
              total[2] = Math.max(total[2], values2[2]);
            }
          }
          if (axis === main && groupChildren.length) {
            total[0] -= f.m_Spacing;
            total[1] -= f.m_Spacing;
          }
          total[1] = Math.max(total[0], total[1]);
          candidates.push({ priority: 0, values: total });
        } else if (!inert.has(widget.class) && widget.class !== "Button" && !widget.class.startsWith("Mono")) return null;
      }
      const values = [0, 1, 2].map((lane) => {
        let priority = -Infinity, value = 0;
        for (const candidate of candidates) {
          const n = candidate.values[lane];
          if (!Number.isFinite(n) || n < 0 || candidate.priority < priority) continue;
          if (candidate.priority > priority) {
            priority = candidate.priority;
            value = n;
          } else value = Math.max(value, n);
        }
        return value;
      });
      values[1] = Math.max(values[0], values[1]);
      cache.set(key, values);
      return values;
    } finally {
      pending.delete(key);
    }
  }
  measure.setWidth = (node, width) => widths.set(node.pointer, width);
  return measure;
}
export {
  createSourceLayoutMetrics
};
