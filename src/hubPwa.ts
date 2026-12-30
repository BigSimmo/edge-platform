/**
 * PWA assets for the hub (installable iPhone web app). None of these contain data.
 * The Worker serves static assets without app data. Cloudflare Access protects them at the edge.
 * /sw.js is served behind the same auth as /hub.
 */
import { HUB_ICON_192_B64, HUB_ICON_512_B64, HUB_ICON_MASKABLE_512_B64 } from "./hubIcons";
import { EMERGENCY_FOOT, EMERGENCY_STEPS, EMERGENCY_TITLE } from "./hubEmergency";

export const HUB_SW_VERSION = "hub-shell-v4";
export const HUB_PUBLIC_ASSET_PATHS = new Set(["/manifest.webmanifest", "/icon.svg", "/apple-touch-icon.png", "/icon-192.png", "/icon-512.png", "/icon-maskable-512.png"]);

export const HUB_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 180"><rect width="180" height="180" fill="#0e1217"/><rect x="52" y="48" width="20" height="84" rx="3" fill="#e5e9ef"/><rect x="108" y="48" width="20" height="84" rx="3" fill="#e5e9ef"/><rect x="52" y="80" width="76" height="16" fill="#b08d57"/></svg>`;

/** 180x180 PNG (slate background, "H" monogram, brass crossbar), generated once from HUB_ICON_SVG. */
export const HUB_APPLE_TOUCH_ICON_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAALQAAAC0CAIAAACyr5FlAAAFgUlEQVR4AeydwW0UUQyGo9zJAUWiBVIANxLRQRpAnOmAlTgjLR1wRjSQDlDCjQJCETmFBrC015nR2HiePfaHRjnsPD/b3/9pT0Q5v3j5igcCkwTOz/gHgRkCyDEDho/PzpADC2YJIMcsGl4gBw7MEkCOWTS8QA6DA11KkKNL0oY9kcMArUsJcnRJ2rAnchigdSlBji5JG/ZEDgO0LiXI0SVpw56uchj6U5KYAHIkDid6NOSITiBxf+RIHE70aMgRnUDi/siROJzo0ZAjOoHE/ZEjOpzE/ZEjcTjRoyFHdAKJ+yNH4nCiR0OO6AQS90eOxOFEj4Yc0Qkk7o8cicOJHi2vHNFk6M/vyuLAPAG+OebZtH+DHO0VmAeAHPNs2r9BjvYKzANAjnk27d8gRykFfJdBDl+epW5DjlJx+i6DHL48S92GHKXi9F0GOXx5lroNOUrF6bsMcvjyLHVbEzlKZTZsGeQYhnp/jZBjf5kNmzi1HJeXl8fj14eHX4+Pf1Y+clhKpHAYQWkk7aSptF45pByTw1IihVKe9kktx+FwuL29VRGUw1IihSOJSztpKq3XN5XDUiKF60vGn0wtx/XNjY2IuXBwu8FzardLLcfFiwvtPqfz5sJTufanuZ25UDuh7XxqOWwrUeVEgP997gWy4j18c1RM1Wkn5HACWfEa5KiYqtNOyOEEsuI1yFExVaedkMMJZMVrkEOfapsK5GgTtX5R5NAza1OBHG2i1i+KHHpmbSqQo03U+kWRQ8+sTQVytIlav6inHPruVKQmgByp44kdDjli+afujhyp44kdDjli+afujhyp44kdDjli+afujhzB8WRujxyZ0wmeDTmCA8jcHjkypxM8G3IEB5C5fWo5fv/4aH6+f3437DEPKYXIkZkAs80SSP3NMTs1L4YQSCvHkO1pskgAORbx9H6JHL3zX9weORbx9H6JHL3zX9weORbx9H6JHL3zX9weORbx7Oyl87jI4Qy00nXIUSlN512QwxlopeuQo1KazrsghzPQStelluPN+2/m58OXn8Me85BSmFmm1HJkBtdhth5ydEhygx2RYwOoVa5EjipJbrAHcmwAtcqVyFElyQ32QI4NoFa5EjmqJLnBHsixAdQaV57xBwCrBLnFHnxzbEG1yJ3IUSTILdZAji2oFrkTOYoEucUayLEF1SJ3IkeRILdYAznUVPsUIEefrNWbIocaWZ8C5OiTtXpT5FAj61OAHH2yVm+KHGpkfQqQo0/W6k0d5VD3piA5AeRIHlDkeMgRST95b+RIHlDkeMgRST95b+RIHlDkeMgRST95b+SIDSh199RyPP99tsEzFw5uN3hO7Xap5Xi4v9fuczpvLjyVa3+a25kLtRPazqeW43g83t3dPT09rd9NDkuJFK4v+f+T0k6aSuv1V8lhKZHC9SXjT6aWQwgeDp+ur99eXb1e+chhKZHCkSilnTSV1iuHlGNyWEqkcOSc2l6p5dAuw3lfAsjhy7PUbchRKk7fZbLK4bslt5kIIIcJW48i5OiRs2lL5DBh61GEHD1yNm2JHCZsPYqQo0fOpi2Rw4QtZ5H3VMjhTbTQfchRKEzvVZDDm2ih+5CjUJjeqyCHN9FC9yFHoTC9V0EOb6KF7mshR6G8hq6CHENx76sZcuwrr6HTIsdQ3Ptqhhz7ymvotMgxFPe+miHHvvIaOi1yDMW9o2YyKnIIBJ5pAsgxzYVPhQByCASeaQLIMc2FT4UAcggEnmkCyDHNhU+FAHIIBJ5pAsgxzWX+00ZvkKNR2NpVkUNLrNF55GgUtnZV5NASa3QeORqFrV0VObTEGp1HjkZha1f1k0PbmfPpCSBH+ojiBkSOOPbpOyNH+ojiBkSOOPbpOyNH+ojiBvwHAAD//xMcqIsAAAAGSURBVAMAxZfAJPhU6LAAAAAASUVORK5CYII=";

export function hubManifest(hostname: string): Record<string, unknown> {
  const start = hostname === "hub.joshsimpson.me" ? "/" : "/hub";
  return {
    id: start,
    name: "Josh's hub",
    short_name: "Hub",
    description: "Read-only status hub: what needs you, and how your agents and services are doing.",
    lang: "en-AU",
    dir: "ltr",
    categories: ["productivity", "utilities"],
    start_url: start,
    scope: "/",
    display: "standalone",
    orientation: "any",
    theme_color: "#0e1217",
    background_color: "#0e1217",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
      { src: "/apple-touch-icon.png", sizes: "180x180", type: "image/png", purpose: "any" },
      { src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
    ],
    shortcuts: [
      { name: "Today", short_name: "Today", url: start + "#today", icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png" }] },
      { name: "Agents", short_name: "Agents", url: start + "#agents", icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png" }] },
    ],
  };
}

/** Static, public assets are the only things the service worker ever stores. */
export const HUB_SW_SHELL = ["/icon.svg", "/manifest.webmanifest", "/apple-touch-icon.png", "/icon-192.png", "/icon-512.png", "/icon-maskable-512.png"];

const escHtml = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Plain offline page (static text only: no data, no email). Shown when the network is down. */
const OFFLINE_CSS = ":root{color-scheme:light dark}body{margin:0;font:16px/1.5 system-ui,-apple-system,sans-serif;background:Canvas;color:CanvasText;padding:max(20px,env(safe-area-inset-top)) max(20px,env(safe-area-inset-right)) max(20px,env(safe-area-inset-bottom)) max(20px,env(safe-area-inset-left))}main{max-width:560px;margin:0 auto}.c{border:1px solid GrayText;border-radius:14px;padding:18px;margin:16px 0}h1{font-size:22px;margin:8px 0}li{margin:10px 0}a.b{display:inline-flex;align-items:center;min-height:48px;padding:0 20px;border-radius:12px;background:CanvasText;color:Canvas;font-weight:600;text-decoration:none}a.b:focus-visible{outline:3px solid Highlight;outline-offset:2px}";
export const OFFLINE_STYLE_SHA256 = "A+7kDQivUhbj8TzUOVEqY/PtyLj9MJ9Kgfdcp0P6kMw=";
export const OFFLINE_CSP = `default-src 'none'; style-src 'sha256-${OFFLINE_STYLE_SHA256}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
export const HUB_OFFLINE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="color-scheme" content="light dark"><meta name="theme-color" content="#0e1217"><title>Hub is offline</title><style>${OFFLINE_CSS}</style></head><body><main><p><a class="b" href="">Try again</a></p><h1>You're offline: the hub can't be reached</h1><p>Nothing is wrong with your agents just because this page can't load. If you need to stop agents right now:</p><div class="c"><h2>${escHtml(EMERGENCY_TITLE)}</h2><ol>${EMERGENCY_STEPS.map(([h, t]) => `<li><strong>${escHtml(h)}.</strong> ${escHtml(t)}</li>`).join("")}</ol><p>${escHtml(EMERGENCY_FOOT)}</p></div></main></body></html>`;

/**
 * The page HTML contains the signed-in address, so the service worker NEVER stores navigations or any
 * response except the static assets in HUB_SW_SHELL. /hub-api/ is never touched. Offline navigations get a
 * static emergency page (no data).
 */
export const HUB_SW_JS = `const CACHE = "__VERSION__";
const SHELL = __SHELL__;
const OFFLINE = __OFFLINE__;
const OFFLINE_CSP = __OFFLINE_CSP__;
self.addEventListener("install", (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => Promise.allSettled(SHELL.map(async (u) => {
    const res = await fetch(u, { redirect: "error", cache: "no-store" });
    const expected = u.endsWith(".png") ? "image/png" : u.endsWith(".svg") ? "image/svg+xml" : "application/manifest+json";
    // A successful HTML login response must never replace a manifest or icon.
    if (res.status === 200 && !res.redirected && res.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === expected) {
      await c.put(u, res);
    }
  }))).catch(() => {}));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith("hub-shell-v") && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/hub-api/")) return;
  if (req.mode === "navigate") {
    e.respondWith(fetch(req).catch(() => new Response(OFFLINE, { status: 503, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": OFFLINE_CSP, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" } })));
    return;
  }
  if (SHELL.includes(url.pathname)) {
    e.respondWith(caches.match(req, { cacheName: CACHE }).catch(() => undefined).then((hit) => hit || fetch(req)));
  }
});
`.replace("__VERSION__", HUB_SW_VERSION).replace("__SHELL__", JSON.stringify(HUB_SW_SHELL)).replace("__OFFLINE__", () => JSON.stringify(HUB_OFFLINE_HTML)).replace("__OFFLINE_CSP__", () => JSON.stringify(OFFLINE_CSP));

const ASSET_HEADERS = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-robots-tag": "noindex, nofollow" };

/** Returns the response for a PWA asset path, or null when the path is not one of them. */
export function servePwaAsset(path: string, hostname: string, method: string): Response | null {
  let body: BodyInit;
  let headers: Record<string, string>;
  if (path === "/manifest.webmanifest") {
    body = JSON.stringify(hubManifest(hostname));
    headers = { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "public, max-age=3600" };
  } else if (path === "/icon.svg") {
    body = HUB_ICON_SVG;
    headers = { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" };
  } else if (path === "/apple-touch-icon.png") {
    const bin = atob(HUB_APPLE_TOUCH_ICON_B64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    body = bytes;
    headers = { "content-type": "image/png", "cache-control": "public, max-age=86400" };
  } else if (path === "/icon-192.png" || path === "/icon-512.png" || path === "/icon-maskable-512.png") {
    const b64 = path === "/icon-192.png" ? HUB_ICON_192_B64 : path === "/icon-512.png" ? HUB_ICON_512_B64 : HUB_ICON_MASKABLE_512_B64;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    body = bytes;
    headers = { "content-type": "image/png", "cache-control": "public, max-age=86400" };
  } else if (path === "/sw.js") {
    body = HUB_SW_JS;
    headers = { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "service-worker-allowed": "/" };
  } else return null;
  return new Response(method === "HEAD" ? null : body, { headers: { ...headers, ...ASSET_HEADERS } });
}
