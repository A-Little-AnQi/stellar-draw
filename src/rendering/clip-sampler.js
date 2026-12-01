import { fetchAsset } from "../assets.js";
const sampleShader = (

  `
struct Channel {
  first: u32,
  count: u32,
}
struct Layout {
  streamed: u32,
  dense: u32,
  frames: u32,
  total: u32,
  rate: f32,
  begin: f32,
  start: f32,
  stop: f32,
}
@group(0) @binding(0) var<uniform> clipInfo: Layout;
@group(0) @binding(1) var<storage, read> channels: array<Channel>;

@group(0) @binding(2) var<storage, read> keys: array<f32>;
@group(0) @binding(3) var<storage, read> samplesAndConstants: array<f32>;
@group(0) @binding(4) var<storage, read> times: array<f32>;
@group(0) @binding(5) var<storage, read_write> output: array<f32>;

fn streamedSample(lane: u32, time: f32) -> f32 {
  let channel = channels[lane];
  var lo = channel.first;
  var hi = lo + channel.count;
  while (lo + 1u < hi) {
    let mid = lo + (hi - lo) / 2u;
    if (keys[mid * 5u] <= time) { lo = mid; } else { hi = mid; }
  }
  let at = lo * 5u;
  let dt = max(time - keys[at], 0.0);
  if (dt == 0.0 || lo + 1u == channel.first + channel.count ||
      (keys[at+1u] == 0.0 && keys[at+2u] == 0.0 && keys[at+3u] == 0.0)) {
    return keys[at+4u];
  }
  return ((keys[at+1u] * dt + keys[at+2u]) * dt + keys[at+3u]) * dt + keys[at+4u];
}

@compute @workgroup_size(64)
fn sampleClip(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= clipInfo.total || id.y >= arrayLength(&times)) { return; }
  let time = clamp(times[id.y], clipInfo.start, clipInfo.stop);
  var value: f32;
  if (id.x < clipInfo.streamed) {
    value = streamedSample(id.x, time);
  } else if (id.x < clipInfo.streamed + clipInfo.dense) {
    let frame = clamp((time - clipInfo.begin) * clipInfo.rate, 0.0, f32(clipInfo.frames - 1u));
    let first = u32(floor(frame));
    let second = min(first + 1u, clipInfo.frames - 1u);
    let lane = id.x - clipInfo.streamed;
    value = mix(samplesAndConstants[first * clipInfo.dense + lane],
                samplesAndConstants[second * clipInfo.dense + lane], fract(frame));
  } else {
    value = samplesAndConstants[clipInfo.frames * clipInfo.dense + id.x - clipInfo.streamed - clipInfo.dense];
  }
  output[id.y * clipInfo.total + id.x] = value;
}`
);
function words(base64) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  if (bytes.length % 4) throw new Error("动画数据未对齐");
  return new Uint32Array(bytes.buffer);
}
function prepareClip(clip) {
  const stream = words(clip.stream);
  const floats = new Float32Array(stream.buffer);
  const lanes = Array.from({ length: clip.streamCount }, () => []);
  for (let i = 0; i < stream.length; ) {
    if (i + 2 > stream.length) throw new Error("动画关键帧头不完整");
    const time = floats[i++];
    const count = stream[i++];
    if (count > (stream.length - i) / 5) throw new Error("动画关键帧数据不完整");
    for (let key = 0; key < count; key++) {
      const lane = lanes[stream[i++]];
      if (!lane || !Number.isFinite(time) || lane.length && time < lane.at(-5)) {
        throw new Error("动画曲线索引或时间无效");
      }
      const coeff = floats.subarray(i, i + 4);
      if (!coeff.every(Number.isFinite)) throw new Error("动画曲线含不支持的系数");
      lane.push(time, ...coeff);
      i += 4;
    }
  }
  const channels = new Uint32Array(lanes.length * 2);
  const keys = new Float32Array(lanes.reduce((total2, lane) => total2 + lane.length, 0));
  let offset = 0;
  lanes.forEach((lane, id) => {
    if (!lane.length) throw new Error("动画曲线缺少关键帧");
    channels.set([offset / 5, lane.length / 5], id * 2);
    keys.set(lane, offset);
    offset += lane.length;
  });
  const dense = words(clip.dense);
  if (dense.length !== clip.denseFrames * clip.denseCount || clip.denseCount && (!clip.denseFrames || !(clip.denseRate > 0))) {
    throw new Error("动画采样数量或帧率无效");
  }
  const constants = words(clip.constants);
  const samples = new Uint32Array(dense.length + constants.length);
  samples.set(dense);
  samples.set(constants, dense.length);
  const total = lanes.length + clip.denseCount + constants.length;
  if (!total || !Number.isFinite(clip.start) || !(clip.stop >= clip.start)) {
    throw new Error("动画片段范围无效");
  }
  const params = new Uint32Array(8);
  params.set([lanes.length, clip.denseCount, clip.denseFrames, total]);
  new Float32Array(params.buffer).set([clip.denseRate, clip.denseStart, clip.start, clip.stop], 4);
  return { params, channels, keys, samples, total };
}
function upload(device, label, data, usage, minimumSize = 4) {
  const buffer = device.createBuffer({
    label,
    usage,
    size: Math.max(minimumSize, data.byteLength),
    mappedAtCreation: true
  });
  new Uint8Array(buffer.getMappedRange()).set(
    new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  );
  buffer.unmap();
  return buffer;
}
async function createClipSampler(device) {
  const module = device.createShaderModule({ label: "Unity AnimationClip", code: sampleShader });
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module, entryPoint: "sampleClip" }
  });
  return function bindClip(clip) {
    const { params, channels, keys, samples, total } = prepareClip(clip);
    const buffers = [];
    try {
      for (const [label, data, usage, minimumSize = 4] of [
        ["Clip layout", params, GPUBufferUsage.UNIFORM],
        ["Stream channels", channels, GPUBufferUsage.STORAGE, 8],
        ["Stream keys", keys, GPUBufferUsage.STORAGE],
        ["Dense and constant curves", samples, GPUBufferUsage.STORAGE]
      ]) buffers.push(upload(device, label, data, usage, minimumSize));
    } catch (error) {
      buffers.forEach((b) => b.destroy());
      throw error;
    }
    let disposed = false;
    return {
      channelCount: total,

      encode(encoder, times, output, count) {
        if (disposed || !Number.isSafeInteger(count) || count <= 0 || count > device.limits.maxComputeWorkgroupsPerDimension || times.size < count * 4 || output.size < total * count * 4) {
          throw new RangeError("动画采样缓冲区或帧数无效");
        }
        const entries = buffers.map((buffer, binding) => ({ binding, resource: { buffer } }));
        entries.push({ binding: 4, resource: { buffer: times, size: count * 4 } });
        entries.push({ binding: 5, resource: { buffer: output, size: count * total * 4 } });
        const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
        const pass = encoder.beginComputePass({ label: clip.name });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(Math.ceil(total / 64), count);
        pass.end();
      },
      destroy() {
        if (!disposed) buffers.forEach((b) => b.destroy());
        disposed = true;
      }
    };
  };
}
async function loadCutsceneInputs(url = "./cutscene-inputs.json.gz", signal) {
  const response = await fetchAsset(url, { signal });
  if (!response.ok || !response.body) throw new Error(`演出数据读取失败 (${response.status})`);
  const decoded = response.body.pipeThrough(new DecompressionStream("gzip"));
  const packet = await new Response(decoded).json();
  if (packet.format !== 1) throw new Error("无法识别的演出数据版本");
  resolveSerializedDirectorBindings(packet);
  return packet;
}
function resolveSerializedDirectorBindings(packet) {
  const changes = [];
  for (const [scenePath, scene] of Object.entries(packet.scenes)) {
    const directors = Object.values(scene.objects).filter(([kind]) => kind === "PlayableDirector");
    if (directors.length !== 1) throw new Error(`原场景缺少唯一 Director：${scenePath}`);
    const records = directors[0][1].m_SceneBindings;
    if (!Array.isArray(records)) throw new Error(`原 Director 绑定向量缺失：${scenePath}`);
    const resolve = (pointer) => {
      const id = typeof pointer?.m_PathID === "string" ? pointer.m_PathID : Number.isSafeInteger(pointer?.m_PathID) ? String(pointer.m_PathID) : null;
      if (id === null || !/^-?\d+$/.test(id)) throw new Error("原 Director PPtr 身份无效");
      if (id === "0") return null;
      const file = pointer.m_FileID;
      if (!Number.isInteger(file) || file < 0 || file > scene.externals.length) {
        throw new Error("原 Director PPtr 超出依赖表");
      }
      return `${file ? scene.externals[file - 1] : scene.cab}:${id}`;
    };
    const bindings = new Map();
    for (const record of records) {
      const key = resolve(record.key);
      if (!bindings.has(key)) bindings.set(key, resolve(record.value));
    }
    for (const [key, track] of Object.entries(scene.timeline.tracksById)) {
      const binding = bindings.get(key) ?? null;
      if (track.sceneBinding !== binding) changes.push({
        scene: scenePath,
        track: key,
        previous: track.sceneBinding,
        resolved: binding
      });
      track.sceneBinding = binding;
    }
  }
  packet.directorBindingResolution = { rule: "native ordered-vector first match", changes };
  return packet.directorBindingResolution;
}
function animationForTrack(packet, scenePath, trackId, index) {
  const timeline = packet.scenes[scenePath]?.timeline;
  const track = timeline?.tracksById[trackId];
  if (track?.class !== "AnimationTrack") throw new Error("找不到原始动画轨道");
  const slot = track.clips[index];
  const clipId = slot ? timeline.assetsById[slot.asset]?.clip : track.clips.length === 0 && index === 0 ? track.animationClip : null;
  const animation = packet.resources[clipId];
  if (!animation || !Object.hasOwn(animation, "stream")) throw new Error("轨道没有绑定此动画片段");
  return { animation, clipId, track, slot: slot ?? null };
}
export {
  animationForTrack,
  createClipSampler,
  loadCutsceneInputs,
  resolveSerializedDirectorBindings
};
