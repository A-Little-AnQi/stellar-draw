import { fetchAsset } from "../assets.js";
let convention;
async function loadGpuDepth(client) {
  const response = await fetchAsset("/data/gpu-depth-convention.json");
  if (!response.ok) throw new Error("原GPU深度约定读取失败");
  const packet = await response.json();
  const exe = Object.entries(packet.client).filter(([path]) => /\.exe$/i.test(path));
  if (packet.format !== "stellar-draw/gpu-depth-convention/1" || exe.length !== 1 || exe[0][1] !== client.exeSha256 || packet.normalD3D11Caps.d3d11CapsE0 !== 0 || packet.normalD3D11Caps.retainedOriginalObserved["caps+0xe1"] !== 1 || packet.depthClear.defaultFarClear.hardwareOutputDepth !== 0) throw new Error("原D3D11深度约定未匹配当前客户端");
  convention = packet;
  return { reversedZ: true, renderTextureYSelectionProven: false, source: packet.format };
}
function requireConvention() {
  if (!convention) throw new Error("原GPU深度约定尚未加载");
  return convention;
}
function gpuProjectionFromGL(matrix) {
  requireConvention();
  const result = matrix.slice();
  for (const column of [0, 4, 8, 12]) result[column + 2] = Math.fround(Math.fround(matrix[column + 3] - matrix[column + 2]) * 0.5);
  return result;
}
function gpuDepthCompare(input) {
  const rule = requireConvention();
  const value = rule.compare.reversedInputEnumSwap[String(input)] ?? input;
  const result = ["always", "never", "less", "equal", "less-equal", "greater", "not-equal", "greater-equal", "always"][value];
  if (!result) throw new Error("原深度比较枚举未支持");
  return result;
}
function farClearDepth() {
  return requireConvention().depthClear.defaultFarClear.hardwareOutputDepth;
}
function gpuZBufferParams(near, far) {
  requireConvention();
  const ratio = Math.fround(Math.fround(far / near) - 1);
  return [ratio, 1, Math.fround(ratio / far), Math.fround(1 / far)];
}
export {
  farClearDepth,
  gpuDepthCompare,
  gpuProjectionFromGL,
  gpuZBufferParams,
  loadGpuDepth
};
