function hasParticleRuntimeProvider(name) {
  return [
    "unity_ObjectToWorld",
    "unity_WorldToObject",
    "unity_MatrixV",
    "unity_MatrixInvV",
    "unity_MatrixVP",
    "_WorldSpaceCameraPos",
    "_Time",
    "_SinTime",
    "_CosTime",
    "unity_DeltaTime",
    "_ProjectionParams",
    "_ScreenParams",
    "_ZBufferParams",
    "unity_WorldTransformParams",
    "_AutoExposureScale"
  ].includes(name);
}
function particleRuntimeValue(name, runtime) {
  const explicit = Object.hasOwn(runtime.uniforms ?? {}, name) ? runtime.uniforms[name] : Object.hasOwn(runtime, name) ? runtime[name] : void 0;
  if (name === "_AutoExposureScale") {
    const value = explicit ?? (runtime.exposureScale === void 0 ? void 0 : [runtime.exposureScale]);
    if (value !== void 0 && (typeof value === "number" ? value : value?.[0]) !== 0) {
      throw new Error("此预览尚未提供原生自动曝光纹理");
    }
    return value;
  }
  if (explicit !== void 0) return explicit;
  const aliases = {
    unity_ObjectToWorld: "modelMatrix",
    unity_WorldToObject: "inverseModelMatrix",
    unity_MatrixV: "viewMatrix",
    unity_MatrixInvV: "inverseViewMatrix",
    unity_MatrixVP: "cameraMatrix",
    _WorldSpaceCameraPos: "cameraPosition",
    _Time: "timeVector",
    _ProjectionParams: "projectionParams",
    _ZBufferParams: "zBufferParams",
    unity_WorldTransformParams: "worldTransformParams"
  };
  return aliases[name] ? runtime[aliases[name]] : void 0;
}
function writeParticleUniform(data, field, input) {
  const shape = field.shape;
  const [type, rows, columns, , arrayLength] = shape;
  const count = arrayLength || 1;
  const values = typeof input === "number" ? [input] : input;
  if (!values || values.length !== rows * columns * count || !Array.from(values).every(Number.isFinite) || ![0, 1].includes(type) || ![1, 2, 3, 4].includes(rows) || ![1, 2, 3, 4].includes(columns) || !Number.isInteger(arrayLength) || arrayLength < 0 || !Number.isInteger(field.byteOffset)) {
    throw new Error(`粒子运行时常量类型或形状不符：${field.name}`);
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let element = 0; element < count; element++) {
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        const index = (element * rows + row) * columns + column;
        const byteOffset = field.byteOffset + (arrayLength || rows > 1 ? (element * rows + row) * 16 : 0) + column * 4;
        if (rows > 1 && byteOffset >= data.byteLength && data.byteLength % 16 === 0) continue;
        if (byteOffset < 0 || byteOffset + 4 > data.byteLength || byteOffset % 4) throw new Error(`粒子运行时常量越界：${field.name}`);
        if (type === 1) {
          if (!Number.isInteger(values[index]) || values[index] < -2147483648 || values[index] > 2147483647) {
            throw new Error(`粒子运行时整数常量无效：${field.name}`);
          }
          view.setInt32(byteOffset, values[index], true);
        } else {
          if (!Number.isFinite(Math.fround(values[index]))) throw new Error(`粒子运行时常量超出 float32 范围：${field.name}`);
          view.setFloat32(byteOffset, values[index], true);
        }
      }
    }
  }
}
export {
  hasParticleRuntimeProvider,
  particleRuntimeValue,
  writeParticleUniform
};
