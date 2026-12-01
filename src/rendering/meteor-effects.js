import { fetchAsset } from "../assets.js";
import { decodeBytes } from "./renderer.js";
import { createParticleDrawSource, sourceMeshColorBytes, fillParticleMeshColors } from "./particle-draw.js";
import { inputGaps } from "./cloud-frame.js";
import { materializeParticleDraw } from "./particle-assets.js";
import { inverse, multiply, trs } from "./camera-animation.js";
import { reconstructTangents } from "./mesh-tangents.js";
import { coversTimelineTime } from "./timeline-clock.js";
async function packet(url) {
  const response = await fetchAsset(url);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`C01 附属特效输入读取失败 (${response.status})`);
  return url.endsWith(".gz") ? new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json() : response.json();
}
const xyz = (value) => [value.x, value.y, value.z];
const chainMatrix = (node) => trs(
  xyz(node.m_LocalPosition),
  [node.m_LocalRotation.x, node.m_LocalRotation.y, node.m_LocalRotation.z, node.m_LocalRotation.w],
  xyz(node.m_LocalScale)
);
async function connectMeteorEffects(renderer, cameraState, cutscene, streamPacking = null, stage = "meteor") {
  const isTrail = stage === "trail";
  const isEnding = stage === "ending";
  if (!["meteor", "trail", "ending"].includes(stage)) throw new Error("未知的原粒子演出阶段");
  const [inputs, evolution, hostRecord, singular, billboardInputs, viewAlignmentPacket, rendererColors] = await Promise.all([
    packet(isEnding ? "/ending-effect-inputs.json.gz" : isTrail ? "/lottery-trail-effect-inputs.json.gz" : "/meteor-effect-inputs.json.gz"),
    packet(isEnding ? "/ending-effect-evolution.json.gz" : isTrail ? "/lottery-trail-effect-evolution.json.gz" : "/meteor-effect-evolution.json.gz"),
    isEnding ? null : packet(isTrail ? "/lottery-trail-anchor.json.gz" : "/meteor-frames.json.gz"),
    packet("/singular-matrix-inputs.json.gz"),
    packet("/particle-billboard-inputs.json.gz"),
    packet("/data/particle-mesh-view-alignment.json"),
    packet("/data/particle-renderer-colors.json")
  ]);
  const state = {
    layers: [],
    unresolved: [],
    count: 0,
    quality: 3,
    selectedFrames: [],
    update() {
    },
    setQuality(quality) {
      if (![3, 4, 5].includes(quality)) throw new Error("祈愿品质无效");
      this.quality = quality;
    }
  };
  if (!inputs) {
    state.unresolved.push({ reason: "" });
    return state;
  }
  if (inputs.format !== (isEnding ? "stellar-draw/ending-effect-inputs/1" : isTrail ? "stellar-draw/lottery-trail-effect-inputs/1" : "stellar-draw/lottery-meteor-inputs/2")) throw new Error("附属特效原输入版本不符");
  if (evolution && evolution.format !== (isEnding ? "stellar-draw/ending-effect-evolution/1" : isTrail ? "stellar-draw/lottery-trail-effect-evolution/1" : "stellar-draw/meteor-effect-evolution/1")) {
    throw new Error("C01 附属特效原演化输入版本不符");
  }
  if (!isEnding && (hostRecord?.format !== (isTrail ? "stellar-draw/lottery-trail-anchor/1" : "particle-frame-inputs/1") || !hostRecord.frames?.length)) {
    state.unresolved.push({ reason: "" });
    return state;
  }
  const anchor = hostRecord?.frames[0].source;
  if (!isEnding && (isTrail ? !hostRecord.prepare?.onPlay?.passesMatched || hostRecord.frames.some((f) => !f.proof?.consumer?.passesMatched || !f.proof?.matrix?.passesMatched) : !anchor.anchorProof?.passesMatched || !anchor.anchorProof?.timelineTimeMappingVerified)) {
    state.unresolved.push({ reason: "" });
    return state;
  }
  let hostFrames = (hostRecord?.frames ?? []).slice().sort((a, b) => a.time - b.time).map((frame) => {
    const matrix = new Float32Array(frame.hostWorldMatrix ?? []);
    const position = frame.hostWorldPosition;
    if (matrix.length !== 16 || !matrix.every(Number.isFinite) || !position || xyz(position).some((value) => !Number.isFinite(value))) throw new Error("宿主原姿态矩阵不完整");
    if ([0, 1, 2].some((i) => Math.abs(matrix[12 + i] - xyz(position)[i]) > 1e-5)) {
      throw new Error("宿主原姿态矩阵与原位置不一致");
    }
    return { time: frame.time, matrix };
  });
  const anchorGroups = [];
  if (billboardInputs?.hostAnchors) {
    if (billboardInputs.format !== "stellar-draw/particle-billboard-inputs/1") {
      throw new Error("原 billboard 宿主锚点包版本不符");
    }
    for (const group of billboardInputs.hostAnchors) {
      const frames = (group.frames ?? []).map((frame) => {
        const matrix = new Float32Array(frame.hostWorldMatrix ?? []);
        if (matrix.length !== 16 || !matrix.every(Number.isFinite) || frame.proof?.consumer?.passesMatched !== true || frame.proof?.matrix?.passesMatched !== true) {
          throw new Error("原 billboard 宿主锚点帧或证明不完整");
        }
        return { time: frame.time, matrix };
      }).sort((a, b) => a.time - b.time);
      if (!frames.length || ![
        group.track,
        group.asset,
        group.sourceHost,
        group.bindingTransform,
        group.slot?.start,
        group.slot?.duration,
        group.slot?.timeScale,
        group.slot?.clipIn
      ].every((value) => value !== void 0)) throw new Error("原 billboard 宿主锚点组绑定键不完整");
      anchorGroups.push({ ...group, frames });
    }
  }
  const objects = isTrail || isEnding ? cutscene.scenes[inputs.scene].objects : null;
  const transforms = objects && new Map(Object.values(objects).filter(([kind]) => kind === "Transform").map(([, t]) => [t.m_GameObject.m_PathID, t]));
  if (isEnding) {
    const control = inputs.items[0]?.control;
    if (!control || control.asset.bindingTransform.sceneBinding !== null) throw new Error("收尾层需要尚未绑定的原运动宿主");
    let node = transforms.get(control.asset.source.sceneBinding.split(":").at(-1));
    const chain = [], ancestors = new Set();
    while (node) {
      chain.unshift(node);
      ancestors.add(node.m_GameObject.m_PathID);
      const parent = objects[node.m_Father.m_PathID]?.[1];
      node = parent && transforms.get(parent.m_GameObject.m_PathID);
    }
    if (!chain.length) throw new Error("原收尾宿主层级缺失");
    const timeline = cutscene.scenes[inputs.scene].timeline;
    if (Object.values(timeline.tracksById).some((track) => !track.muted && track.class === "AnimationTrack" && ancestors.has(track.sceneBinding?.split(":").at(-1)))) throw new Error("原收尾祖先具有未接入的动画轨道");
    let matrix = trs([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
    for (const transform of chain) matrix = multiply(matrix, chainMatrix(transform));
    hostFrames = [{ time: control.clip.start, matrix }];
  }
  function relativeChain(item) {
    if (!isTrail && !isEnding) return item.control.relativeChain;
    const root = item.control.asset.source.sceneBinding.split(":").at(-1), chain = [];
    let node = transforms.get(item.sourceFields.m_GameObject.m_PathID);
    while (node && node.m_GameObject.m_PathID !== root) {
      chain.unshift(node);
      const parent = objects[node.m_Father.m_PathID]?.[1];
      node = parent && transforms.get(parent.m_GameObject.m_PathID);
    }
    if (!node) throw new Error("原附属特效层级未连接到控制宿主");
    return chain;
  }
  const recorded = (evolution?.items ?? []).filter((row) => row.complete && Object.entries(row.identity?.client ?? {}).some(([path, sha]) => /\.exe$/i.test(path) && sha === cutscene.client.exeSha256));
  const singularExe = Object.entries(singular?.identity.client ?? {}).filter(([path]) => /\.exe$/i.test(path));
  const singularVerified = singular?.format === "stellar-draw/singular-matrix-inputs/1" && singularExe.length === 1 && singularExe[0][1] === cutscene.client.exeSha256 && singular.cases.every((c) => c.hostCpuMatched && c.proof.passesMatched) && singular.inverseFloat32.length === 16 && singular.inverseFloat32.every((v) => v === 0);
  const modelInverse = (model) => {
    try {
      return inverse(model);
    } catch (error) {
      const zeroColumns = [0, 1, 2].filter((axis) => [0, 1, 2, 3].every((row) => model[axis * 4 + row] === 0));
      if (!singularVerified || !zeroColumns.some((axis) => singular.cases.some((c) => c.zeroAxis === axis))) throw error;
      return new Float32Array(singular.inverseFloat32);
    }
  };
  for (const item of [...inputs.items, ...inputs.additionalItems ?? []]) {
    const name = item.path?.at(-1) ?? item.source;
    const row = recorded.find((r) => r.source.cab + ":" + r.source.pathId === item.source);
    if (!row) {
      state.unresolved.push({
        source: item.source,
        name,
        reason: ""
      });
      continue;
    }
    try {
      let modelMatrix = function(particle, pose, rotation, size, position, camera) {
        const pivotOffset = trs(
          [pivot.x * size[0], -pivot.z * size[1], pivot.y * size[2]],
          [0, 0, 0, 1],
          [1, 1, 1]
        );
        const emitter = multiply(pose.matrix, relative);
        const columns = [
          [emitter[0], emitter[1], emitter[2]],
          [emitter[4], emitter[5], emitter[6]],
          [emitter[8], emitter[9], emitter[10]]
        ];
        const emitterScale = columns.map((column) => Math.hypot(column[0], column[1], column[2]));
        const basis = columns.map((column, axis) => column.map((value) => value / emitterScale[axis]));
        const determinant = emitterScale[0] * emitterScale[1] * emitterScale[2] * (basis[0][0] * (basis[1][1] * basis[2][2] - basis[1][2] * basis[2][1]) - basis[0][1] * (basis[1][0] * basis[2][2] - basis[1][2] * basis[2][0]) + basis[0][2] * (basis[1][0] * basis[2][1] - basis[1][1] * basis[2][0]));
        const orthogonal = Math.abs(basis[0][0] * basis[1][0] + basis[0][1] * basis[1][1] + basis[0][2] * basis[1][2]) <= 1e-3 && Math.abs(basis[0][0] * basis[2][0] + basis[0][1] * basis[2][1] + basis[0][2] * basis[2][2]) <= 1e-3 && Math.abs(basis[1][0] * basis[2][0] + basis[1][1] * basis[2][1] + basis[1][2] * basis[2][2]) <= 1e-3;
        const sourcePosition = viewRule && affinePosition ? position.every(Number.isFinite) && position[0] === 0 && position[1] === 0 : position.every((value) => value === 0);
        if (sourcePosition && orthogonal && ancestorScalesPositive && determinant > 0 && emitterScale.every((value) => Number.isFinite(value) && value > 1e-6)) {
          if (!nativeOrderGapPushed) {
            nativeOrderGapPushed = true;
            gaps.push(viewRule ? "Original mode4 View inverse-camera negative basis * particle rotation * scale; matched native model sample " + viewAlignment.sampleKey + (affinePosition ? ", with original emitter-affine local-z particle position" : ", under zero particle position guards") : "Native mode4 emitter-rotation * particle-rotation * diagonal(emitterScale*size) order applied under positive-ancestor-scale, positive-determinant, orthogonal, zero-position guards");
          }
          let emitterRotation = new Float32Array([
            basis[0][0],
            basis[0][1],
            basis[0][2],
            0,
            basis[1][0],
            basis[1][1],
            basis[1][2],
            0,
            basis[2][0],
            basis[2][1],
            basis[2][2],
            0,
            0,
            0,
            0,
            1
          ]);
          if (viewRule) {
            if (camera?.inverseView?.length !== 16 || !camera.inverseView.every(Number.isFinite)) {
              throw new Error("原 View 朝向网格缺少当前相机逆视图");
            }
            emitterRotation = trs([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
            for (let column = 0; column < 3; column++) for (let row2 = 0; row2 < 3; row2++) {
              emitterRotation[column * 4 + row2] = -camera.inverseView[column * 4 + row2];
            }
          }
          const translation = affinePosition && viewRule ? [0, 1, 2].map((row2) => emitter[12 + row2] + position.reduce((sum, value, column) => sum + emitter[column * 4 + row2] * value, 0)) : [emitter[12], emitter[13], emitter[14]];
          return multiply(multiply(
            multiply(
              multiply(
                trs(translation, [0, 0, 0, 1], [1, 1, 1]),
                emitterRotation
              ),
              trs([0, 0, 0], rotation, [1, 1, 1])
            ),
            trs([0, 0, 0], [0, 0, 0, 1], emitterScale.map((value, axis) => value * size[axis]))
          ), pivotOffset);
        }
        if (viewRule) throw new Error("原 View 朝向网格超出已验证的粒子位置与正交正缩放条件");
        if (!nativeOrderGapPushed) {
          nativeOrderGapPushed = true;
          gaps.push("Emitter basis or particle position outside the proven native mode4 sample guards (shear/non-positive ancestor or determinant scale, or non-zero particle position); previous composition order retained");
        }
        return multiply(multiply(multiply(pose.matrix, relative), trs(position, rotation, size)), pivotOffset);
      }, values = function(particle, pose, frame, camera = cameraState) {
        let rotation;
        const q = particle.rotationQuaternion;
        if (q?.proof?.passesMatched) {
          rotation = [q.x, q.y, q.z, q.w];
          if (!rotation.every(Number.isFinite) || Math.abs(rotation.reduce((sum, value) => sum + value * value, 0) - 1) > 1e-3) {
            throw new Error("附属特效原生四元数未通过归一校验");
          }
        } else {
          const angles = xyz(particle.m_Rotation);
          if (angles.some((value) => !Number.isFinite(value)) || angles[0] || angles[1] || system.InitialModule.rotation3D) {
            throw new Error("附属特效缺少已证明的原生三维旋转输出");
          }
          rotation = [0, 0, Math.sin(angles[2] / 2), Math.cos(angles[2] / 2)];
        }
        const size = system.InitialModule.size3D ? xyz(particle.current.currentSize3D ?? {}) : Array(3).fill(particle.current.currentSize);
        if (size.some((value) => !Number.isFinite(value) || value < 0) || size.every((value) => value === 0)) return null;
        const model = modelMatrix(particle, pose, rotation, size, xyz(particle.m_Position), camera);
        const rgba = nativeColors.get(particle) ?? particle.current.currentColor;
        fillParticleMeshColors(colors, meshColorBytes, rgba);
        const determinant = model[0] * (model[5] * model[10] - model[9] * model[6]) - model[4] * (model[1] * model[10] - model[9] * model[2]) + model[8] * (model[1] * model[6] - model[5] * model[2]);
        let packed = packedCache.get(particle) ?? null;
        if (!packed && streamLayer && frame) {
          packed = streamLayer.inputsFor(particle, frame);
          packedCache.set(particle, packed);
          for (const gap of packed.gaps) if (!gaps.includes(gap)) gaps.push(gap);
        }
        const mergedInputs = { ...vertexInputs, ...packed?.inputs ?? {} };
        return {
          modelMatrix: model,
          inverseModelMatrix: modelInverse(model),
          vertexColors: colors.slice(),
          ...Object.keys(mergedInputs).length ? { vertexInputs: mergedInputs } : {},
          uniforms: runtimeUniforms,
          worldTransformParams: [0, 0, 0, determinant < 0 ? -1 : 1]
        };
      };
      const clip = item.control.clip;
      const simulationSpeed = item.sourceFields.simulationSpeed ?? 1;
      if (!Number.isFinite(clip.start) || !(clip.duration > 0) || !(clip.timeScale > 0) || !(simulationSpeed > 0) || row.bindings?.simulationSpeed !== void 0 && row.bindings.simulationSpeed !== simulationSpeed) {
        throw new Error("附属特效控制片段或模拟速度参数不完整");
      }
      const frames = row.frames.slice().sort((a, b) => a.time - b.time);
      const maximumAge = (clip.duration * clip.timeScale + (clip.clipIn ?? 0)) * simulationSpeed;
      for (const frame of frames) {
        if (!Number.isFinite(frame.time) || frame.time < -1e-9 || frame.time > maximumAge + 1e-6 || !Number.isInteger(frame.count) || frame.count < 0 || frame.count && frame.particles?.length !== frame.count || frame.pendingDeferredUpdate || frame.source.pathId !== item.source.split(":").at(-1) || !frame.proof.count?.passesMatched || frame.count && !frame.proof.copy?.passesMatched) {
          throw new Error("附属特效原演化帧与源组件或回放证明不匹配");
        }
      }
      if (!frames.length || frames.at(-1).time < maximumAge - 1e-6) {
        throw new Error("此附属特效原演化未覆盖完整片段时长，拒绝半截序列");
      }
      const draw = await materializeParticleDraw(item.draw, inputs);
      const system = item.sourceFields, fields = draw.system.rendererFields;
      const colorClosure = rendererColors?.sources?.find((source) => source.source === item.source);
      const nativeColors = new WeakMap();
      if (colorClosure) {
        if (rendererColors.format !== "stellar-draw/particle-renderer-colors/1" || !Object.entries(rendererColors.client ?? {}).some(([path, sha]) => /\.exe$/i.test(path) && sha === cutscene.client.exeSha256) || colorClosure.complete !== true || colorClosure.allAdmissibleAgesHaveOneColor !== true || colorClosure.nativeFinalColorByteDifference !== 0 || colorClosure.sourceRenderer !== draw.system.renderer || JSON.stringify(colorClosure.sourceIdentity) !== JSON.stringify(row.identity)) {
          throw new Error("附属特效原渲染颜色与当前源或回放身份不一致");
        }
        for (const frame of frames) {
          const recordedColor = colorClosure.frames.find((value) => value.time === frame.time);
          if (!recordedColor || recordedColor.particles.length !== frame.particles.length) {
            throw new Error("附属特效原渲染颜色帧不完整");
          }
          frame.particles.forEach((particle, index) => {
            const color = recordedColor.particles[index];
            if (color.seed !== particle.m_RandomSeed || color.remainingLifetime !== particle.m_Lifetime || color.startLifetime !== particle.m_StartLifetime || color.startColor !== particle.m_StartColor.uint32Color || color.publicCurrentColor !== particle.current.currentColor || !Number.isInteger(color.rendererColor) || color.rendererColor < 0 || color.rendererColor > 4294967295) {
              throw new Error("附属特效原渲染颜色与粒子公开值不一致");
            }
            nativeColors.set(particle, color.rendererColor);
          });
        }
      }
      const viewAlignment = [viewAlignmentPacket, ...viewAlignmentPacket?.additionalSources ?? []].find((rule) => rule?.source?.cab + ":" + rule?.source?.pathId === item.source);
      const affinePosition = viewAlignment?.guards?.particlePositionTransform === "emitter-affine-local-z";
      const precisionVerified = viewAlignment?.maxDifference <= 1e-5 || affinePosition && viewAlignment?.cpuVertexProof?.passesMatched === true && viewAlignment.precision?.kind === "float32-relative" && viewAlignment.precision.maxRelativeDifference <= 1e-6 && viewAlignment.maxDifference <= 1e-4;
      const viewRule = fields.m_RenderAlignment === 0 && viewAlignment?.modelBindingVerified === true && viewAlignment.format === "stellar-draw/particle-mesh-view-alignment/1" && viewAlignment.rule === "inverse-view-negative-basis" && viewAlignment.renderMode === fields.m_RenderMode && viewAlignment.alignment === fields.m_RenderAlignment && viewAlignment.proof?.passesMatched === true && viewAlignment.guards?.positiveOrthogonalEmitter === true && (affinePosition || Array.isArray(viewAlignment.guards.particlePosition) && viewAlignment.guards.particlePosition.length === 3 && viewAlignment.guards.particlePosition.every((value) => value === 0)) && precisionVerified && Object.entries(viewAlignment.client ?? {}).some(([path, sha]) => /\.exe$/i.test(path) && sha === cutscene.client.exeSha256) && viewAlignment.source.cab + ":" + viewAlignment.source.pathId === item.source && viewAlignment.sourceRenderer === draw.system.renderer && viewAlignment.sourceMesh === draw.mesh.pointer && viewAlignment.sourceShader.pointer === draw.shader.pointer && viewAlignment.sourceShader.rawSha256 === draw.shader.rawSha256 && Object.entries(viewAlignment.sourceShader.vertexProgram).every(([name2, value]) => draw.shader.selectedVariant.programs.vertex[name2] === value) && viewAlignment.guards.moveWithTransform === system.moveWithTransform && viewAlignment.guards.scalingMode === system.scalingMode;
      if (draw.format !== "stellar-draw/particle-render-inputs/1" || fields.m_RenderMode !== 4 || fields.m_RenderAlignment !== 2 && !viewRule || system.moveWithTransform !== 0 || system.moveWithCustomTransform?.m_PathID !== "0" || row.bindings?.moveWithTransform !== 0) {
        throw new Error("此附属特效的粒子空间或渲染模式尚未接入");
      }
      const pivot = fields.m_Pivot;
      if (!pivot || xyz(pivot).some((value) => !Number.isFinite(value))) throw new Error("附属特效渲染 pivot 缺失");
      const chain = relativeChain(item);
      if (!Array.isArray(chain) || !chain.length || String(chain.at(-1).m_GameObject.m_PathID) !== String(draw.system.gameObject)) {
        throw new Error("附属特效原相对层级与源组件不闭合");
      }
      let relative = trs([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
      for (const node of chain) relative = multiply(relative, chainMatrix(node));
      const mesh = draw.mesh.geometry;
      const streamLayer = streamPacking?.forRenderer(draw.system.renderer, draw.mesh.pointer, mesh.vertices, draw) ?? null;
      const packedSemantics = streamLayer ? new Set(streamLayer.semantics.keys()) : new Set();
      const anchorGroup = anchorGroups.find((group) => group.track === item.control.track && group.asset === clip.asset && group.sourceHost === item.control.asset?.source?.sceneBinding && group.bindingTransform === (item.control.asset?.bindingTransform?.sceneBinding ?? null) && group.slot.start === clip.start && group.slot.duration === clip.duration && group.slot.timeScale === clip.timeScale && group.slot.clipIn === clip.clipIn) ?? null;
      const hostControl = hostRecord?.identity?.control;
      const liveHostFrames = isTrail && hostControl?.track === item.control.track && hostControl.clip.asset === clip.asset && hostControl.clip.start === clip.start && hostControl.clip.duration === clip.duration && hostControl.clip.timeScale === clip.timeScale && hostControl.clip.clipIn === clip.clipIn && hostControl.asset.source.sceneBinding === item.control.asset.source.sceneBinding && hostControl.asset.bindingTransform.sceneBinding === item.control.asset.bindingTransform.sceneBinding ? hostFrames : null;
      const vertexInputs = {}, gaps = [
        ...item.draw.gaps ?? [],
        "Native renderer mesh/particle space, sorting and hierarchy scaling semantics remain unverified",
        anchorGroup ? "Host pose exact-joined to the same-control host anchors (original Sync/matrix proofs, 1/30 source grid); the attachment control track replay itself remains unexecuted" : "Host pose reuses the verified meteor-frames anchors at the nearest recorded frame (sub-frame original getter unavailable offline); the attachment control track replay itself remains unexecuted"
      ];
      if (Object.values(draw.mesh.vertexBindings).includes("TANGENT0") && !mesh.tangents) {
        vertexInputs.TANGENT0 = reconstructTangents(mesh);
        gaps.push("UV-reconstructed tangent frame; native TANGENT stream producer remains unverified");
      }
      for (const semantic of Object.values(draw.mesh.vertexBindings)) {
        const index = /^TEXCOORD([1-3])$/.exec(semantic)?.[1];
        if (index && !mesh["uv" + index] && !packedSemantics.has(semantic)) {
          vertexInputs[semantic] = new Float32Array(mesh.vertices * 4);
          gaps.push(`${semantic} absent from original mesh; explicit zero preview model, native vertex producer unverified`);
        }
      }
      const meshColorBytes = sourceMeshColorBytes(mesh);
      const colors = new Float32Array(mesh.vertices * 4);
      const runtimeUniforms = { _HalfResParticleSamplingMipBias: [0] };
      const rootField = draw.requiredRuntimeFields.find((f) => f.name === "_ToonPerspectiveRootPosWSArray");
      if (rootField) {
        if (new Map(draw.material.record.floats).get("_ToonPerspectiveEnable") !== 0) {
          throw new Error("附属特效Toon根位置全局尚未接入");
        }
        runtimeUniforms._ToonPerspectiveRootPosWSArray = new Float32Array(
          rootField.shape[1] * rootField.shape[2] * (rootField.shape[4] || 1)
        );
        gaps.push("Toon root array unused under source enable=0; native global provider remains unverified");
      }
      if (draw.requiredRuntimeFields.some((f) => f.name === "_mhyForwardConfig")) {
        runtimeUniforms._mhyForwardConfig = [0, 0, 0, 0];
        gaps.push("_mhyForwardConfig carries the producer-declared explicit zero placeholder; native forward config unverified");
      }
      const ancestorScalesPositive = chain.every((node) => xyz(node.m_LocalScale).every((value) => Number.isFinite(value) && value > 0));
      let nativeOrderGapPushed = false;
      const packedCache = new WeakMap();
      const firstBySlot = [];
      for (const frame of frames) {
        for (const [slot, particle] of (frame.particles ?? []).entries()) {
          if (!firstBySlot[slot]) {
            const value = values(particle, hostFrames[0], frame);
            if (value) firstBySlot[slot] = value;
          }
        }
      }
      if (!firstBySlot.some(Boolean)) throw new Error("此附属特效没有可绘制的原生粒子状态");
      const draws = [];
      try {
        for (const [slot, first] of firstBySlot.entries()) {
          if (!first) continue;
          const runtime = {
            ...first,
            cameraMatrix: cameraState.matrix,
            viewMatrix: cameraState.view,
            inverseViewMatrix: cameraState.inverseView,
            cameraPosition: cameraState.cameraPosition,
            projectionParams: cameraState.projectionParams,
            zBufferParams: cameraState.zBufferParams,
            timeVector: cameraState.timeVector,
            exposureScale: 0
          };
          const source = createParticleDrawSource(draw, runtime);
          const index = await renderer.addDraw(source);
          renderer.setDrawActive(index, false);
          const uniformNames = new Set(source.groups.flat().filter((entry) => entry.kind === "uniform").flatMap((entry) => Object.keys(entry.fields ?? {})));
          const colorSlot = source.vertexBuffers.findIndex((buffer) => buffer.attributes.some((attribute) => draw.mesh.vertexBindings[attribute.shaderLocation] === "COLOR0"));
          const inputSlots = new Map(source.vertexBuffers.map((buffer, bufferIndex) => [
            draw.mesh.vertexBindings[buffer.attributes[0].shaderLocation],
            bufferIndex
          ]));
          draws.push({ slot, index, uniformNames, colorSlot, inputSlots });
        }
      } catch (error) {
        for (const entry of draws) renderer.setDrawActive(entry.index, false);
        throw error;
      }
      state.layers.push({
        name,
        source: item.source,
        quality: item.quality,
        clip,
        simulationSpeed,
        frames,
        draws,
        values,
        window: [clip.start, clip.start + clip.duration],
        anchorFrames: anchorGroup?.frames ?? null,
        liveHostFrames,
        description: {
          source: item.source,
          name,
          ...inputGaps(draw),
          producerGaps: item.draw.gaps ?? [],
          particleSamples: frames.length,
          exactHostAnchors: Boolean(anchorGroup || liveHostFrames),
          currentLocalSpaceHost: Boolean(liveHostFrames),
          viewAlignmentSample: viewRule ? viewAlignment.sampleKey : null,
          rendererColorSample: colorClosure?.nativeFinalVertexSample ?? null,
          scalingMode: row.bindings?.scalingMode,
          rendererClosureProven: false,
          nativeRendererVerified: false,
          gaps
        }
      });
    } catch (error) {
      state.unresolved.push({
        source: item.source,
        name,
        reason: error.message,
        requiredRuntimeNames: error.requiredRuntimeNames ?? [],
        requiredVertexInputs: error.requiredVertexInputs ?? [],
        requiredGPUResources: error.requiredGPUResources ?? []
      });
    }
  }
  state.update = (time, currentCamera) => {
    state.count = 0;
    state.selectedFrames = [];
    for (const layer of state.layers) {
      layer.selectedViewModels = [];
      const draws = layer.draws;
      if (!coversTimelineTime(time, ...layer.window) || layer.quality != null && layer.quality !== state.quality) {
        for (const entry of draws) renderer.setDrawActive(entry.index, false);
        continue;
      }
      try {
        const age = ((time - layer.clip.start) * layer.clip.timeScale + (layer.clip.clipIn ?? 0)) * layer.simulationSpeed;
        const frame = layer.frames.findLast((f) => f.time <= age + 1e-9);
        let pose = layer.liveHostFrames?.findLast((anchor2) => anchor2.time <= time + 1e-9) ?? null;
        if (!pose && layer.anchorFrames && frame) {
          const globalTime = layer.clip.start + (frame.time / layer.simulationSpeed - (layer.clip.clipIn ?? 0)) / layer.clip.timeScale;
          pose = layer.anchorFrames.find((anchor2) => Math.abs(anchor2.time - globalTime) <= 1e-6) ?? null;
        }
        if (!pose) {
          for (const candidate of hostFrames) {
            if (pose === null || Math.abs(candidate.time - time) < Math.abs(pose.time - time)) pose = candidate;
          }
        }
        if (!frame || !pose) {
          for (const entry of draws) renderer.setDrawActive(entry.index, false);
          continue;
        }
        for (const entry of draws) {
          const set = (name, value2) => {
            if (entry.uniformNames.has(name)) renderer.setUniform(name, value2, entry.index);
          };
          set("unity_MatrixVP", currentCamera.matrix ?? currentCamera);
          set("unity_MatrixV", currentCamera.view);
          set("unity_MatrixInvV", currentCamera.inverseView);
          set("_WorldSpaceCameraPos", currentCamera.cameraPosition);
          set("_ProjectionParams", currentCamera.projectionParams);
          set("_ZBufferParams", currentCamera.zBufferParams);
          set("_Time", [time / 20, time, time * 2, time * 3]);
          const particle = frame.particles?.[entry.slot];
          const value = particle ? layer.values(particle, pose, frame, currentCamera) : null;
          if (!value) {
            renderer.setDrawActive(entry.index, false);
            continue;
          }
          set("unity_ObjectToWorld", value.modelMatrix);
          if (layer.description.viewAlignmentSample) layer.selectedViewModels.push({
            slot: entry.slot,
            particleTime: frame.time,
            controlTime: pose.time,
            modelMatrix: Array.from(value.modelMatrix),
            ...layer.description.rendererColorSample ? {
              vertexColorBytes: Array.from(value.vertexColors, (channel) => Math.round(channel * 255))
            } : {}
          });
          set("unity_WorldToObject", value.inverseModelMatrix);
          set("unity_WorldTransformParams", value.worldTransformParams);
          if (entry.colorSlot >= 0) renderer.setVertexData(entry.index, entry.colorSlot, value.vertexColors);
          for (const [semantic, bufferIndex] of entry.inputSlots) {
            if (semantic === "COLOR0") continue;
            const data = value.vertexInputs?.[semantic];
            if (data) renderer.setVertexData(entry.index, bufferIndex, data);
          }
          renderer.setDrawActive(entry.index, true);
          state.count++;
        }
        state.selectedFrames.push({ source: layer.source, particleTime: frame.time, controlTime: pose.time });
      } catch (error) {
        for (const entry of draws) renderer.setDrawActive(entry.index, false);
        if (!state.unresolved.some((item) => item.source === layer.source && item.reason === error.message)) {
          state.unresolved.push({ ...layer.description, reason: error.message });
        }
      }
    }
  };
  return state;
}
export {
  connectMeteorEffects
};
