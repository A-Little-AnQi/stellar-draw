function sourceD3DVertex(code) {
  const entry = code.lastIndexOf("@vertex");
  if (entry < 0) throw new Error("原3D顶点程序没有唯一入口");
  const body = code.slice(entry);
  const flip = /\s*let (_e\d+) = o0_\.y;\s*o0_\.y = -\(\1\);/g;
  if ([...body.matchAll(flip)].length !== 1) throw new Error("3D顶点转换的坐标适配边界不唯一");
  return code.slice(0, entry) + body.replace(flip, "");
}
export {
  sourceD3DVertex
};
