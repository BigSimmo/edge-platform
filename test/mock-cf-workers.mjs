import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        shortCircuit: true,
        url: new URL("./cf-workers-stub.mjs", import.meta.url).href,
      };
    }
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[a-z0-9]+$/i.test(specifier)) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) {
        return nextResolve(`${specifier}.ts`, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

// A test must never reach Josh's live system. Several health tests read the agent list through the real public address, so
// every CI run sent refused calls to the live task board (about 1,700 on 31 Dec 2026). Tests that need a reply set their own
// globalThis.fetch, which replaces this one.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const { hostname } = new URL(input instanceof Request ? input.url : String(input));
  if (hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]") return realFetch(input, init);
  throw new TypeError(`Tests may not call ${hostname}`);
};
