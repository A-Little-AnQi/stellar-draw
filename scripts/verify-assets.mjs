import { verifyAssets } from './assets.mjs';

const result = await verifyAssets();
console.log(`已校验 ${result.files} 个素材文件，共 ${(result.bytes / 1024 / 1024).toFixed(1)} MiB。`);
