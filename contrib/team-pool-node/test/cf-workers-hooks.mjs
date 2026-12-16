// Resolve hook：把 Workers 专属的 "cloudflare:workers" 说明符指向本地替身，
// 使 Cloudflare 版 worker.js 能在 Node 里**原样加载**（一行源码都不改）。
// 与 tests/helpers/echo-sdk-hooks.mjs 同一手法。
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'cloudflare:workers') {
    return {
      url: new URL('./cf-workers-stub.mjs', import.meta.url).href,
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}
