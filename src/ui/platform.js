import { journalsMatched } from "./canvas.js";
const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function platformForPanel(input, ui, uiSha256, panel, hostCase) {
  if (!input?.pageBindings?.[panel.root] || hostCase === null) return null;
  const env = input.hostCase, binding = input.pageBindings[panel.root];
  if (input.format !== "stellar-draw/ui-platform-inputs/1" || input.sourceUiSha256 !== uiSha256 || input.clientExeSha256 !== ui.generator?.inputs?.clientPanelsManifest?.client?.exeSha256 || env?.id !== hostCase || env["Application.isPlaying"] !== true || env.IsCloudGame !== false || env.GetCloudServerPlatformType?.found !== false || !env.originalPlatformProof?.passesMatched || !env.originalModeArithmeticSegments?.length || env.originalModeArithmeticSegments.some((p) => !p.passesMatched) || env.fakeClassHeadersCreated !== false || !journalsMatched(env.journals) || !binding.activationProven || binding.conditionalHostCase !== hostCase || binding.mode !== env.mode || !binding.proof?.passesMatched || !journalsMatched(binding.journals) || !binding.isPlaying?.runtimeCaseState || !binding.isPlaying.includedInActorCpuTrace) {
    throw new Error("原平台显隐与当前 UI/运行环境/CPU证明不符");
  }
  const nodes = new Map(Object.values(panel.nodes).map((node) => [node.pointer, node]));
  const script = Object.values(panel.nodes).flatMap((node) => node.widgets ?? []).filter((widget) => widget.pointer === binding.sourceScript);
  if (script.length !== 1 || script[0].class !== "MonoElementSwitch" || script[0].sourceSha256 !== binding.sourceSha256 || script[0].bytes !== binding.sourceBytes || binding.groups?.length !== binding.sourceGroupCount || !digest(binding.sourceGroupsSha256)) {
    throw new Error("平台显隐原脚本或原分组身份不符");
  }
  const objects = new Map();
  for (const [reference, source] of Object.entries(binding.components)) {
    const node = nodes.get(reference);
    if (!node || node.gameObject !== source.gameObject || node.active !== source.active || source.component !== reference || !digest(source.sourceSha256)) throw new Error("平台显隐的原 Transform/GO 不符");
    objects.set(source.gameObject, source.active);
  }
  for (const group of binding.groups) {
    if (!Array.isArray(group.variants) || group.variants.some((ref) => ref !== null && !binding.components[ref]) || group.mobileJoystickVariant !== null && !binding.components[group.mobileJoystickVariant]) {
      throw new Error("平台显隐包含未绑定的原分组引用");
    }
  }
  for (const event of binding.events) {
    if (!objects.has(event.gameObject) || typeof event.active !== "boolean") throw new Error("原平台事件越出源对象范围");
    objects.set(event.gameObject, event.active);
  }
  if (Object.keys(binding.finalActive).length !== objects.size || [...objects].some(([pointer, active]) => binding.finalActive[pointer] !== active)) {
    throw new Error("平台最终显隐与原事件链不符");
  }
  return {
    objects,
    hostCase,
    eventCount: binding.events.length,
    sourceScript: binding.sourceScript,
    fullModeSelectorExecuted: env.fullModeSelectorExecuted,
    sourceCloudRegistryExecuted: env.sourceCloudRegistryExecuted,
    scope: input.scope
  };
}
export {
  platformForPanel
};
