const enabled = (widget) => widget.enabled !== false && ![false, 0].includes(widget.header?.m_Enabled);
const knownNonLayout = new Set([
  "CanvasRenderer",
  "RectTransform",
  "CanvasGroup",
  "Animator",
  "Canvas",
  "Button",
  "Outline",
  "Shadow",
  "Mask",
  "RectMask2D"
]);
function explicitMetrics(child, axis) {
  const widgets = (child.widgets ?? []).filter(enabled);
  if (widgets.some((w) => !knownNonLayout.has(w.class) && !["LayoutElement", "Image", "Text"].includes(w.class))) return null;
  const elements = widgets.filter((w) => w.class === "LayoutElement");
  if (elements.some((w) => w.parseMode !== "exact" || !Number.isInteger(w.fields?.m_LayoutPriority))) return null;
  const suffix = axis === 0 ? "Width" : "Height";
  function property(name) {
    let priority = -Infinity, value = 0, found = false;
    for (const widget of elements) {
      const candidate = widget.fields[`m_${name}${suffix}`], p = widget.fields.m_LayoutPriority;
      if (!Number.isFinite(candidate)) return null;
      if (candidate < 0 || p < priority) continue;
      if (p > priority) {
        value = candidate;
        priority = p;
      } else value = Math.max(value, candidate);
      found = true;
    }
    return { value, found };
  }
  const min = property("Min"), preferred = property("Preferred"), flexible = property("Flexible");
  if (!min || !preferred?.found || !flexible) return null;
  if (widgets.some((w) => w.class === "Text") && !min.found) return null;
  if (widgets.some((w) => ["Image", "Text"].includes(w.class)) && elements.filter((w) => w.fields[`m_Preferred${suffix}`] >= 0).some((w) => w.fields.m_LayoutPriority <= 0)) return null;
  return [min.value, Math.max(min.value, preferred.value), flexible.value];
}
function sourceLinearLayout(group, size, children, metricProvider = null) {
  const f = group.fields, p = f.m_Padding;
  const main = group.class === "HorizontalLayoutGroup" ? 0 : 1;
  const control = [f.m_ChildControlWidth, f.m_ChildControlHeight];
  const expand = [f.m_ChildForceExpandWidth, f.m_ChildForceExpandHeight];
  if (![...control, ...expand].every((v) => [0, 1].includes(v))) throw new Error("原 LayoutGroup 布尔字段无效");
  const metrics = new Map();
  for (const child of children) {
    const axes = [];
    for (let axis = 0; axis < 2; axis++) {
      const values = control[axis] ? metricProvider ? metricProvider(child, axis) : explicitMetrics(child, axis) : [child.sizeDelta[axis], child.sizeDelta[axis], 0];
      if (!values) return null;
      axes.push([values[0], values[1], Math.max(values[2], expand[axis])]);
    }
    metrics.set(child.pointer, axes);
  }
  const poses = new Map(children.map((child) => [child.pointer, { position: [0, 0], size: [...child.sizeDelta] }]));
  for (let axis = 0; axis < 2; axis++) {
    const edge = p[axis * 2], padding = edge + p[axis * 2 + 1];
    const align = (axis === 0 ? f.m_ChildAlignment % 3 : Math.floor(f.m_ChildAlignment / 3)) / 2;
    const start = (required) => edge + (size[axis] - padding - required) * align;
    if (axis !== main) {
      for (const child of children) {
        const [min, preferred, flexible] = metrics.get(child.pointer)[axis];
        const length = Math.max(min, Math.min(size[axis] - padding, flexible > 0 ? size[axis] : preferred));
        const pose = poses.get(child.pointer);
        pose.position[axis] = start(length) + (control[axis] ? 0 : (length - child.sizeDelta[axis]) * align);
        if (control[axis]) pose.size[axis] = length;
      }
    } else {
      const total = [padding, padding, 0];
      for (const child of children) {
        const values = metrics.get(child.pointer)[axis];
        total[0] += values[0] + f.m_Spacing;
        total[1] += values[1] + f.m_Spacing;
        total[2] += values[2];
      }
      if (children.length) {
        total[0] -= f.m_Spacing;
        total[1] -= f.m_Spacing;
      }
      total[1] = Math.max(total[0], total[1]);
      const lerp = total[0] === total[1] ? 0 : Math.max(0, Math.min(1, (size[axis] - total[0]) / (total[1] - total[0])));
      const stretch = size[axis] > total[1] && total[2] > 0 ? (size[axis] - total[1]) / total[2] : 0;
      let cursor = total[2] === 0 && total[1] < size[axis] ? start(total[1] - padding) : edge;
      for (const child of children) {
        const [min, preferred, flexible] = metrics.get(child.pointer)[axis];
        const length = min + (preferred - min) * lerp + flexible * stretch;
        const pose = poses.get(child.pointer);
        pose.position[axis] = cursor + (control[axis] ? 0 : (length - child.sizeDelta[axis]) * align);
        if (control[axis]) pose.size[axis] = length;
        cursor += length + f.m_Spacing;
      }
    }
  }
  return { group, children: new Map(children.map((child) => {
    const pose = poses.get(child.pointer), [left, top] = pose.position, [width, height] = pose.size;
    return [child.pointer, {
      ...child,
      anchorMin: [0, 1],
      anchorMax: [0, 1],
      sizeDelta: pose.size,
      anchoredPosition: [left + width * child.pivot[0], -top - height * (1 - child.pivot[1])]
    }];
  })) };
}
export {
  sourceLinearLayout
};
