const base = new URL(import.meta.env.BASE_URL, document.baseURI);

export async function fetchAsset(resource, options) {
  const input = new URL(resource, location.href);
  if (input.origin !== location.origin) return fetch(resource, options);
  let relative = input.pathname.replace(/^\//, "");
  if (relative.startsWith(base.pathname.slice(1))) relative = relative.slice(base.pathname.length - 1);
  if (/\.json(?:\.gz)?$/.test(relative)) relative = `data/${relative.split("/").at(-1).replace(/\.gz$/, ".gzip")}`;
  const compressed = /^(?:ui-textures\/[^/]+\.bin|ui-fonts\/[^/]+\.(?:ttf|otf)|gacha-audio\/[^/]+\.wav)$/.test(relative);
  const response = await fetch(new URL(relative + (compressed ? ".gzip" : ""), base), options);
  if (!response.ok || !compressed) return response;
  const headers = new Headers(response.headers);
  headers.delete("Content-Length");
  headers.delete("Content-Encoding");
  return new Response(response.body.pipeThrough(new DecompressionStream("gzip")), {
    status: response.status, statusText: response.statusText, headers,
  });
}
