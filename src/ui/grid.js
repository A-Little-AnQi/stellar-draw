function sourceGridLayout(group, size, children) {
  const f = group.fields;
  if (group.parseMode !== "exact" || !f) throw new Error("GridLayoutGroup 字段未完整解析");
  const p = f.m_Padding, cell = f.m_CellSize, spacing = f.m_Spacing;
  if (![p, cell, spacing].every((v, i) => Array.isArray(v) && v.length === (i === 0 ? 4 : 2) && v.every(Number.isFinite)) || ![0, 1, 2].includes(f.m_Constraint) || ![0, 1].includes(f.m_StartAxis) || ![0, 1, 2, 3].includes(f.m_StartCorner) || !Number.isInteger(f.m_ChildAlignment) || f.m_ChildAlignment < 0 || f.m_ChildAlignment > 8 || !Number.isSafeInteger(f.m_ConstraintCount) || f.m_ConstraintCount < 1 || cell.some((v) => v < 0)) {
    throw new Error("GridLayoutGroup 原始布局参数无效");
  }
  const count = children.length;
  if (!count) return { group, children: new Map() };
  let nx, ny;
  if (f.m_Constraint === 1) {
    nx = f.m_ConstraintCount;
    ny = Math.ceil(count / nx - 1e-3);
  } else if (f.m_Constraint === 2) {
    ny = f.m_ConstraintCount;
    nx = Math.ceil(count / ny - 1e-3);
  } else {
    [nx, ny] = size.map((length, axis) => cell[axis] + spacing[axis] <= 0 ? 2147483647 : Math.max(1, Math.floor((length - p[axis * 2] - p[axis * 2 + 1] + spacing[axis] + 1e-3) / (cell[axis] + spacing[axis]))));
  }
  const main = f.m_StartAxis === 0 ? nx : ny;
  const actual = f.m_StartAxis === 0 ? [Math.max(1, Math.min(nx, count)), Math.max(1, Math.min(ny, Math.ceil(count / main)))] : [Math.max(1, Math.min(nx, Math.ceil(count / main))), Math.max(1, Math.min(ny, count))];
  const start = size.map((length, axis) => {
    const required = actual[axis] * cell[axis] + (actual[axis] - 1) * spacing[axis];
    const align = (axis === 0 ? f.m_ChildAlignment % 3 : Math.floor(f.m_ChildAlignment / 3)) / 2;
    return p[axis * 2] + (length - p[axis * 2] - p[axis * 2 + 1] - required) * align;
  });
  return { group, children: new Map(children.map((child, index) => {
    let x = f.m_StartAxis === 0 ? index % main : Math.floor(index / main);
    let y = f.m_StartAxis === 0 ? Math.floor(index / main) : index % main;
    if (f.m_StartCorner % 2 === 1) x = actual[0] - 1 - x;
    if (Math.floor(f.m_StartCorner / 2) === 1) y = actual[1] - 1 - y;
    const left = start[0] + (cell[0] + spacing[0]) * x;
    const top = start[1] + (cell[1] + spacing[1]) * y;
    return [child.pointer, {
      ...child,
      anchorMin: [0, 1],
      anchorMax: [0, 1],
      sizeDelta: [...cell],
      anchoredPosition: [left + cell[0] * child.pivot[0], -top - cell[1] * (1 - child.pivot[1])]
    }];
  })) };
}
export {
  sourceGridLayout
};
