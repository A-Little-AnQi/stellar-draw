import { decodeBytes } from "./renderer.js";
function reconstructTangents(mesh) {
  const floats = (value) => new Float32Array(decodeBytes(value).slice().buffer);
  const p = floats(mesh.positions), uv = floats(mesh.uv), normals = floats(mesh.normals);
  const bytes = decodeBytes(mesh.indices), count = mesh.vertices;
  const total = mesh.submeshes.reduce((sum2, sub) => sum2 + sub.indexCount, 0);
  const indices = bytes.byteLength === total * 2 ? new Uint16Array(bytes.slice().buffer) : new Uint32Array(bytes.slice().buffer);
  const sum = new Float64Array(count * 3), output = new Float32Array(count * 4);
  for (let at = 0; at < indices.length; at += 3) {
    const [a, b, c] = indices.slice(at, at + 3);
    const du1 = uv[b * 2] - uv[a * 2], dv1 = uv[b * 2 + 1] - uv[a * 2 + 1];
    const du2 = uv[c * 2] - uv[a * 2], dv2 = uv[c * 2 + 1] - uv[a * 2 + 1];
    const divisor = du1 * dv2 - du2 * dv1;
    if (Math.abs(divisor) < 1e-12) continue;
    for (let axis = 0; axis < 3; axis++) {
      const tangent = ((p[b * 3 + axis] - p[a * 3 + axis]) * dv2 - (p[c * 3 + axis] - p[a * 3 + axis]) * dv1) / divisor;
      for (const vertex of [a, b, c]) sum[vertex * 3 + axis] += tangent;
    }
  }
  for (let i = 0; i < count; i++) {
    const n = normals.slice(i * 3, i * 3 + 3), t = Array.from(sum.slice(i * 3, i * 3 + 3));
    const dot = t.reduce((v, x, axis) => v + x * n[axis], 0);
    let q = t.map((x, axis) => x - n[axis] * dot);
    if (Math.hypot(...q) < 1e-10) q = Math.abs(n[1]) < 0.99 ? [n[2], 0, -n[0]] : [0, -n[2], n[1]];
    const length = Math.hypot(...q);
    output.set([...q.map((x) => x / length), 1], i * 4);
  }
  return output;
}
export {
  reconstructTangents
};
