import { handleProxyRequest, type ProxyBindings } from "./proxy.ts";

export type { ProxyBindings } from "./proxy.ts";
export { resetHealthCache } from "./proxy.ts";

export default {
  async fetch(request: Request, bindings: ProxyBindings): Promise<Response> {
    return handleProxyRequest(request, bindings);
  },
};
