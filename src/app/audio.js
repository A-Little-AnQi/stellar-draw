import { fetchAsset } from "../assets.js";
const digest = async (bytes) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((value) => value.toString(16).padStart(2, "0")).join("");
function floatWave(bytes, expected) {
  const view = new DataView(bytes), text = (at) => String.fromCharCode(...new Uint8Array(bytes, at, 4));
  if (text(0) !== "RIFF" || text(8) !== "WAVE") throw new Error("原 PCM 容器无效");
  let format, data;
  for (let at = 12; at + 8 <= bytes.byteLength; ) {
    const count = view.getUint32(at + 4, true), start = at + 8;
    if (start + count > bytes.byteLength) throw new Error("原 PCM 段越界");
    if (text(at) === "fmt ") format = {
      encoding: view.getUint16(start, true),
      channels: view.getUint16(start + 2, true),
      sampleRate: view.getUint32(start + 4, true),
      bits: view.getUint16(start + 14, true)
    };
    if (text(at) === "data") data = new Uint8Array(bytes, start, count);
    at = start + count + (count & 1);
  }
  if (!format || format.encoding !== 3 || format.bits !== 32 || !data || format.channels !== expected.channels || format.sampleRate !== expected.sampleRate || data.byteLength !== expected.frames * expected.channels * 4) throw new Error("原 PCM 格式/样本数不符");
  return { ...format, data };
}
async function createSourceAudio() {
  const response = await fetchAsset("/audio-inputs.json");
  if (!response.ok) throw new Error("原声音输入读取失败");
  const packet = await response.json();
  if (packet.format !== "stellar-draw/audio-inputs/1") throw new Error("原声音索引版本不符");
  let context, generation = 0;
  const buffers = new Map(), audioBuffers = new Map(), nodes = new Set();
  const state = {
    enabled: true,
    context: null,
    verifiedMedia: [],
    scheduled: [],
    error: null,
    scope: ""
  };
  async function load(id) {
    if (!buffers.has(id)) buffers.set(id, (async () => {
      const source = packet.media[id];
      if (!source) throw new Error("原声音媒体缺失：" + id);
      const response2 = await fetchAsset(`/gacha-audio/${source.fileSha256}.wav`);
      if (!response2.ok) throw new Error("原 PCM 读取失败：" + response2.status);
      const bytes = await response2.arrayBuffer();
      if (bytes.byteLength !== source.bytes || await digest(bytes) !== source.fileSha256) throw new Error("原 PCM 文件身份不符");
      const wave = floatWave(bytes, source);
      if (await digest(wave.data) !== source.pcmSha256) throw new Error("原 PCM 采样身份不符");
      state.verifiedMedia.push({
        id,
        fileSha256: source.fileSha256,
        pcmSha256: source.pcmSha256,
        channels: source.channels,
        frames: source.frames,
        sampleRate: source.sampleRate
      });
      return { source, wave };
    })());
    return buffers.get(id);
  }
  function stop() {
    generation++;
    for (const node of nodes) {
      try {
        node.stop();
      } catch {
      }
      node.disconnect();
    }
    nodes.clear();
  }
  function playable(id, input) {
    if (!audioBuffers.has(id)) {
      const { source, wave } = input;
      const buffer = context.createBuffer(source.channels, source.frames, source.sampleRate);
      const view = new DataView(wave.data.buffer, wave.data.byteOffset, wave.data.byteLength);
      for (let channel = 0; channel < source.channels; channel++) {
        const output = buffer.getChannelData(channel);
        for (let frame = 0; frame < source.frames; frame++) output[frame] = view.getFloat32((frame * source.channels + channel) * 4, true);
      }
      audioBuffers.set(id, buffer);
    }
    return audioBuffers.get(id);
  }
  return {
    state,
    stop,
    async prepare() {
      await Promise.all(Object.keys(packet.media).map(load));
    },
    unlock() {
      if (!context) context = new AudioContext({ sampleRate: 48e3 });
      return context.resume().then(() => {
        state.context = context.state;
      });
    },
    setEnabled(value) {
      state.enabled = Boolean(value);
      if (!value) stop();
    },
    async play(schedule, playhead = 0) {
      stop();
      const token = generation;
      if (!state.enabled) return;
      if (!context || context.state !== "running") throw new Error("原声音需要点击抽卡后启动");
      const pending = [];
      for (const clip of schedule) {
        if (clip.clipIn !== 0 || clip.timeScale !== 1 || clip.stopBehaviour !== 0 || clip.stopEvent) {
          throw new Error("此原声音 Timeline 的变速/停止分支尚未接通");
        }
        const event = packet.events[clip.soundName];
        if (!event) throw new Error("原声音事件缺失：" + clip.soundName);
        for (const action of event.actions) {
          const id = String(action.mediaId), input = await load(id);
          if (token !== generation) return;
          pending.push({ clip, action, input, buffer: playable(id, input) });
        }
      }
      if (token !== generation) return;
      playhead = typeof playhead === "function" ? playhead() : playhead;
      if (!Number.isFinite(playhead) || playhead < 0) throw new Error("原声音播放时间无效");
      const when = context.currentTime + 0.02;
      state.scheduled = [];
      for (const { clip, action, input, buffer } of pending) {
        const { source } = input;
        const offset = Math.max(0, playhead - clip.start);
        if (offset >= source.duration) continue;
        const node = context.createBufferSource();
        node.buffer = buffer;
        node.connect(context.destination);
        nodes.add(node);
        node.onended = () => {
          nodes.delete(node);
          node.disconnect();
        };
        node.start(when + Math.max(0, clip.start - playhead), offset);
        state.scheduled.push({
          soundName: clip.soundName,
          eventId: packet.events[clip.soundName].eventId,
          mediaId: action.mediaId,
          start: clip.start,
          offset,
          duration: source.duration,
          sourceFileSha256: source.fileSha256
        });
      }
    },
    destroy() {
      stop();
      context?.close();
      buffers.clear();
      audioBuffers.clear();
    }
  };
}
export {
  createSourceAudio
};
