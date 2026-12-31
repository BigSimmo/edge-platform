import type { Env } from "./types.ts";

/**
 * The new dashboard page. Its file holds the owner's private text, so it lives in the private store
 * and never in this repository. Only a file whose SHA-256 is pinned below is ever served: a changed
 * or tampered file is refused and the old page is shown instead.
 */
/** Each approved page has its own key, so the one before it stays in place and an older version of the hub still finds its own. */
export const HUB_V2_PAGE_KEY = "hub:v2:page:75439d01";
export const HUB_V2_SWITCH_KEY = "hub:v2:on";
/** SHA-256 (hex) of the approved page file. Empty means no page is approved, so nothing is served. */
export const HUB_V2_PAGE_SHA256 = "75439d010970eb3b45b6b12fda35d21c2eaa4201100a8cc7ad7db404ea78043f";
export const HUB_V2_NONCE_MARK = "__HUB_NONCE__";

export function isHubV2Path(path: string): boolean {
  return path === "/v2" || path === "/classic";
}

/** The private store normally answers in milliseconds. If it hangs, the old page is served instead. */
const READ_LIMIT_MS = 1500;

async function readKey(env: Env, key: string): Promise<string | null> {
  if (!env.OAUTH_KV) return null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      env.OAUTH_KV.get(key),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), READ_LIMIT_MS); }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The new page for this path, or null when the old page should be served. Never throws. */
export async function loadHubV2(env: Env, path: string, nonce: string, pinned = HUB_V2_PAGE_SHA256): Promise<string | null> {
  if (!/^[0-9a-f]{64}$/.test(pinned) || path === "/classic") return null;
  // Only exactly "on" switches the root over. A missing value or a failed read means the old page.
  if (path !== "/v2" && (await readKey(env, HUB_V2_SWITCH_KEY)) !== "on") return null;
  try {
    const page = await readKey(env, HUB_V2_PAGE_KEY);
    if (!page || (await sha256Hex(page)) !== pinned) return null;
    // The pinned template predates Access protection for the manifest. Change only its local link.
    return page.replaceAll(HUB_V2_NONCE_MARK, nonce).replace(
      '<link rel="manifest" href="/manifest.webmanifest">',
      '<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">',
    );
  } catch {
    return null;
  }
}
