import { createReadStream } from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import { assetManifest, assetRoot, publishAssets } from './scripts/assets.mjs';

function runtimeAssets() {
  let output, building = false;
  return {
    name: 'runtime-assets',
    configResolved(config) { output = path.resolve(config.root, config.build.outDir); building = config.command === 'build'; },
    async configureServer(server) {
      const manifest = await assetManifest();
      server.middlewares.use((req, res, next) => {
        const pathname = new URL(req.url, 'http://localhost').pathname;
        const file = manifest.files[pathname];
        if (!file) return next();
        if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405, { Allow: 'GET, HEAD' }).end();
        const type = pathname.endsWith('.json') ? 'application/json' : pathname.endsWith('.png') ? 'image/png' : pathname.endsWith('.gzip') ? 'application/gzip' : 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': type, 'Content-Length': file.bytes,
          'Cache-Control': pathname.startsWith('/data/') ? 'no-cache' : 'public, max-age=31536000, immutable' });
        if (req.method === 'HEAD') return res.end();
        const stream = createReadStream(path.join(assetRoot, file.path));
        res.once('close', () => stream.destroy());
        stream.on('error', error => res.destroy(error)).pipe(res);
      });
    },
    async closeBundle() { if (building) await publishAssets(output); },
  };
}

export default defineConfig({
  base: './',
  publicDir: false,
  cacheDir: '.cache/vite',
  server: { watch: { ignored: ['**/assets/**', '**/dist/**'] } },
  plugins: [runtimeAssets()],
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    rollupOptions: {
      output: { entryFileNames: '[name].js', assetFileNames: 'stellar-draw[extname]' },
    },
  },
});
