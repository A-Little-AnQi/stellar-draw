import { createClipSampler } from "../rendering/clip-sampler.js";
function crc32(value) {
  let crc = 4294967295;
  for (const byte of new TextEncoder().encode(value)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc >>> 1 ^ (crc & 1 ? 3988292384 : 0);
  }
  return (crc ^ 4294967295) >>> 0;
}
const properties = new Map([
  ["m_Alpha", "alpha"],
  ["m_AnchoredPosition.x", "x"],
  ["m_AnchoredPosition.y", "y"],
  ["m_EffectColor.a", "outlineAlpha"],
  ["m_Color.a", "imageAlpha"],
  ["m_IsActive", "active"],
  ["m_Enabled", "imageEnabled"],
  ["m_Sprite", "imageSprite"],
  ["m_Color.r", "imageRed"],
  ["m_Color.g", "imageGreen"],
  ["m_Color.b", "imageBlue"],
  ["m_SizeDelta.x", "width"],
  ["m_SizeDelta.y", "height"],
  ["m_AnchorMin.x", "anchorMinX"],
  ["m_AnchorMin.y", "anchorMinY"],
  ["m_AnchorMax.x", "anchorMaxX"],
  ["m_AnchorMax.y", "anchorMaxY"],
  ["m_Pivot.x", "pivotX"],
  ["m_Pivot.y", "pivotY"],
  ["m_Interactable", "interactable"],
  ["m_BlocksRaycasts", "blocksRaycasts"]
].map(([name, semantic]) => [crc32(name), { name, semantic, size: 1 }]));
function property(binding) {
  if (binding.class === "Transform" && (binding.customType === 0 || binding.customType === 4 && binding.attribute === 4)) {
    return {
      name: ["position", "rotation", "scale", "euler"][binding.attribute - 1],
      semantic: ["position", "rotation", "scale", "euler"][binding.attribute - 1],
      size: [3, 4, 3, 3][binding.attribute - 1]
    };
  }
  const known = properties.get(binding.attribute);
  if (known) {
    if (known.semantic === "imageSprite" && !(binding.isPPtr && binding.scriptClass === "UnityEngine.UI.Image")) {
      return { ...known, semantic: "unresolved" };
    }
    if (["imageAlpha", "imageRed", "imageGreen", "imageBlue"].includes(known.semantic) && !["UnityEngine.UI.Image", "UnityEngine.UI.Text"].includes(binding.scriptClass)) {
      return { ...known, semantic: "unresolved" };
    }
    if (known.semantic === "imageEnabled" && !(binding.class === "MonoBehaviour" && binding.customType === 24 && binding.scriptClass === "UnityEngine.UI.Image")) {
      return { ...known, semantic: "unresolved" };
    }
    return known;
  }
  if (binding.channelWidth === 1) {
    return { name: `${binding.class}/${binding.attribute}`, semantic: "unresolved", size: 1 };
  }
  if (["CanvasGroup", "RectTransform", "MonoBehaviour", "GameObject"].includes(binding.class) && [0, 28].includes(binding.customType) && !binding.isPPtr && !binding.isInt) {
    return { name: `${binding.class}/${binding.attribute}`, semantic: "unresolved", size: 1 };
  }
}
function normalizeClip(source) {
  if (!Number.isFinite(source.start) || !Number.isFinite(source.stop) || source.stop < source.start) {
    throw new Error("原始 UI 动画时间范围不完整");
  }
  if (source.denseCount && (!Number.isFinite(source.denseRate) || !Number.isFinite(source.denseStart))) {
    throw new Error("原始 UI 动画缺少 denseRate/denseStart");
  }
  return {
    ...source,
    stream: source.streamBase64 ?? source.stream,
    dense: source.denseBase64 ?? source.dense,
    constants: source.constantsBase64 ?? source.constants,

    denseRate: source.denseCount ? source.denseRate : 0,
    denseStart: source.denseCount ? source.denseStart : 0
  };
}
function completeRead(proof) {
  return proof?.roundtripMatched === true && Number.isSafeInteger(proof.bytes) && proof.bytes > 0 && (proof.consumed === void 0 || proof.consumed === proof.bytes) && proof.schemaReplay?.passesMatched === true;
}
function sourceNodes(panel) {
  return new Map(Object.values(panel.nodes).map((node) => [node.pointer, node]));
}
function relativePath(nodes, pointer, root) {
  const names = [], visited = new Set();
  for (let node = nodes.get(pointer); node; node = nodes.get(node.father)) {
    if (visited.has(node.pointer)) throw new Error("原始 Animator 层级出现循环");
    visited.add(node.pointer);
    if (node.pointer === root) return names.reverse().join("/");
    names.push(node.name);
  }
  return null;
}
function selectSourceControllerLayers(controller, choices, animatorRoot, { intParameters = new Map(), triggerParameters = new Set() } = {}) {
  if (!controller?.nativeFields?.m_Controller || !Array.isArray(controller.clipRefs)) {
    throw new Error("源 Animator Controller 未完整读取");
  }
  const names = new Map(controller.nativeFields.m_TOS);
  const data = controller.nativeFields.m_Controller;
  const values = data.m_Values.data.m_ValueArray;
  const parameters = new Map();
  const triggers = new Set();
  for (const [name, value] of intParameters) {
    const found = values.filter((p) => names.get(p.m_ID) === name);
    if (found.length !== 1 || found[0].m_Type !== 1) throw new Error(`源整型动画参数不唯一或非整型：${name}`);
    if (found[0].m_ID !== crc32(name)) throw new Error(`源动画参数哈希与名称不符：${name}`);
    parameters.set(found[0].m_ID, value);
  }
  for (const name of triggerParameters) {
    const found = values.filter((p) => names.get(p.m_ID) === name);
    if (found.length !== 1 || found[0].m_Type !== 9) throw new Error(`源触发动画参数不唯一或非触发：${name}`);
    if (found[0].m_ID !== crc32(name)) throw new Error(`源动画参数哈希与名称不符：${name}`);
    triggers.add(found[0].m_ID);
  }
  const unboundTriggers = [...new Set(values.filter((p) => p.m_Type === 9).map((p) => names.get(p.m_ID)).filter((name) => !triggerParameters.has(name)))];
  const selected = [];
  for (const [index, layer] of data.m_LayerArray.entries()) {
    const config = layer.data;
    if (config["(int&)m_LayerBlendingMode"] !== 0) throw new Error("此源动画层不是覆盖混合");
    if (index > 0 && config.m_DefaultWeight === 0) continue;
    if (index > 0 && config.m_DefaultWeight !== 1) throw new Error("源动画层含未接通权重");
    const machine = data.m_StateMachineArray[config.m_StateMachineIndex].data;
    const transitions = [
      ...machine.m_AnyStateTransitionConstantArray,
      ...machine.m_StateConstantArray[machine.m_DefaultState].data.m_TransitionConstantArray
    ].map((x) => x.data).filter((t) => t.m_ConditionConstantArray.length && t.m_ConditionConstantArray.every(({ data: c }) => c.m_ConditionMode === 6 && parameters.has(c.m_EventID) && parameters.get(c.m_EventID) === c.m_EventThreshold || c.m_ConditionMode === 1 && triggers.has(c.m_EventID)));
    if (transitions.length > 1) throw new Error("源状态存在多个满足的分支");
    const transition = transitions[0];
    if (transition && (transition.m_TransitionDuration !== 0 || transition.m_TransitionOffset !== 0 || transition.m_HasExitTime)) {
      throw new Error("源状态有未接通的过渡混合");
    }
    const state = machine.m_StateConstantArray[transition?.m_DestinationState ?? machine.m_DefaultState].data;
    if (!state.m_BlendTreeConstantArray.length) continue;
    if (state.m_BlendTreeConstantArray.length !== 1) throw new Error("源状态含多棵BlendTree");
    const nodes = state.m_BlendTreeConstantArray[0].data.m_NodeArray;
    if (nodes.length !== 1 || nodes[0].data.m_ChildIndices.length) throw new Error("源状态不是单一原Clip");
    const clip = controller.clipRefs[nodes[0].data.m_ClipID];
    const choice = choices.find((a) => a.clipId === clip && a.animatorRoot === animatorRoot);
    if (!choice) throw new Error("源状态Clip未归属此Animator");
    selected.push({
      ...choice,
      sourceState: names.get(state.m_NameID),
      speed: state.m_Speed,
      loop: state.m_Loop,
      layer: names.get(config.m_Binding),
      sourceDefaultState: !transition
    });
  }
  return { layers: selected, unboundTriggers };
}
function sourceUiAnimationOptions(clips, controllers, panel) {
  const nodes = sourceNodes(panel);
  const choices = new Map();
  for (const [clipId, clip] of Object.entries(clips)) {
    if (clip.sourceAnimatorRoots !== void 0) {
      if (!Array.isArray(clip.sourceAnimatorRoots)) throw new Error("原始动画所属 Animator 列表无效");
      for (const owner of clip.sourceAnimatorRoots.filter((item) => item.panelRoot === panel.root)) {
        const node = nodes.get(owner.animatorRoot);
        const animator = node?.widgets?.find((widget) => widget.class === "Animator" && widget.pointer === owner.animator);
        const controller = controllers[owner.controller];
        if (!node || !animator || animator.controller !== owner.controller || !completeRead(animator.nativeReadProof) || !completeRead(controller?.nativeReadProof) || !Array.isArray(controller.clipRefs) || !controller.clipRefs.includes(clipId)) {
          throw new Error("原始 Animator→Controller→Clip 所属关系或完整读取证明不符");
        }
        const id = JSON.stringify([clipId, owner.animatorRoot]);
        const choice = {
          id,
          clipId,
          name: clip.name,
          label: `${clip.name} @ ${node.name}`,
          animatorRoot: owner.animatorRoot,
          animatorName: node.name,
          animator: owner.animator,
          controller: owner.controller,
          panelRoot: panel.root,
          rootPath: relativePath(nodes, owner.animatorRoot, panel.rootNode),
          start: clip.start,
          stop: clip.stop,
          ownership: "native Animator/Controller references"
        };
        if (choices.has(id) && choices.get(id).controller !== choice.controller) {
          throw new Error("一个原始 Animator 关联了两个不同的 Controller");
        }
        choices.set(id, choice);
      }
    } else if (clip.bindings.some((binding) => binding.sourcePaths?.some((path) => nodes.has(path.node)))) {
      choices.set(clipId, {
        id: clipId,
        clipId,
        name: clip.name,
        label: `${clip.name} @ 未提供源 Animator`,
        animatorRoot: null,
        animatorName: null,
        controller: null,
        start: clip.start,
        stop: clip.stop,
        ownership: "legacy explicit sourcePaths; Animator ownership unproven"
      });
    }
  }
  return [...choices.values()];
}
async function createSourceUiMotion(device, clips, panel, mounted, applyPose, controllers = {}) {
  const bindClip = await createClipSampler(device);
  const prepared = new Map();
  const compiled = new Map();
  const nodes = sourceNodes(panel);
  const choices = new Map(sourceUiAnimationOptions(clips, controllers, panel).map((choice) => [choice.id, choice]));
  const report = {
    scope: "",
    clip: null,
    name: null,
    time: null,
    playing: false,
    applied: [],
    gaps: []
  };
  let queue = Promise.resolve();
  let closed = false;
  let playback = 0;
  let activeClip = null;
  let layerStackKey = null;
  function resetNodes(root = null) {
    for (const entry of mounted.values()) {
      if (root !== null && relativePath(nodes, entry.node.pointer, root) === null) continue;
      applyPose(entry, entry.node);
      const group = entry.node.widgets?.find((widget) => widget.class === "CanvasGroup" && widget.enabled !== false);
      entry.element.style.opacity = Number.isFinite(group?.alpha) ? String(group.alpha) : "";
      entry.element.hidden = entry.node.active === false;
      for (const graphic of entry.graphics?.values() ?? []) graphic.reset();
    }
  }
  function prepare(id) {
    if (prepared.has(id)) return prepared.get(id);
    const choice = choices.get(id);
    if (!choice) throw new Error("找不到指定的原始 Clip@AnimatorRoot 组合");
    const original = clips[choice.clipId];
    const input = normalizeClip(original);
    const mappings = [], gaps = [];
    let channel = 0;
    for (const binding of input.bindings) {
      const prop = property(binding);
      if (!prop?.size || binding.channelWidth !== void 0 && binding.channelWidth !== prop.size) {
        throw new Error(`原始 UI 动画通道语义未识别：${binding.class}/${binding.attribute}`);
      }
      const candidates = (binding.sourcePaths ?? []).filter((path) => nodes.has(path.node) && (choice.animatorRoot === null || path.panelRoot === panel.root && path.animatorRoot === choice.animatorRoot && path.controller === choice.controller));
      if (candidates.length > 1) throw new Error("原始 UI 动画绑定在选定 AnimatorRoot 出现多个目标");
      const target = candidates[0];
      if (target && choice.animatorRoot !== null) {
        const actualPath = relativePath(nodes, target.node, choice.animatorRoot);
        if (actualPath === null || actualPath !== target.path || crc32(actualPath) !== binding.path) {
          throw new Error("原始 UI 动画目标越出选定 Animator 子树或路径哈希不符");
        }
      }
      const entry = target && mounted.get(target.node);
      const graphics = entry ? [...entry.graphics?.values() ?? []] : [];
      const graphic = graphics.length === 1 ? graphics[0] : null;
      let reason;
      if (!target) reason = "选定源 AnimatorRoot 没有此原始动画路径";
      else if (!entry) reason = "原始目标未挂载（不可见或布局尚未闭合）";
      else if (["position", "rotation", "euler", "outlineAlpha", "unresolved"].includes(prop.semantic)) reason = "此原始属性的显示消费者尚未接通";
      else if (prop.semantic === "alpha" && !entry.node.widgets?.some((widget) => widget.class === "CanvasGroup")) reason = "目标缺少原始 CanvasGroup";
      else if (["imageAlpha", "imageEnabled", "imageSprite", "imageRed", "imageGreen", "imageBlue"].includes(prop.semantic) && !graphic) reason = "目标没有唯一且已闭合几何的原始 Image";
      else if (prop.semantic === "imageEnabled" && !["UnityEngine.UI.Image", "UnityEngine.UI.Text"].includes(binding.scriptClass)) reason = "Behaviour.enabled 的原脚本类型不是已识别 Image";
      if (reason) gaps.push({
        path: target?.path ?? null,
        node: target?.node ?? null,
        attribute: prop.name,
        sourceAttribute: binding.attribute,
        reason
      });
      else mappings.push({ entry, graphic, prop, channel, path: target.path });
      channel += prop.size;
    }
    if (channel === 0) {
      if (input.streamCount || input.denseCount || input.constants) throw new Error("空动画片段的原始通道布局不符");
      const item = {
        id,
        choice,
        source: input,
        mappings,
        channel,
        empty: true,
        gaps: [...gaps, {
          node: choice.animatorRoot,
          path: "",
          attribute: "AnimationClip",
          reason: ""
        }]
      };
      prepared.set(id, item);
      return item;
    }
    if (compiled.has(choice.clipId)) {
      const shared = compiled.get(choice.clipId);
      if (shared.channel !== channel) throw new Error("共享原始片段通道数不符");
      const item = { ...shared, id, choice, mappings, gaps };
      prepared.set(id, item);
      return item;
    }
    const clip = bindClip(input);
    if (clip.channelCount !== channel) {
      clip.destroy();
      throw new Error(`原始 UI 动画通道数不匹配：${channel}/${clip.channelCount}`);
    }
    const size = Math.ceil(channel * 4 / 8) * 8;
    const resources = [];
    try {
      const time = device.createBuffer({ size: 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      resources.push(time);
      const output = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      resources.push(output);
      const read = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      resources.push(read);
      const shared = { source: input, clip, channel, time, output, read, size, resources };
      compiled.set(choice.clipId, shared);
      const item = { ...shared, id, choice, mappings, gaps };
      prepared.set(id, item);
      return item;
    } catch (error) {
      resources.forEach((resource) => resource.destroy());
      clip.destroy();
      throw error;
    }
  }
  function sample(id, requestedTime, { preserve = false } = {}) {
    const pending = queue.catch(() => null).then(async () => {
      if (closed) throw new Error("原始 UI 动画已关闭");
      const item = prepare(id);
      if (!Number.isFinite(requestedTime)) throw new Error("原始 UI 动画时间无效");
      const time = Math.max(item.source.start, Math.min(item.source.stop, requestedTime));
      if (item.empty) {
        Object.assign(report, {
          selection: id,
          clip: item.choice.clipId,
          name: item.source.name,
          animatorRoot: item.choice.animatorRoot,
          animatorName: item.choice.animatorName,
          controller: item.choice.controller,
          ownership: item.choice.ownership,
          time,
          applied: [],
          gaps: item.gaps
        });
        return report;
      }
      device.queue.writeBuffer(item.time, 0, new Float32Array([time]));
      const encoder = device.createCommandEncoder();
      item.clip.encode(encoder, item.time, item.output, 1);
      encoder.copyBufferToBuffer(item.output, 0, item.read, 0, item.size);
      device.queue.submit([encoder.finish()]);
      await item.read.mapAsync(GPUMapMode.READ);
      const values = new Float32Array(item.read.getMappedRange()).slice(0, item.channel);
      item.read.unmap();
      if (closed) throw new Error("原始 UI 动画已关闭");
      if (!values.every(Number.isFinite)) throw new Error("原始 UI 动画输出包含非有限值");
      if (!preserve && activeClip !== id) resetNodes(item.choice.animatorRoot);
      activeClip = id;
      const poses = new Map();
      const applied = [];
      for (const { entry, graphic, prop, channel, path } of item.mappings) {
        const value = values.slice(channel, channel + prop.size);
        const { element, node } = entry;
        if (prop.semantic === "alpha") element.style.opacity = String(value[0]);
        else if (prop.semantic === "interactable") element.inert = value[0] === 0;
        else if (prop.semantic === "blocksRaycasts") element.dataset.sourceBlocksRaycasts = String(value[0]);
        else if (prop.semantic === "active") {
          if (![0, 1].includes(value[0])) throw new Error("GameObject.active 原始采样不是离散布尔0/1");
          element.hidden = value[0] === 0;
        } else if (["imageAlpha", "imageEnabled", "imageSprite", "imageRed", "imageGreen", "imageBlue"].includes(prop.semantic)) {
          try {
            if (prop.semantic === "imageEnabled" && ![0, 1].includes(value[0])) {
              throw new Error("Behaviour.enabled 原始采样不是离散布尔0/1");
            }
            if (prop.semantic === "imageSprite") {
              const references = item.source.pptrCurveMapping;
              if (!Array.isArray(references) || !Number.isInteger(value[0]) || value[0] < 0 || value[0] >= references.length) {
                throw new Error("原始 Sprite 动画索引未精确命中源 PPtr 映射");
              }
              await graphic.update({ sprite: references[value[0]] });
            } else if (["imageRed", "imageGreen", "imageBlue"].includes(prop.semantic)) {
              await graphic.update({ component: [["imageRed", "imageGreen", "imageBlue"].indexOf(prop.semantic), value[0]] });
            } else {
              await graphic.update(prop.semantic === "imageAlpha" ? { alpha: value[0] } : { enabled: value[0] === 1 });
            }
          } catch (error) {
            if (!item.gaps.some((gap) => gap.node === node.pointer && gap.attribute === prop.name && gap.reason === error.message)) {
              item.gaps.push({ node: node.pointer, path, attribute: prop.name, reason: error.message });
            }
            continue;
          }
        } else {
          if (!poses.has(entry)) poses.set(entry, {
            ...node,
            anchoredPosition: [...node.anchoredPosition],
            localScale: [...node.localScale],
            sizeDelta: [...node.sizeDelta],
            anchorMin: [...node.anchorMin],
            anchorMax: [...node.anchorMax],
            pivot: [...node.pivot]
          });
          const pose = poses.get(entry);
          if (prop.semantic === "x") pose.anchoredPosition[0] = value[0];
          if (prop.semantic === "y") pose.anchoredPosition[1] = value[0];
          if (prop.semantic === "scale") pose.localScale = Array.from(value);
          if (prop.semantic === "width") pose.sizeDelta[0] = value[0];
          if (prop.semantic === "height") pose.sizeDelta[1] = value[0];
          if (prop.semantic === "anchorMinX") pose.anchorMin[0] = value[0];
          if (prop.semantic === "anchorMinY") pose.anchorMin[1] = value[0];
          if (prop.semantic === "anchorMaxX") pose.anchorMax[0] = value[0];
          if (prop.semantic === "anchorMaxY") pose.anchorMax[1] = value[0];
          if (prop.semantic === "pivotX") pose.pivot[0] = value[0];
          if (prop.semantic === "pivotY") pose.pivot[1] = value[0];
        }
        applied.push({ node: node.pointer, path, property: prop.name, values: Array.from(value) });
      }
      for (const [entry, pose] of poses) applyPose(entry, pose);
      for (const entry of mounted.values()) {
        if (entry.element.closest("[hidden]")) continue;
        for (const graphic of entry.graphics?.values() ?? []) {
          try {
            await graphic.update();
          } catch (error) {
            if (!item.gaps.some((gap) => gap.node === entry.node.pointer && gap.reason === error.message)) {
              item.gaps.push({ node: entry.node.pointer, attribute: "Image", reason: error.message });
            }
          }
        }
        for (const ensureText of entry.texts ?? []) {
          try {
            await ensureText();
          } catch (error) {
            if (!item.gaps.some((gap) => gap.node === entry.node.pointer && gap.reason === error.message)) {
              item.gaps.push({ node: entry.node.pointer, attribute: "Text", reason: error.message });
            }
          }
        }
      }
      Object.assign(report, {
        selection: id,
        clip: item.choice.clipId,
        name: item.source.name,
        animatorRoot: item.choice.animatorRoot,
        animatorName: item.choice.animatorName,
        controller: item.choice.controller,
        ownership: item.choice.ownership,
        time,
        applied,
        gaps: item.gaps
      });
      return report;
    });
    queue = pending;
    return pending;
  }
  return {
    report,
    sample,
    async sampleLayers(layers) {
      if (!Array.isArray(layers) || !layers.length) throw new Error("源动画层输入为空");
      const stackKey = layers.map((layer) => layer.id).join("|");
      const stackChanged = stackKey !== layerStackKey;
      layerStackKey = stackKey;
      const snapshots = [];
      for (let index = 0; index < layers.length; index++) {
        const layer = layers[index];
        const value = await sample(layer.id, layer.time, { preserve: index > 0 || !stackChanged });
        snapshots.push({
          clip: value.clip,
          name: value.name,
          time: value.time,
          applied: value.applied.map((item) => ({ ...item })),
          gaps: [...value.gaps]
        });
      }
      return { scope: "", layers: snapshots };
    },
    stop() {
      playback++;
      report.playing = false;
    },
    async play(id, onFrame) {
      const token = ++playback;
      const choice = choices.get(id);
      const source = choice && clips[choice.clipId];
      if (!source) throw new Error("找不到指定的原始 Clip@AnimatorRoot 组合");
      report.playing = true;
      const began = performance.now();
      try {
        while (!closed && token === playback) {
          const time = Math.min(source.stop, source.start + (performance.now() - began) / 1e3);
          await sample(id, time);
          if (token !== playback || closed) break;
          onFrame?.(report);
          if (time === source.stop) break;
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }
      } finally {
        if (token === playback) report.playing = false;
      }
      return report;
    },
    reset() {
      playback++;
      report.playing = false;
      activeClip = null;
      layerStackKey = null;
      resetNodes();
    },
    destroy() {
      if (closed) return;
      closed = true;
      playback++;
      report.playing = false;
      queue.catch(() => null).then(() => {
        for (const item of compiled.values()) {
          item.clip.destroy();
          item.resources.forEach((resource) => resource.destroy());
        }
        prepared.clear();
        compiled.clear();
      });
    }
  };
}
export {
  createSourceUiMotion,
  selectSourceControllerLayers,
  sourceUiAnimationOptions
};
