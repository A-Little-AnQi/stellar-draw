import { fetchAsset } from "../assets.js";
import { animationForTrack, createClipSampler } from "./clip-sampler.js";
import { gpuProjectionFromGL, gpuZBufferParams } from "./gpu-depth.js";
import { timelineTick } from "./timeline-clock.js";
const identity = () => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
function multiply(a, b) {
  const result = new Float32Array(16);
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) {
      let value = 0;
      for (let lane = 0; lane < 4; lane++) value += a[lane * 4 + row] * b[column * 4 + lane];
      result[column * 4 + row] = value;
    }
  }
  return result;
}
function trs(position, rotation, scale) {
  const [x, y, z, w] = rotation;
  const [sx, sy, sz] = scale;
  return new Float32Array([
    (1 - 2 * (y * y + z * z)) * sx,
    2 * (x * y + z * w) * sx,
    2 * (x * z - y * w) * sx,
    0,
    2 * (x * y - z * w) * sy,
    (1 - 2 * (x * x + z * z)) * sy,
    2 * (y * z + x * w) * sy,
    0,
    2 * (x * z + y * w) * sz,
    2 * (y * z - x * w) * sz,
    (1 - 2 * (x * x + y * y)) * sz,
    0,
    ...position,
    1
  ]);
}
function inverse(matrix) {
  const rows = Array.from({ length: 4 }, (_, row) => [
    ...Array.from({ length: 4 }, (_2, column) => matrix[column * 4 + row]),
    ...Array.from({ length: 4 }, (_2, column) => Number(row === column))
  ]);
  for (let column = 0; column < 4; column++) {
    let pivot = column;
    for (let row = column + 1; row < 4; row++) {
      if (Math.abs(rows[row][column]) > Math.abs(rows[pivot][column])) pivot = row;
    }
    [rows[column], rows[pivot]] = [rows[pivot], rows[column]];
    const divisor = rows[column][column];
    if (Math.abs(divisor) < 1e-12) throw new Error("原始相机变换不可逆");
    rows[column] = rows[column].map((value) => value / divisor);
    for (let row = 0; row < 4; row++) {
      if (row === column) continue;
      const amount = rows[row][column];
      rows[row] = rows[row].map((value, lane) => value - amount * rows[column][lane]);
    }
  }
  return Float32Array.from({ length: 16 }, (_, index) => rows[index % 4][4 + Math.floor(index / 4)]);
}
function pathHash(path) {
  let crc = 4294967295;
  for (const byte of new TextEncoder().encode(path)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc >>> 1 ^ (crc & 1 ? 3988292384 : 0);
  }
  return (crc ^ 4294967295) >>> 0;
}
function hexFloats(hex) {
  return new Float32Array(Uint8Array.from(hex.match(/../g), (byte) => parseInt(byte, 16)).buffer);
}
function quaternionProduct(a, b) {
  const [x, y, z, w] = a, [u, v, s, t] = b;
  return [
    w * u + x * t + y * s - z * v,
    w * v - x * s + y * t + z * u,
    w * s + x * v - y * u + z * t,
    w * t - x * u - y * v - z * s
  ];
}
async function createCameraAnimation(device, renderPacket, cutscene) {
  const scenePath = renderPacket.firstShot.scene;
  const scene = cutscene.scenes[scenePath];
  const objects = scene.objects;
  const byGameObject = new Map(Object.entries(objects).filter(([, [kind]]) => kind === "Transform").map(([id, [, value]]) => [value.m_GameObject.m_PathID, id]));
  const response = await fetchAsset("/camera-draw-inputs.json.gz");
  if (!response.ok) throw new Error("原始镜头时间线输入读取失败");
  const sourceCameraBytes = await response.arrayBuffer();
  const sourceCameraSha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", sourceCameraBytes))].map((v) => v.toString(16).padStart(2, "0")).join("");
  const cameraPacket = await new Response(new Response(sourceCameraBytes).body.pipeThrough(new DecompressionStream("gzip"))).json();
  const worldResponse = await fetchAsset("/camera-world-inputs.json.gz");
  let worldPacket = null;
  if (worldResponse.ok) {
    worldPacket = await new Response(worldResponse.body.pipeThrough(new DecompressionStream("gzip"))).json();
    if (worldPacket.format !== "stellar-draw/camera-world-inputs/1" || worldPacket.cameraDrawInputsSha256 !== sourceCameraSha || worldPacket.client.exeSha256 !== cutscene.client.exeSha256) throw new Error("原生镜头世界姿态与当前镜头输入不符");
  } else if (worldResponse.status !== 404) throw new Error("原生镜头世界姿态读取失败");
  if (cameraPacket.format !== "stellar-draw/camera-draw-inputs/1") throw new Error("原始镜头输入版本不符");
  if (!cameraPacket.poseConsumer?.replay.passesMatched) throw new Error("原始相机位置/旋转消费尚未验证");
  const timeline = cameraPacket.scenes[scenePath];
  if (!timeline?.shots.length || timeline.duration !== scene.timeline.fixedDuration) {
    throw new Error("原始镜头时间线与场景不匹配");
  }
  const shots = timeline.shots.map((shot) => {
    const slot = scene.timeline.tracksById[shot.track]?.clips.find((item) => item.asset === shot.slot.asset);
    const asset = scene.timeline.assetsById[shot.slot.asset];
    if (!slot || slot.start !== shot.slot.start || slot.duration !== shot.slot.duration || asset.virtualCamera.sceneBinding !== shot.vcam) throw new Error("原始镜头绑定身份不符");
    const ancestors2 = new Set();
    for (let id = shot.transform; id !== "0"; id = objects[id][1].m_Father.m_PathID) ancestors2.add(id);
    const projection = cameraPacket.projections[shot.projection];
    if (!projection?.hostCpuMatched || !projection.replay.passesMatched) throw new Error("镜头投影缺少原生对照");
    const recorded = worldPacket?.items.find((item) => item.scene === scenePath && item.vcam === shot.vcam);
    if (recorded && (recorded.transform !== scene.cab + ":" + shot.transform || !recorded.frames.length || recorded.frames.some((frame) => !frame.proof.position.passesMatched || !frame.proof.rotation.passesMatched || frame.position.length !== 3 || frame.rotation.length !== 4 || ![...frame.position, ...frame.rotation].every(Number.isFinite)))) {
      throw new Error("原生镜头 getter 状态与源 Transform 不符");
    }
    return { ...shot, ancestors: ancestors2, recorded, projection: gpuProjectionFromGL(hexFloats(projection.nativeGL.bytesHexLittleEndianF32)) };
  });
  const ancestors = new Set(shots.flatMap((shot) => [...shot.ancestors]));
  const bindClip = await createClipSampler(device);
  const bindings = [];
  const sizes = { 1: 3, 2: 4, 3: 3 };
  const duration = timeline.duration;
  for (const [trackId, track] of Object.entries(scene.timeline.tracksById)) {
    let collect = function(id, path) {
      const transform = objects[id][1];
      const hash = path ? pathHash(path) : 0;
      if (targets.has(hash)) throw new Error("原始动画路径出现哈希冲突");
      targets.set(hash, id);
      for (const child of transform.m_Children) {
        const next = objects[child.m_PathID][1];
        const name = objects[next.m_GameObject.m_PathID][1].m_Name;
        collect(child.m_PathID, path ? path + "/" + name : name);
      }
    };
    if (track.class !== "AnimationTrack" || track.muted || !track.sceneBinding) continue;
    const target = track.sceneBinding.split(":").at(-1);
    const root = byGameObject.get(target);
    if (!root) throw new Error("动画轨道没有原始 Transform");
    const targets = new Map();
    collect(root, "");
    for (let clipIndex = 0; clipIndex < track.clips.length; clipIndex++) {
      const { animation, slot } = animationForTrack(cutscene, scenePath, trackId, clipIndex);
      const asset = scene.timeline.assetsById[slot.asset];
      if (!animation.bindings.some((binding) => ancestors.has(targets.get(binding.path)))) continue;
      if (track.applyOffsets || track.position.some((value) => value !== 0) || track.rotation.some((value, index) => value !== (index === 3 ? 1 : 0))) {
        throw new Error("相机轨道偏移尚未接入原始混合器");
      }
      const mappings = [];
      let channel = 0;
      for (const binding of animation.bindings) {
        const size2 = sizes[binding.attribute];
        const id = targets.get(binding.path);
        if (binding.class !== "Transform" || binding.customType || binding.isPPtr || binding.isInt || !size2 || !id) throw new Error("原始相机动画绑定尚未支持");
        if (id === root && asset?.removeStartOffset) throw new Error("相机根运动偏移尚未接入原始混合器");
        mappings.push({ id, attribute: binding.attribute, channel, size: size2 });
        channel += size2;
      }
      const clip = bindClip(animation);
      if (channel !== clip.channelCount) throw new Error("原始相机动画通道数量不匹配");
      const size = Math.ceil(channel * 4 / 8) * 8;
      const time = device.createBuffer({ size: 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      const output = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      const read = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      bindings.push({ clip, mappings, slot, time, output, read, size });
    }
  }
  if (!bindings.length) throw new Error("镜头没有找到原始相机动画");
  let closed = false;
  return {
    duration,
    shots: shots.map(({ vcam, slot }) => ({ vcam, start: slot.start, duration: slot.duration })),
    async sample(time) {
      if (closed) return null;
      const tick = timelineTick(time);
      const shot = shots.findLast((item) => timelineTick(item.slot.start) <= tick) ?? shots[0];
      const cameraTransform = shot.transform;
      const projection = shot.projection;
      const recordedPose = shot.recorded?.frames.findLast((frame) => frame.time <= time + 1e-9);
      const poses = new Map();
      for (const binding of recordedPose ? [] : bindings) {
        if (!binding.mappings.some((mapping) => shot.ancestors.has(mapping.id))) continue;
        const elapsed = time - binding.slot.start;
        if (elapsed < -1e-9 || elapsed > binding.slot.duration + 1e-9) {
          const mode = elapsed < 0 ? binding.slot.preMode : binding.slot.postMode;
          if (mode !== 1) continue;
        }
        const localTime = Math.max(0, Math.min(binding.slot.duration, elapsed)) * binding.slot.timeScale + binding.slot.clipIn;
        device.queue.writeBuffer(binding.time, 0, new Float32Array([localTime]));
        const encoder = device.createCommandEncoder();
        binding.clip.encode(encoder, binding.time, binding.output, 1);
        encoder.copyBufferToBuffer(binding.output, 0, binding.read, 0, binding.size);
        device.queue.submit([encoder.finish()]);
        await binding.read.mapAsync(GPUMapMode.READ);
        const values = new Float32Array(binding.read.getMappedRange()).slice();
        binding.read.unmap();
        if (closed) return null;
        for (const mapping of binding.mappings) {
          if (!poses.has(mapping.id)) poses.set(mapping.id, {});
          poses.get(mapping.id)[mapping.attribute] = values.slice(mapping.channel, mapping.channel + mapping.size);
        }
      }
      let transformWorld = identity();
      let orientation = [0, 0, 0, 1];
      for (let id = recordedPose ? "0" : cameraTransform; id !== "0"; id = objects[id][1].m_Father.m_PathID) {
        const source = objects[id][1];
        const pose = poses.get(id) ?? {};
        const p = source.m_LocalPosition;
        const q = source.m_LocalRotation;
        const s = source.m_LocalScale;
        const localRotation = pose[2] ?? [q.x, q.y, q.z, q.w];
        const local = trs(pose[1] ?? [p.x, p.y, p.z], localRotation, pose[3] ?? [s.x, s.y, s.z]);
        transformWorld = multiply(local, transformWorld);
        orientation = quaternionProduct(localRotation, orientation);
      }
      const norm = Math.hypot(...orientation);
      if (!Number.isFinite(norm) || norm < 1e-12) throw new Error("原始相机四元数无效");
      const world = recordedPose ? trs(recordedPose.position, recordedPose.rotation, [1, 1, 1]) : trs(transformWorld.slice(12, 15), orientation.map((value) => value / norm), [1, 1, 1]);
      let view;
      try {
        view = inverse(world);
      } catch (error) {
        error.cameraState = {
          time,
          shot: shot.vcam,
          world: Array.from(world),
          poses: [...poses].map(([id, pose]) => ({ id, pose: Object.fromEntries(
            Object.entries(pose).map(([attribute, value]) => [attribute, Array.from(value)])
          ) }))
        };
        throw error;
      }
      for (let column = 0; column < 4; column++) view[column * 4 + 2] *= -1;
      const lens = shot.lens;
      const near = lens.NearClipPlane;
      const far = lens.FarClipPlane;
      if (!(near > 0 && far > near)) throw new Error("原始相机深度范围无效");
      if (!(projection[10] > 0 && projection[14] > 0 && projection[11] === -1)) {
        throw new Error("原始相机深度约定尚未接入");
      }
      return {
        matrix: multiply(projection, view),
        poses,
        world,
        view,
        inverseView: inverse(view),
        shot: shot.vcam,
        shotStart: shot.slot.start,
        fieldOfView: lens.FieldOfView,
        cameraPosition: world.slice(12, 15),
        near,
        far,
        poseSource: recordedPose ? "original Transform world getters" : "authored hierarchy adapter; original getter samples pending",
        poseTime: recordedPose?.time ?? time,
        projectionParams: [1, near, far, 1 / far],
        zBufferParams: gpuZBufferParams(near, far),
        timeVector: [time / 20, time, time * 2, time * 3]
      };
    },
    destroy() {
      closed = true;
      for (const binding of bindings) {
        binding.clip.destroy();
        binding.time.destroy();
        binding.output.destroy();
        binding.read.destroy();
      }
    }
  };
}
export {
  createCameraAnimation,
  inverse,
  multiply,
  trs
};
