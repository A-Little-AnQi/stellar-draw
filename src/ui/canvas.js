import { fetchAsset } from "../assets.js";

const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
async function applyCanvasResolution(input, platform, ui) {
  const response = await fetchAsset("/data/ui-resolution.json");
  if (!response.ok) throw new Error("页面参考分辨率缺失");
  const runtime = await response.json();
  if (runtime.format !== "stellar-draw/ui-resolution/1" ||
      runtime.clientExeSha256 !== ui.generator?.inputs?.clientPanelsManifest?.client?.exeSha256 ||
      runtime.mode !== platform.hostCase.mode || !digest(runtime.proofSha256) ||
      !Array.isArray(runtime.referenceResolution) || runtime.referenceResolution.length !== 2 ||
      !runtime.referenceResolution.every(value => Number.isFinite(value) && value > 0)) {
    throw new Error("页面参考分辨率与当前资源或平台不符");
  }
  return { ...input, pageBindings: Object.fromEntries(Object.entries(input.pageBindings).map(([name, binding]) =>
    [name, { ...binding, referenceResolution: [...runtime.referenceResolution],
      sourceScalerParameters: binding.sourceScalerParameters && { ...binding.sourceScalerParameters,
        m_ReferenceResolution: [...runtime.referenceResolution] } }])) };
}
function journalsMatched(rows) {
  return Array.isArray(rows) && rows.length >= 2 && rows.length % 2 === 0 && rows.every((row, index) => row.attempt === index % 2 && digest(row.sha256) && digest(row.summary?.sha256) && (index % 2 === 0 || row.sha256 === rows[index - 1].sha256 && row.summary.sha256 === rows[index - 1].summary.sha256));
}
function canvasRuntimeForPanel(input, ui, uiSha256, panel) {
  if (!input?.pageBindings?.[panel.root]) return null;
  const binding = input.pageBindings[panel.root];
  if (input.format !== "stellar-draw/ui-canvas-runtime-inputs/1" || input.sourceUiSha256 !== uiSha256 || input.sourceUiFormat !== ui.format || !input.actualPagePpuProven || !binding.actualPagePpuProven || input.clientExeSha256 !== ui.generator?.inputs?.clientPanelsManifest?.client?.exeSha256 || binding.rootNode !== panel.rootNode || binding.constructorFieldDependencyProven !== true || !digest(input.researchEvidenceSha256) || !digest(input.constructorDataflowSha256)) {
    throw new Error("页面 Canvas 参数与原 UI/客户端/挂载证明不符");
  }
  const value = binding.referencePixelsPerUnit;
  const word = new DataView(new ArrayBuffer(4));
  word.setFloat32(0, value, true);
  if (!(value > 0) || !Number.isFinite(value) || word.getUint32(0, true) !== binding.referencePixelsPerUnitBits || typeof binding.pixelPerfect !== "boolean" || !binding.parentProofs?.length || binding.parentProofs.some((p) => p.pageRoot !== panel.rootNode || p.worldPositionStays !== false || !journalsMatched(p.journals))) {
    throw new Error("页面 Canvas 原父链或 PPU 位值缺失");
  }
  const nodes = new Map(Object.values(panel.nodes).map((node) => [node.pointer, node]));
  for (const [pointer, candidate] of Object.entries(binding.canvases)) {
    const canvas = nodes.get(candidate.node)?.widgets?.find((w) => w.class === "Canvas" && w.pointer === pointer);
    if (!canvas || !canvas.nativeReadProof?.roundtripMatched || candidate.sourceSha256 !== canvas.nativeReadProof.sourceSha256 || candidate.sourceRenderMode !== canvas.m_RenderMode || candidate.sourceOverrideSorting !== canvas.m_OverrideSorting || !candidate.nativeReadProof?.passesMatched || candidate.nativeReadProof.consumedBytes !== canvas.nativeReadProof.bytes || !journalsMatched(candidate.nativeReadProof.journals) || !candidate.getterProof?.passesMatched || !journalsMatched(candidate.getterProof.journals) || !candidate.pixelPerfectProof?.passesMatched || !journalsMatched(candidate.pixelPerfectProof.journals) || candidate.referencePixelsPerUnit !== value || candidate.pixelPerfect !== binding.pixelPerfect) {
      throw new Error("页面 Canvas 原件、原生读取或继承 getter 身份不符");
    }
  }
  return binding;
}
export {
  applyCanvasResolution,
  canvasRuntimeForPanel,
  journalsMatched
};
