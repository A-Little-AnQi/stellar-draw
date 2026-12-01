function sourceAspectPose(node, parentSize, input, panel, report) {
  const fitters = (node.widgets ?? []).filter((w) => w.class === "AspectRatioFitter" && w.header?.m_Enabled !== 0);
  if (!fitters.length) return node;
  if (fitters.length !== 1) throw new Error("源节点有多个 AspectRatioFitter");
  const widget = fitters[0], record = input?.instances?.[widget.sourcePointer ?? widget.pointer];
  if (input?.format !== "stellar-draw/ui-aspect-inputs/1" || !record || record.panel !== (node.sourcePanel ?? panel.root) || record.node !== (node.sourcePointer ?? node.pointer) || record.sourceSha256 !== widget.sourceSha256 || record.sourceBytes !== widget.bytes) {
    throw new Error("原 AspectRatioFitter 参数/对象身份缺失");
  }
  if (record.fields.m_AspectMode === 0) return node;
  if (record.rule !== "height-controls-width" || !record.replay?.passesMatched || record.outputAxis !== 0 || !Number.isFinite(record.fields.m_AspectRatio) || record.fields.m_AspectRatio <= 0) {
    throw new Error(record.gap ?? "此原 AspectRatioFitter 分支尚未回放");
  }
  const height = Math.fround(parentSize[1] * (node.anchorMax[1] - node.anchorMin[1]) + node.sizeDelta[1]);
  const width = Math.fround(height * record.fields.m_AspectRatio);
  const delta = Math.fround(width - parentSize[0] * (node.anchorMax[0] - node.anchorMin[0]));
  report.push({
    node: node.pointer,
    component: widget.pointer,
    rule: record.rule,
    aspectRatio: record.fields.m_AspectRatio,
    width,
    height,
    sourceReplaySha256: record.replay.sha256
  });
  return { ...node, sizeDelta: [delta, node.sizeDelta[1]] };
}
export {
  sourceAspectPose
};
