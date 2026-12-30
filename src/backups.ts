import type { BackupSnapshotMeta, BackupUploadRequest, Env } from "./types";
import { newestBackupPerKind } from "./hubPanels";
import { getHubState } from "./state";

export const MAX_BACKUP_BYTES = 2 * 1024 * 1024; // 2 MiB ciphertext limit
const MAX_B64_CHARS = Math.ceil((MAX_BACKUP_BYTES * 4) / 3) + 16;
const STORAGE_PREFIX = "backups/";

export interface StoredBackupPayload {
  meta: BackupSnapshotMeta;
  ciphertextB64: string;
  ivB64: string;
  sha256: string;
  keyVersion: string;
}

function decodeBase64Strict(b64: string, fieldName: string): Uint8Array {
  const cleaned = b64.replace(/\s+/g, "");
  if (!cleaned || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) {
    throw new Error(`${fieldName} must be valid base64`);
  }
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function sanitizeBackupId(rawId?: string): string {
  if (rawId !== undefined && rawId !== null && rawId.trim() !== "") {
    const trimmed = rawId.trim();
    if (!/^[A-Za-z0-9_-]{3,80}$/.test(trimmed)) {
      throw new Error("id must match ^[A-Za-z0-9_-]{3,80}$");
    }
    return trimmed;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `bkp_${stamp}_${crypto.randomUUID().slice(0, 8)}`;
}

function storageKey(id: string): string {
  return `${STORAGE_PREFIX}${id}.json`;
}

export async function putEncryptedBackup(env: Env, input: BackupUploadRequest): Promise<BackupSnapshotMeta> {
  const label = typeof input.label === "string" ? input.label.trim() : "";
  if (!label) {
    throw new Error("label is required");
  }
  if (typeof input.ciphertextB64 !== "string" || !input.ciphertextB64.trim()) {
    throw new Error("ciphertextB64 is required");
  }
  if (input.ciphertextB64.length > MAX_B64_CHARS) {
    throw new Error(`Encrypted backup exceeds ${MAX_BACKUP_BYTES} byte limit`);
  }
  if (typeof input.ivB64 !== "string" || !input.ivB64.trim()) {
    throw new Error("ivB64 is required");
  }
  const sha256 = typeof input.sha256 === "string" ? input.sha256.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error("sha256 must be a 64-character hex digest");
  }

  const ciphertextBytes = decodeBase64Strict(input.ciphertextB64, "ciphertextB64");
  if (ciphertextBytes.byteLength === 0) {
    throw new Error("ciphertextB64 cannot be empty");
  }
  if (ciphertextBytes.byteLength > MAX_BACKUP_BYTES) {
    throw new Error(`Encrypted backup exceeds ${MAX_BACKUP_BYTES} byte limit`);
  }

  const ivBytes = decodeBase64Strict(input.ivB64, "ivB64");
  if (ivBytes.byteLength !== 12) {
    throw new Error("ivB64 must decode to a 12-byte AES-GCM nonce");
  }

  const keyVersion =
    typeof input.keyVersion === "string" && input.keyVersion.trim() ? input.keyVersion.trim().slice(0, 32) : "v1";
  const id = sanitizeBackupId(input.id);
  const createdAt = new Date().toISOString();
  if (!env.BACKUPS_R2) {
    throw new Error("BACKUPS_R2 binding is not configured");
  }
  const backend: "r2" = "r2";

  const meta: BackupSnapshotMeta = {
    id,
    label: label.slice(0, 120),
    created_at: createdAt,
    size_bytes: ciphertextBytes.byteLength,
    sha256,
    storage_backend: backend,
    key_version: keyVersion,
  };

  const blob = JSON.stringify({
    id: meta.id,
    label: meta.label,
    created_at: meta.created_at,
    size_bytes: meta.size_bytes,
    sha256: meta.sha256,
    keyVersion: meta.key_version,
    ivB64: input.ivB64.trim(),
    ciphertextB64: input.ciphertextB64.trim(),
  });

  // Stores only the encrypted snapshot payload passed here; full Cloudflare account/Access/DNS/Secrets Store config
  // must be exported separately outside the Worker snapshot.
  const key = storageKey(meta.id);
  await env.BACKUPS_R2.put(key, blob, {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });

  const state = getHubState(env);
  try {
    return await state.recordBackupSnapshot(meta);
  } catch (err) {
    // Only delete the newly uploaded R2 object when D1 definitively reports no row for this id;
    // on an ambiguous read failure, keep the ciphertext rather than risk a dangling record or lost backup.
    let existing: BackupSnapshotMeta | null | undefined;
    try {
      existing = await state.getBackupSnapshot(meta.id);
    } catch {
      existing = undefined;
    }
    if (
      existing &&
      existing.id === meta.id &&
      existing.label === meta.label &&
      existing.created_at === meta.created_at &&
      existing.size_bytes === meta.size_bytes &&
      existing.sha256 === meta.sha256 &&
      existing.key_version === meta.key_version
    ) {
      return existing;
    }
    if (existing === null) await env.BACKUPS_R2.delete(key).catch(() => {});
    throw err;
  }
}

export async function listBackups(env: Env, limit = 20): Promise<BackupSnapshotMeta[]> {
  return await getHubState(env).listBackupSnapshots(limit);
}

/** Newest snapshot of each kind. Hub health uses this so a crowded recent list cannot hide a stale kind. */
export async function listNewestBackupsPerKind(env: Env): Promise<BackupSnapshotMeta[]> {
  const state = getHubState(env);
  const rows = typeof state.listAllBackupSnapshots === "function"
    ? await state.listAllBackupSnapshots()
    : await state.listBackupSnapshots(100);
  return newestBackupPerKind(rows);
}

export async function getEncryptedBackup(env: Env, id: string): Promise<StoredBackupPayload | null> {
  const cleanId = id.trim();
  if (!cleanId) return null;

  const state = getHubState(env);
  const meta = await state.getBackupSnapshot(cleanId);
  if (!meta) return null;

  const key = storageKey(cleanId);
  let rawText: string | null = null;
  if (meta.storage_backend === "r2" && env.BACKUPS_R2) {
    const obj = await env.BACKUPS_R2.get(key);
    rawText = obj ? await obj.text() : null;
  } else if (env.BACKUPS_KV) {
    rawText = await env.BACKUPS_KV.get(key, "text");
  }

  if (!rawText) return null;
  const parsed = JSON.parse(rawText) as {
    ciphertextB64?: string;
    ivB64?: string;
    sha256?: string;
    keyVersion?: string;
  };
  if (!parsed.ciphertextB64 || !parsed.ivB64) {
    return null;
  }

  return {
    meta,
    ciphertextB64: parsed.ciphertextB64,
    ivB64: parsed.ivB64,
    sha256: parsed.sha256 || meta.sha256,
    keyVersion: parsed.keyVersion || meta.key_version,
  };
}
