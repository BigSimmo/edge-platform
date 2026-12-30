import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  HERMES_BACKUP_STATE_KEY,
  PAPERCLIP_BACKUP_STATE_KEY,
  checkHermesBackupFreshness,
  checkHubSnapshotFreshness,
  checkPaperclipBackupFreshness,
  readPaperclipBackupObservation,
} from "../src/paperclipBackups.ts";
import type { Env } from "../src/types.ts";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-13T01:00:00Z");

function memoryKV() {
  const store = new Map<string, string>();
  return {
    store,
    kv: {
      async get(k: string) {
        return store.get(k) ?? null;
      },
      async put(k: string, v: string) {
        store.set(k, String(v));
      },
      async delete(k: string) {
        store.delete(k);
      },
    } as unknown as KVNamespace,
  };
}

function bucket(objects: Array<{ key: string; hoursAgo: number; size: number }>, pageSize = 1000) {
  const calls: Array<{ prefix?: string; cursor?: string }> = [];
  const all = objects.map((o) => ({ key: o.key, uploaded: new Date(NOW - o.hoursAgo * HOUR), size: o.size }));
  return {
    calls,
    r2: {
      async list(opts: { prefix?: string; cursor?: string; limit?: number }) {
        calls.push({ prefix: opts.prefix, cursor: opts.cursor });
        const filtered = all.filter((o) => o.key.startsWith(opts.prefix || ""));
        const start = opts.cursor ? Number(opts.cursor) : 0;
        const slice = filtered.slice(start, start + pageSize);
        const next = start + pageSize;
        return next < filtered.length
          ? { objects: slice, truncated: true, cursor: String(next), delimitedPrefixes: [] }
          : { objects: slice, truncated: false, delimitedPrefixes: [] };
      },
      async get() {
        throw new Error("contents must never be read");
      },
    } as unknown as R2Bucket,
  };
}

function withTelegram<T>(fn: (sent: string[]) => Promise<T>, ok = true): Promise<T> {
  const orig = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    assert.match(url, /^https:\/\/api\.telegram\.org\//);
    sent.push(JSON.parse(String(init?.body)).text);
    return ok
      ? new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 })
      : new Response("nope", { status: 500 });
  }) as typeof fetch;
  return fn(sent).finally(() => {
    globalThis.fetch = orig;
  });
}

function env(r2: R2Bucket | undefined, kv: KVNamespace): Env {
  return {
    PAPERCLIP_BACKUPS_R2: r2,
    OAUTH_KV: kv,
    TELEGRAM_BOT_TOKEN: "test-token",
    TELEGRAM_CHAT_ID: "123",
  } as unknown as Env;
}

describe("Edge Hub weekly snapshot alarm", () => {
  it("alerts once for a missed upload and reports recovery after a fresh upload", async () => {
    const { kv } = memoryKV();
    const deps = env(undefined, kv);
    let createdAt = new Date(NOW - 169 * HOUR).toISOString();
    deps.HUB_STATE = {
      idFromName: () => "primary",
      get: () => ({
        listBackupSnapshots: async (limit: number) => {
          assert.equal(limit, 1);
          return [{ created_at: createdAt }];
        },
      }),
    } as unknown as Env["HUB_STATE"];

    await withTelegram(async (sent) => {
      await checkHubSnapshotFreshness(deps, NOW);
      assert.equal(sent.length, 0);
    });

    createdAt = new Date(NOW - 171 * HOUR).toISOString();
    await withTelegram(async (sent) => {
      await checkHubSnapshotFreshness(deps, NOW);
      assert.equal(sent.length, 1);
    }, false);

    await withTelegram(async (sent) => {
      await checkHubSnapshotFreshness(deps, NOW);
      await checkHubSnapshotFreshness(deps, NOW + HOUR);
      createdAt = new Date(NOW).toISOString();
      await checkHubSnapshotFreshness(deps, NOW + HOUR);
      await checkHubSnapshotFreshness(deps, NOW + 2 * HOUR);
      assert.equal(sent.length, 2);
      assert.match(sent[0], /^RED: Edge Hub/);
      assert.match(sent[1], /^OK: A fresh encrypted Edge Hub/);
    });
  });
});

const healthy = [
  { key: "daily/paperclip-cloud-20261211-182525.tar.gz.age", hoursAgo: 30.5, size: 21_517_129 },
  { key: "daily/paperclip-cloud-20261212-030000.tar.gz.age", hoursAgo: 6, size: 22_876_232 },
  { key: "daily/paperclip-cloud-20261211-030012.tar.gz.age", hoursAgo: 46, size: 384_736 },
];

describe("Paperclip missed-backup alarm", () => {
  it("selects the encrypted dump across pages even when a checksum lands later", async () => {
    const newest = healthy[1];
    const b = bucket([
      { ...newest, hoursAgo: 5, key: newest.key + ".sha256", size: 109 },
      { ...newest, hoursAgo: 4, key: "daily/manifest.json", size: 50_000_000 },
      { ...newest, hoursAgo: 3, key: "daily/tmp/retry.tar.gz.age" },
      { ...newest, hoursAgo: 2, key: newest.key + ".tmp" },
      ...healthy,
    ], 2);
    const { kv, store } = memoryKV();
    const r = await checkPaperclipBackupFreshness(env(b.r2, kv), { nowMs: NOW, notify: false });
    assert.equal(r.ok, true);
    assert.equal(r.problem, null);
    assert.equal(r.objectCount, healthy.length);
    assert.equal(r.newestKey, newest.key);
    assert.equal(r.newestSizeBytes, newest.size);
    assert.equal(r.ageHours, newest.hoursAgo);
    assert.equal(r.recentMaxSizeBytes, healthy[0].size);
    assert.equal(store.size, 0);
  });

  it("never treats a fresh checksum as evidence of a successful backup", async () => {
    const newest = healthy[1];
    const sidecar = { key: newest.key + ".sha256", hoursAgo: 1, size: 109 };
    const check = (...objects: typeof healthy) =>
      checkPaperclipBackupFreshness(env(bucket([sidecar, ...objects]).r2, memoryKV().kv), { nowMs: NOW, notify: false });
    assert.equal((await check()).problem, "no_backups");
    assert.equal((await check({ ...newest, hoursAgo: 30 })).problem, "stale");
    assert.equal((await check({ ...newest, size: 109 })).problem, "too_small");
  });

  it("keeps the upload receipt separate from the daily monitor's own freshness", async () => {
    const { kv, store } = memoryKV();
    const b = bucket(healthy);
    const deps = env(b.r2, kv);

    store.set(PAPERCLIP_BACKUP_STATE_KEY, JSON.stringify({ last_checked_at: new Date(NOW), last_result_ok: true }));
    assert.equal((await readPaperclipBackupObservation(deps, NOW)).state, "unknown", "an older result has no upload receipt");
    await checkPaperclipBackupFreshness(deps, { nowMs: NOW, notify: false });
    assert.equal((await readPaperclipBackupObservation(deps, NOW)).state, "unknown", "a read-only check does not report monitor health");

    await withTelegram(async (sent) => {
      await checkPaperclipBackupFreshness(deps, { nowMs: NOW });
      assert.equal(sent.length, 0);
    });
    const calls = b.calls.length;
    const receipt = await readPaperclipBackupObservation(deps, NOW);
    assert.equal(receipt.state, "observed");
    assert.equal(Date.parse(receipt.last_uploaded_at!), NOW - 6 * HOUR);
    assert.equal(receipt.check_expires_at, NOW + 26 * HOUR);
    const expired = await readPaperclipBackupObservation(deps, NOW + 26 * HOUR + 1);
    assert.equal(expired.state, "unknown");
    assert.equal(expired.last_uploaded_at, receipt.last_uploaded_at);
    assert.equal(b.calls.length, calls, "the Hub only reads the persisted observation");
  });
  it("passes for a fresh, normal-sized backup and sends nothing", async () => {
    const { kv } = memoryKV();
    const b = bucket(healthy);
    await withTelegram(async (sent) => {
      const r = await checkPaperclipBackupFreshness(env(b.r2, kv), { nowMs: NOW });
      assert.equal(r.ok, true);
      assert.equal(r.problem, null);
      assert.equal(r.newestKey, "daily/paperclip-cloud-20261212-030000.tar.gz.age");
      assert.equal(r.ageHours, 6);
      assert.equal(sent.length, 0);
    });
    assert.ok(b.calls.every((c) => c.prefix === "daily/"));
  });

  it("alerts once when the newest backup is older than 26 hours, then stays quiet", async () => {
    const { kv } = memoryKV();
    const stale = healthy.map((o) => ({ ...o, hoursAgo: o.hoursAgo + 24 }));
    const b = bucket(stale);
    await withTelegram(async (sent) => {
      const r1 = await checkPaperclipBackupFreshness(env(b.r2, kv), { nowMs: NOW });
      assert.equal(r1.problem, "stale");
      assert.equal(r1.alertSent, true);
      assert.equal((await readPaperclipBackupObservation(env(b.r2, kv), NOW)).state, "missed");
      const r2 = await checkPaperclipBackupFreshness(env(b.r2, kv), { nowMs: NOW + HOUR });
      assert.equal(r2.problem, "stale");
      assert.equal(r2.alertSent, false);
      assert.equal(sent.length, 1);
      assert.match(sent[0], /Paperclip backup missed/);
    });
  });

  it("sends a recovery message once a fresh backup lands after an alert", async () => {
    const { kv } = memoryKV();
    const staleB = bucket(healthy.map((o) => ({ ...o, hoursAgo: o.hoursAgo + 24 })));
    const freshB = bucket(healthy);
    await withTelegram(async (sent) => {
      await checkPaperclipBackupFreshness(env(staleB.r2, kv), { nowMs: NOW });
      const r = await checkPaperclipBackupFreshness(env(freshB.r2, kv), { nowMs: NOW });
      assert.equal(r.ok, true);
      assert.equal(r.recoverySent, true);
      const r3 = await checkPaperclipBackupFreshness(env(freshB.r2, kv), { nowMs: NOW });
      assert.equal(r3.recoverySent, false);
      assert.equal(sent.length, 2);
      assert.match(sent[1], /^OK: Paperclip backups recovered/);
    });
  });

  it("flags a newest backup under half the recent largest as too small", async () => {
    const { kv } = memoryKV();
    const b = bucket([
      ...healthy,
      { key: "daily/paperclip-cloud-20261213-030000.tar.gz.age", hoursAgo: 1, size: 400_000 },
    ]);
    await withTelegram(async (sent) => {
      const r = await checkPaperclipBackupFreshness(env(b.r2, kv), { nowMs: NOW });
      assert.equal(r.problem, "too_small");
      assert.equal(sent.length, 1);
      assert.match(sent[0], /too small/);
    });
  });

  it("never calls a run of empty backups recovered, and needs a newer sound one", async () => {
    const { kv } = memoryKV();
    const night = (i: number, size: number) => ({ key: `daily/night-${String(i).padStart(2, "0")}.tar.gz.age`, hoursAgo: 1 + (20 - i) * 24, size });
    const upTo = (objects: ReturnType<typeof night>[], i: number) =>
      env(bucket(objects.map((o) => ({ ...o, hoursAgo: o.hoursAgo - (20 - i) * 24 }))).r2, kv);
    const nights = [night(0, 22_000_000), ...Array.from({ length: 10 }, (_, i) => night(i + 1, 200))];
    await withTelegram(async (sent) => {
      for (let i = 0; i <= 10; i++) {
        const r = await checkPaperclipBackupFreshness(upTo(nights.slice(0, i + 1), i), { nowMs: NOW });
        assert.equal(r.problem, i === 0 ? null : "too_small", `night ${i}`);
      }
      // The bad files are removed and the old good one is within the age limit: sound, but not new.
      const old = await checkPaperclipBackupFreshness(env(bucket([night(20, 22_000_000)].map((o) => ({ ...o, hoursAgo: 20 }))).r2, kv), { nowMs: NOW });
      assert.equal(old.recoverySent, false);
      assert.equal(sent.length, 1, "one message for the whole run of bad nights");
      const fresh = await checkPaperclipBackupFreshness(env(bucket([{ key: "daily/new.tar.gz.age", hoursAgo: 0.5, size: 21_000_000 }]).r2, kv), { nowMs: NOW });
      assert.equal(fresh.recoverySent, true);
      assert.equal(sent.filter((t) => t.startsWith("OK:")).length, 1);
    });
  });

  it("accepts a lasting smaller size after a week, and still tells of a later empty file", async () => {
    const { kv } = memoryKV();
    const sizes = [...Array(8).fill(22_000_000), ...Array(12).fill(10_000_000), 200, 0];
    await withTelegram(async (sent) => {
      const problems: unknown[] = [];
      for (let i = 0; i < sizes.length; i++) {
        const files = sizes.slice(0, i + 1).map((size, n) => ({ key: `daily/n${n}.tar.gz.age`, hoursAgo: 1 - n * 24, size }));
        problems.push((await checkPaperclipBackupFreshness(env(bucket(files).r2, kv), { nowMs: NOW + i * 24 * HOUR })).problem);
      }
      assert.equal(problems[13], "too_small", "six nights are not yet a week");
      assert.deepEqual(problems.slice(14), [null, null, null, null, null, null, "too_small", "too_small"]);
      assert.deepEqual(sent.map((t) => t.slice(0, 3)), ["RED", "OK:", "RED"]);
    });
  });

  it("tells of a further collapse while a smaller size is still being flagged, and retries if that failed to send", async () => {
    const { kv } = memoryKV();
    const run = (sizes: number[]) =>
      checkPaperclipBackupFreshness(env(bucket(sizes.map((size, n) => ({ key: `daily/n${n}.tar.gz.age`, hoursAgo: 1 + (sizes.length - 1 - n) * 24, size }))).r2, kv), { nowMs: NOW });
    await withTelegram(async (sent) => {
      await run([22_000_000]);
      await run([22_000_000, 10_000_000]);
      assert.equal(sent.length, 1);
    });
    await withTelegram(async () => { assert.equal((await run([22_000_000, 10_000_000, 0])).alertSent, false); }, false);
    await withTelegram(async (sent) => {
      await run([22_000_000, 10_000_000, 0]);
      await run([22_000_000, 10_000_000, 0, 200]);
      assert.equal(sent.length, 1);
    });
  });

  it("tells of a slow slide as well as a sudden drop", async () => {
    const { kv } = memoryKV();
    const sizes = [22_000_000, 10_000_000, 6_000_000, 3_500_000, 2_000_000, 1_200_000];
    await withTelegram(async (sent) => {
      for (let i = 0; i < sizes.length; i++) {
        const files = sizes.slice(0, i + 1).map((size, n) => ({ key: `daily/n${n}.tar.gz.age`, hoursAgo: 1 + (i - n) * 24, size }));
        await checkPaperclipBackupFreshness(env(bucket(files).r2, kv), { nowMs: NOW });
      }
      assert.equal(sent.length, 3, "at 10 MB, 3.5 MB and 1.2 MB");
    });
  });

  const nightly = async (sizes: number[], sent: string[]) => {
    const { kv } = memoryKV();
    const alertNights: number[] = [];
    for (let i = 0; i < sizes.length; i++) {
      const files = sizes.slice(0, i + 1).map((size, n) => ({ key: `daily/n${n}.tar.gz.age`, hoursAgo: 1 - n * 24, size }));
      const before = sent.length;
      await checkPaperclipBackupFreshness(env(bucket(files).r2, kv), { nowMs: NOW + i * 24 * HOUR });
      if (sent.length > before) alertNights.push(i);
    }
    return alertNights;
  };

  it("tells of a backup that shrinks a little every night, each time it halves", async () => {
    await withTelegram(async (sent) => {
      const nights = await nightly(Array.from({ length: 40 }, (_, n) => Math.round(22_000_000 * 0.9 ** n)), sent);
      assert.equal(nights[0], 7);
      assert.ok(nights.length >= 5, String(nights));
      assert.ok(sent.every((t) => t.startsWith("RED")));
    });
    await withTelegram(async (sent) => {
      const nights = await nightly(Array.from({ length: 80 }, (_, n) => Math.round(22_000_000 * 0.98 ** n)), sent);
      assert.equal(nights[0], 35, "a 2% slide is told once it has halved");
    });
  });

  it("does not message every second night when good and bad files take turns", async () => {
    await withTelegram(async (sent) => {
      await nightly([...Array(8).fill(8_000_000), ...Array.from({ length: 20 }, (_, n) => (n % 2 ? 8_000_000 : 3_000_000)), ...Array(8).fill(8_000_000)], sent);
      assert.deepEqual(sent.map((t) => t.slice(0, 3)), ["RED", "OK:", "RED", "OK:"]);
    });
  });

  it("always tells of a new missed night, after good and bad files took turns or a recovery message failed", async () => {
    const day = (kv: KVNamespace, sizes: Array<number | null>, i: number) => {
      const files = sizes.slice(0, i + 1).flatMap((size, n) => (size === null ? [] : [{ key: `daily/n${n}.tar.gz.age`, hoursAgo: 1 - n * 24, size }]));
      return checkPaperclipBackupFreshness(env(bucket(files).r2, kv), { nowMs: NOW + i * 24 * HOUR });
    };
    const B = 100_000_000;
    const turns = [...Array(7).fill(B), 10_000_000, B, 10_000_000, B, null, null, B, null, null, null];
    await withTelegram(async (sent) => {
      const { kv } = memoryKV();
      for (let i = 0; i < turns.length; i++) await day(kv, turns, i);
      assert.equal(sent.filter((t) => /missed/.test(t)).length, 2);
      assert.match(sent.at(-1)!, /missed/);
    });
    const { kv } = memoryKV();
    const sizes = [B, null, null, B, null, null]; // a check at 25 h is still in time
    await withTelegram(async (sent) => { await day(kv, sizes, 0); await day(kv, sizes, 2); assert.equal(sent.length, 1); });
    await withTelegram(async () => { await day(kv, sizes, 3); }, false);
    await withTelegram(async (sent) => { await day(kv, sizes, 5); assert.equal(sent.length, 1); });
  });

  it("fails an empty file even with nothing to compare it with", async () => {
    await withTelegram(async () => {
      const r = await checkPaperclipBackupFreshness(env(bucket([{ key: "daily/x.tar.gz.age", hoursAgo: 1, size: 200 }]).r2, memoryKV().kv), { nowMs: NOW });
      assert.equal(r.problem, "too_small");
    });
  });

  it("reports a missing binding and an empty bucket as problems", async () => {
    const { kv } = memoryKV();
    await withTelegram(async (sent) => {
      const r1 = await checkPaperclipBackupFreshness(env(undefined, kv), { nowMs: NOW });
      assert.equal(r1.problem, "binding_missing");
      const r2 = await checkPaperclipBackupFreshness(env(bucket([]).r2, memoryKV().kv), { nowMs: NOW });
      assert.equal(r2.problem, "no_backups");
      assert.equal(sent.length, 2);
    });
  });

  it("dry run (notify:false) never sends and never writes state", async () => {
    const { kv, store } = memoryKV();
    const b = bucket(healthy.map((o) => ({ ...o, hoursAgo: o.hoursAgo + 48 })));
    await withTelegram(async (sent) => {
      const r = await checkPaperclipBackupFreshness(env(b.r2, kv), { nowMs: NOW, notify: false });
      assert.equal(r.problem, "stale");
      assert.equal(r.dryRun, true);
      assert.equal(sent.length, 0);
    });
    assert.equal(store.has(PAPERCLIP_BACKUP_STATE_KEY), false);
  });

  it("retries the alert next run if Telegram refused it", async () => {
    const { kv } = memoryKV();
    const b = bucket(healthy.map((o) => ({ ...o, hoursAgo: o.hoursAgo + 24 })));
    await withTelegram(async () => {
      const r = await checkPaperclipBackupFreshness(env(b.r2, kv), { nowMs: NOW });
      assert.equal(r.alertSent, false);
    }, false);
    await withTelegram(async (sent) => {
      const r = await checkPaperclipBackupFreshness(env(b.r2, kv), { nowMs: NOW });
      assert.equal(r.alertSent, true);
      assert.equal(sent.length, 1);
    });
  });

  it("BKP-DR-06: persists recovery_queued=true BEFORE queueTelegramRetry, avoids duplicate alerts, and alerts on recurrence", async () => {
    const { kv, store } = memoryKV();
    const order: string[] = [];
    const queued: string[] = [];
    const origPut = kv.put.bind(kv);
    kv.put = (async (k: string, v: string) => {
      const parsed = JSON.parse(String(v));
      order.push(`kv.put:recovery_queued=${Boolean(parsed.recovery_queued)},alerted=${parsed.alerted_problem ?? "null"}`);
      await origPut(k, v);
    }) as KVNamespace["put"];
    const deps = env(undefined, kv);
    deps.HUB_STATE = {
      idFromName: () => "primary",
      get: () => ({
        queueTelegramRetry: async (msg: string) => {
          order.push("queueTelegramRetry");
          queued.push(msg);
        },
      }),
    } as unknown as Env["HUB_STATE"];

    const stale = bucket([{ key: "daily/old.tar.gz.age", hoursAgo: 40, size: 8_000_000 }]);
    const fresh = bucket([{ key: "daily/new.tar.gz.age", hoursAgo: 1, size: 8_000_000 }]);

    await withTelegram(async (sent) => {
      deps.PAPERCLIP_BACKUPS_R2 = stale.r2;
      const r1 = await checkPaperclipBackupFreshness(deps, { nowMs: NOW });
      assert.equal(r1.alertSent, true);
      assert.equal(sent.length, 1);
    }, true);

    order.length = 0;
    await withTelegram(async (sent) => {
      deps.PAPERCLIP_BACKUPS_R2 = fresh.r2;
      const r2 = await checkPaperclipBackupFreshness(deps, { nowMs: NOW + HOUR });
      assert.equal(r2.recoverySent, false);
      assert.equal(sent.length, 1);
    }, false);

    assert.equal(queued.length, 1);
    assert.deepEqual(order, [
      "kv.put:recovery_queued=true,alerted=stale",
      "queueTelegramRetry",
      "kv.put:recovery_queued=false,alerted=null",
    ]);
    assert.equal(JSON.parse(store.get(PAPERCLIP_BACKUP_STATE_KEY)!).alerted_problem, null);
    assert.equal(JSON.parse(store.get(PAPERCLIP_BACKUP_STATE_KEY)!).recovery_queued, false);

    // Second healthy run sends zero extra recovery alerts.
    await withTelegram(async (sent) => {
      const r3 = await checkPaperclipBackupFreshness(deps, { nowMs: NOW + 2 * HOUR });
      assert.equal(r3.recoverySent, false);
      assert.equal(sent.length, 0);
    }, true);

    // Simulated crash between pre-write (recovery_queued: true) and final KV write:
    // 1) Healthy follow-up clears state without re-sending or re-queuing.
    store.set(PAPERCLIP_BACKUP_STATE_KEY, JSON.stringify({
      alerted_problem: "stale",
      alerted_key: "daily/old.tar.gz.age",
      alerted_at: new Date(NOW).toISOString(),
      alerted_uploaded_ms: NOW - 40 * HOUR,
      last_result_ok: false,
      last_checked_at: new Date(NOW).toISOString(),
      last_newest_key: "daily/old.tar.gz.age",
      recovery_queued: true,
    }));
    queued.length = 0;
    await withTelegram(async (sent) => {
      const r4 = await checkPaperclipBackupFreshness(deps, { nowMs: NOW + 3 * HOUR });
      assert.equal(r4.recoverySent, false);
      assert.equal(sent.length, 0);
      assert.equal(queued.length, 0);
    }, true);
    assert.equal(JSON.parse(store.get(PAPERCLIP_BACKUP_STATE_KEY)!).alerted_problem, null);
    assert.equal(JSON.parse(store.get(PAPERCLIP_BACKUP_STATE_KEY)!).recovery_queued, false);

    // 2) Same problem recurring while recovery_queued: true still alerts RED.
    store.set(PAPERCLIP_BACKUP_STATE_KEY, JSON.stringify({
      alerted_problem: "stale",
      alerted_key: "daily/old.tar.gz.age",
      alerted_at: new Date(NOW).toISOString(),
      alerted_uploaded_ms: NOW - 40 * HOUR,
      last_result_ok: false,
      last_checked_at: new Date(NOW).toISOString(),
      last_newest_key: "daily/old.tar.gz.age",
      recovery_queued: true,
    }));
    deps.PAPERCLIP_BACKUPS_R2 = stale.r2;
    await withTelegram(async (sent) => {
      const r5 = await checkPaperclipBackupFreshness(deps, { nowMs: NOW + 4 * HOUR });
      assert.equal(r5.alertSent, true);
      assert.equal(sent.length, 1);
      assert.match(sent[0], /^RED:/);
    }, true);
  });

  it("BKP-DR-06: never enqueues retry when KV pre-write throws, and rolls back flag when queueTelegramRetry fails", async () => {
    // Case A: KV pre-write throws -> queueTelegramRetry MUST NOT be called.
    {
      const { kv, store } = memoryKV();
      let queueCalls = 0;
      const deps = env(bucket([{ key: "daily/new.tar.gz.age", hoursAgo: 1, size: 8_000_000 }]).r2, kv);
      deps.HUB_STATE = {
        idFromName: () => "primary",
        get: () => ({
          queueTelegramRetry: async () => { queueCalls++; },
        }),
      } as unknown as Env["HUB_STATE"];
      const priorState = {
        alerted_problem: "stale",
        alerted_key: "daily/old.tar.gz.age",
        alerted_at: new Date(NOW).toISOString(),
        alerted_uploaded_ms: NOW - 40 * HOUR,
        last_result_ok: false,
        last_checked_at: new Date(NOW).toISOString(),
        last_newest_key: "daily/old.tar.gz.age",
      };
      store.set(PAPERCLIP_BACKUP_STATE_KEY, JSON.stringify(priorState));
      let puts = 0;
      kv.put = (async () => {
        puts++;
        if (puts === 1) throw new Error("kv write failed");
      }) as KVNamespace["put"];

      await withTelegram(async () => {
        const r = await checkPaperclipBackupFreshness(deps, { nowMs: NOW + HOUR });
        assert.equal(r.recoverySent, false);
      }, false);
      assert.equal(queueCalls, 0);
      assert.equal(JSON.parse(store.get(PAPERCLIP_BACKUP_STATE_KEY)!).alerted_problem, "stale");
    }

    // Case B: queueTelegramRetry throws -> recovery_queued resets false, alerted_problem preserved for next run.
    {
      const { kv, store } = memoryKV();
      let queueCalls = 0;
      const deps = env(bucket([{ key: "daily/new.tar.gz.age", hoursAgo: 1, size: 8_000_000 }]).r2, kv);
      deps.HUB_STATE = {
        idFromName: () => "primary",
        get: () => ({
          queueTelegramRetry: async () => {
            queueCalls++;
            throw new Error("DO unavailable");
          },
        }),
      } as unknown as Env["HUB_STATE"];
      store.set(PAPERCLIP_BACKUP_STATE_KEY, JSON.stringify({
        alerted_problem: "stale",
        alerted_key: "daily/old.tar.gz.age",
        alerted_at: new Date(NOW).toISOString(),
        alerted_uploaded_ms: NOW - 40 * HOUR,
        last_result_ok: false,
        last_checked_at: new Date(NOW).toISOString(),
        last_newest_key: "daily/old.tar.gz.age",
      }));

      await withTelegram(async () => {
        const r = await checkPaperclipBackupFreshness(deps, { nowMs: NOW + HOUR });
        assert.equal(r.recoverySent, false);
      }, false);
      assert.equal(queueCalls, 1);
      const saved = JSON.parse(store.get(PAPERCLIP_BACKUP_STATE_KEY)!);
      assert.equal(saved.recovery_queued, false);
      assert.equal(saved.alerted_problem, "stale");

      // Next run retries cleanly and delivers recovery once.
      await withTelegram(async (sent) => {
        const r2 = await checkPaperclipBackupFreshness(deps, { nowMs: NOW + 2 * HOUR });
        assert.equal(r2.recoverySent, true);
        assert.equal(sent.length, 1);
        assert.match(sent[0], /^OK:/);
      }, true);
    }
  });

  it("BKP-DR-06: spaces the two state writes for KV's one-write-per-second limit, and keeps the recovery when the retry list is full", async () => {
    for (const kept of [true, false]) {
      const { kv, store } = memoryKV();
      const origPut = kv.put.bind(kv);
      let lastPut = -Infinity;
      kv.put = (async (k: string, v: string) => {
        if (performance.now() - lastPut < 1000) throw new Error("KV PUT failed: 429 Too Many Requests");
        lastPut = performance.now();
        await origPut(k, v);
      }) as KVNamespace["put"];
      const deps = env(bucket([{ key: "daily/new.tar.gz.age", hoursAgo: 1, size: 8_000_000 }]).r2, kv);
      deps.HUB_STATE = {
        idFromName: () => "primary",
        get: () => ({ queueTelegramRetry: async () => kept }),
      } as unknown as Env["HUB_STATE"];
      store.set(PAPERCLIP_BACKUP_STATE_KEY, JSON.stringify({
        alerted_problem: "stale",
        alerted_key: "daily/old.tar.gz.age",
        alerted_at: new Date(NOW).toISOString(),
        alerted_uploaded_ms: NOW - 40 * HOUR,
        last_result_ok: false,
        last_checked_at: new Date(NOW).toISOString(),
        last_newest_key: "daily/old.tar.gz.age",
      }));
      await withTelegram(async () => {
        await checkPaperclipBackupFreshness(deps, { nowMs: NOW + HOUR });
      }, false);
      const saved = JSON.parse(store.get(PAPERCLIP_BACKUP_STATE_KEY)!);
      assert.equal(saved.recovery_queued, false);
      assert.equal(saved.last_result_ok, true);
      assert.equal(saved.alerted_problem, kept ? null : "stale");
    }
  });

  it("follows R2 list pagination to find the newest object", async () => {
    const { kv } = memoryKV();
    const many = Array.from({ length: 25 }, (_, i) => ({
      key: `daily/paperclip-cloud-${String(i).padStart(3, "0")}.tar.gz.age`,
      hoursAgo: 200 - i * 8,
      size: 22_000_000,
    }));
    const b = bucket(many, 10);
    await withTelegram(async () => {
      const r = await checkPaperclipBackupFreshness(env(b.r2, kv), { nowMs: NOW });
      assert.equal(r.objectCount, 25);
      assert.equal(r.newestKey, "daily/paperclip-cloud-024.tar.gz.age");
      assert.equal(r.ok, true);
    });
    assert.equal(b.calls.length, 3);
  });
});

describe("Edge Hub R2 head() verification and Hermes daily+weekly checks", () => {
  it("alerts when D1 snapshot metadata is fresh but the object is missing in BACKUPS_R2", async () => {
    const { kv } = memoryKV();
    const deps = env(undefined, kv);
    const present = new Set<string>(["backups/bkp_1.json"]);
    deps.BACKUPS_R2 = {
      async head(key: string) {
        return present.has(key) ? { key, size: 100 } : null;
      },
    } as unknown as R2Bucket;
    deps.HUB_STATE = {
      idFromName: () => "primary",
      get: () => ({
        listBackupSnapshots: async () => [{ id: "bkp_1", created_at: new Date(NOW - HOUR).toISOString(), storage_backend: "r2" }],
      }),
    } as unknown as Env["HUB_STATE"];

    await withTelegram(async (sent) => {
      await checkHubSnapshotFreshness(deps, NOW);
      assert.equal(sent.length, 0);
      present.clear();
      await checkHubSnapshotFreshness(deps, NOW);
      assert.equal(sent.length, 1);
      assert.match(sent[0], /^RED: Edge Hub/);
    });
  });

  it("checks hermes/ daily and weekly backups and retries on failed Telegram send without retryRefused", async () => {
    const { kv, store } = memoryKV();
    const healthyHermes = bucket([
      { key: "hermes/daily-20261227.tar.gz.age", hoursAgo: 4, size: 50_000 },
      { key: "hermes/weekly-20261225.tar.gz.age", hoursAgo: 48, size: 500_000 },
    ]);
    await withTelegram(async (sent) => {
      const ok = await checkHermesBackupFreshness(env(healthyHermes.r2, kv), { nowMs: NOW });
      assert.equal(ok.ok, true);
      assert.equal(ok.problem, null);
      assert.equal(sent.length, 0);
    });

    const missingWeekly = bucket([{ key: "hermes/daily-20261227.tar.gz.age", hoursAgo: 4, size: 50_000 }]);
    const { kv: kv2 } = memoryKV();
    await withTelegram(async () => {
      const failedSend = await checkHermesBackupFreshness(env(missingWeekly.r2, kv2), { nowMs: NOW });
      assert.equal(failedSend.problem, "no_weekly_backups");
      assert.equal(failedSend.alertSent, false);
    }, false);
    // Next run retries cleanly because failed send was NOT marked alerted and did NOT queue duplicate retryRefused.
    await withTelegram(async (sent) => {
      const r1 = await checkHermesBackupFreshness(env(missingWeekly.r2, kv2), { nowMs: NOW + HOUR });
      assert.equal(r1.alertSent, true);
      const r2 = await checkHermesBackupFreshness(env(missingWeekly.r2, kv2), { nowMs: NOW + 2 * HOUR });
      assert.equal(r2.alertSent, false);
      assert.equal(sent.length, 1);
      assert.match(sent[0], /No Hermes weekly backup/);
      const recovered = await checkHermesBackupFreshness(env(healthyHermes.r2, kv2), { nowMs: NOW + 3 * HOUR });
      assert.equal(recovered.ok, true);
      assert.equal(recovered.recoverySent, true);
      assert.equal(sent.length, 2);
      assert.match(sent[1], /^OK: Hermes backups recovered/);
    });
    assert.ok(store.has(HERMES_BACKUP_STATE_KEY));
  });

  it("ignores newer .sha256 and manifest.json sidecars so real daily and weekly archives stay healthy", async () => {
    const { kv } = memoryKV();
    const withSidecars = bucket([
      { key: "hermes/daily-20261227.tar.gz.age", hoursAgo: 4, size: 50_000 },
      { key: "hermes/daily-20261227.tar.gz.age.sha256", hoursAgo: 3.9, size: 95 },
      { key: "hermes/weekly-20261225.tar.gz.age", hoursAgo: 48, size: 500_000 },
      { key: "hermes/weekly-20261225.tar.gz.age.sha256", hoursAgo: 47.9, size: 95 },
      { key: "hermes/manifest.json", hoursAgo: 1, size: 120 },
    ]);
    await withTelegram(async (sent) => {
      const r = await checkHermesBackupFreshness(env(withSidecars.r2, kv), { nowMs: NOW });
      assert.equal(r.ok, true);
      assert.equal(r.problem, null);
      assert.equal(r.dailyNewestKey, "hermes/daily-20261227.tar.gz.age");
      assert.equal(r.weeklyNewestKey, "hermes/weekly-20261225.tar.gz.age");
      assert.equal(r.objectCount, 2);
      assert.equal(sent.length, 0);
    });
  });

  it("reports no_daily_backups when only a fresh weekly Hermes archive exists", async () => {
    const { kv } = memoryKV();
    const weeklyOnly = bucket([
      { key: "hermes/weekly-20261227.tar.gz.age", hoursAgo: 2, size: 500_000 },
    ]);
    await withTelegram(async (sent) => {
      const r = await checkHermesBackupFreshness(env(weeklyOnly.r2, kv), { nowMs: NOW });
      assert.equal(r.ok, false);
      assert.equal(r.problem, "no_daily_backups");
      assert.equal(r.dailyNewestKey, null);
      assert.equal(r.weeklyNewestKey, "hermes/weekly-20261227.tar.gz.age");
      assert.equal(r.alertSent, true);
      assert.equal(sent.length, 1);
      assert.match(sent[0], /No Hermes daily backup/);
    });
  });

  it("classifies live hermes-daily-*.enc and hermes-monthly-*.enc archives accurately and ignores .sha256 sidecars", async () => {
    const { kv } = memoryKV();
    const liveHermes = bucket([
      { key: "hermes/hermes-daily-20261227T192500Z.enc", hoursAgo: 4, size: 2_500_000 },
      { key: "hermes/hermes-daily-20261227T192500Z.enc.sha256", hoursAgo: 3.9, size: 99 },
      { key: "hermes/hermes-monthly-20261226T194501Z.enc", hoursAgo: 28, size: 1_530_000_000 },
      { key: "hermes/hermes-monthly-20261226T194501Z.enc.sha256", hoursAgo: 27.9, size: 101 },
    ]);
    await withTelegram(async (sent) => {
      const r = await checkHermesBackupFreshness(env(liveHermes.r2, kv), { nowMs: NOW });
      assert.equal(r.ok, true);
      assert.equal(r.problem, null);
      assert.equal(r.objectCount, 2);
      assert.equal(r.dailyNewestKey, "hermes/hermes-daily-20261227T192500Z.enc");
      assert.equal(r.weeklyNewestKey, "hermes/hermes-monthly-20261226T194501Z.enc");
      assert.equal(sent.length, 0);
    });

    // When only a monthly full backup exists, report no_daily_backups rather than treating monthly as daily.
    const { kv: kv2 } = memoryKV();
    const monthlyOnly = bucket([
      { key: "hermes/hermes-monthly-20261226T194501Z.enc", hoursAgo: 2, size: 1_530_000_000 },
      { key: "hermes/hermes-monthly-20261226T194501Z.enc.sha256", hoursAgo: 1.9, size: 101 },
    ]);
    await withTelegram(async (sent) => {
      const r = await checkHermesBackupFreshness(env(monthlyOnly.r2, kv2), { nowMs: NOW });
      assert.equal(r.ok, false);
      assert.equal(r.problem, "no_daily_backups");
      assert.equal(r.dailyNewestKey, null);
      assert.equal(r.weeklyNewestKey, "hermes/hermes-monthly-20261226T194501Z.enc");
      assert.equal(r.alertSent, true);
      assert.equal(sent.length, 1);
      assert.match(sent[0], /No Hermes daily backup/);
    });

    // Forward compatibility: hermes-full-*.enc and hermes-weekly-*.enc are also classified as weekly/full archives.
    for (const weeklyKey of [
      "hermes/hermes-full-20261226T194501Z.enc",
      "hermes/hermes-weekly-20261226T194501Z.enc",
    ]) {
      const { kv: kvVariant } = memoryKV();
      const variantBucket = bucket([
        { key: "hermes/hermes-daily-20261227T192500Z.enc", hoursAgo: 4, size: 2_500_000 },
        { key: weeklyKey, hoursAgo: 28, size: 1_530_000_000 },
      ]);
      await withTelegram(async (sent) => {
        const r = await checkHermesBackupFreshness(env(variantBucket.r2, kvVariant), { nowMs: NOW });
        assert.equal(r.ok, true, weeklyKey);
        assert.equal(r.problem, null, weeklyKey);
        assert.equal(r.dailyNewestKey, "hermes/hermes-daily-20261227T192500Z.enc");
        assert.equal(r.weeklyNewestKey, weeklyKey);
        assert.equal(sent.length, 0);
      });
    }
  });

  it("ignores non-archive notes, temp/partial uploads, nested or traversal keys, and uppercase mismatches under hermes/", async () => {
    // Scenario A: stray monthly-report.txt must NOT create a false-fresh weekly result.
    const scenA = bucket([
      { key: "hermes/hermes-daily-20261227T193102Z.enc", hoursAgo: 12, size: 5_000_000 },
      { key: "hermes/monthly-report.txt", hoursAgo: 1, size: 2_048 },
    ]);
    await withTelegram(async () => {
      const r = await checkHermesBackupFreshness(env(scenA.r2, memoryKV().kv), { nowMs: NOW, notify: false });
      assert.equal(r.ok, false);
      assert.equal(r.problem, "no_weekly_backups");
      assert.equal(r.objectCount, 1);
      assert.equal(r.weeklyNewestKey, null);
    });

    // Scenario B: tiny newer monthly-report.txt must NOT trigger a false weekly_too_small alarm over a healthy monthly archive.
    const scenB = bucket([
      { key: "hermes/hermes-daily-20261227T193102Z.enc", hoursAgo: 12, size: 5_000_000 },
      { key: "hermes/hermes-monthly-20261226T194501Z.enc", hoursAgo: 36, size: 50_000_000 },
      { key: "hermes/monthly-report.txt", hoursAgo: 0.5, size: 100 },
    ]);
    await withTelegram(async (sent) => {
      const r = await checkHermesBackupFreshness(env(scenB.r2, memoryKV().kv), { nowMs: NOW });
      assert.equal(r.ok, true);
      assert.equal(r.problem, null);
      assert.equal(r.objectCount, 2);
      assert.equal(r.weeklyNewestKey, "hermes/hermes-monthly-20261226T194501Z.enc");
      assert.equal(sent.length, 0);
    });

    // Scenarios C & D: notes and temp/bak/partial uploads must NOT mask a 400h-stale monthly backup.
    for (const strayKey of [
      "hermes/full-notes.txt",
      "hermes/hermes-monthly-20261228T060000Z.enc.tmp",
      "hermes/hermes-monthly-20261226T194501Z.enc.bak",
      "hermes/hermes-monthly-20261228T060000Z.enc.45520.partial",
    ]) {
      const staleMasked = bucket([
        { key: "hermes/hermes-daily-20261227T193102Z.enc", hoursAgo: 12, size: 5_000_000 },
        { key: "hermes/hermes-monthly-20261201T194501Z.enc", hoursAgo: 400, size: 50_000_000 },
        { key: strayKey, hoursAgo: 1, size: 2_048 },
      ]);
      const r = await checkHermesBackupFreshness(env(staleMasked.r2, memoryKV().kv), { nowMs: NOW, notify: false });
      assert.equal(r.ok, false, strayKey);
      assert.equal(r.problem, "weekly_stale", strayKey);
      assert.equal(r.objectCount, 2, strayKey);
      assert.equal(r.weeklyNewestKey, "hermes/hermes-monthly-20261201T194501Z.enc", strayKey);
    }

    // Scenarios E, I, L: nested paths, traversal/dotfiles, uppercase mismatches, and daily-full must NOT satisfy weekly.
    for (const rejectedWeekly of [
      "hermes/sub/hermes-monthly-20261226T194501Z.enc",
      "hermes/full/daily-20261227T193102Z.enc",
      "hermes/../hermes-monthly-20261226T194501Z.enc",
      "hermes/.hermes-monthly-20261226T194501Z.enc",
      "hermes/HERMES-MONTHLY-20261226T194501Z.ENC",
      "hermes/HERMES-MONTHLY-20261226T194501Z.enc",
      "hermes/hermes-daily-full-20261227T193102Z.enc",
    ]) {
      const b = bucket([
        { key: "hermes/hermes-daily-20261227T193102Z.enc", hoursAgo: 12, size: 5_000_000 },
        { key: rejectedWeekly, hoursAgo: 1, size: 50_000_000 },
      ]);
      const r = await checkHermesBackupFreshness(env(b.r2, memoryKV().kv), { nowMs: NOW, notify: false });
      assert.equal(r.ok, false, rejectedWeekly);
      assert.equal(r.problem, "no_weekly_backups", rejectedWeekly);
      assert.equal(r.weeklyNewestKey, null, rejectedWeekly);
    }

    // Uppercase HERMES-MONTHLY-*.enc must NOT fall through into daily either.
    const uppercaseOnlyDaily = bucket([
      { key: "hermes/HERMES-MONTHLY-20261226T194501Z.enc", hoursAgo: 1, size: 50_000_000 },
      { key: "hermes/hermes-monthly-20261226T194501Z.enc", hoursAgo: 28, size: 50_000_000 },
    ]);
    const rUpper = await checkHermesBackupFreshness(env(uppercaseOnlyDaily.r2, memoryKV().kv), { nowMs: NOW, notify: false });
    assert.equal(rUpper.ok, false);
    assert.equal(rUpper.problem, "no_daily_backups");
    assert.equal(rUpper.objectCount, 1);
    assert.equal(rUpper.dailyNewestKey, null);

    // Sidecars/notes only under hermes/ report no_backups (objectCount 0).
    const sidecarsOnly = bucket([
      { key: "hermes/hermes-monthly-20261226T194501Z.enc.sha256", hoursAgo: 1, size: 2_048 },
      { key: "hermes/manifest.json", hoursAgo: 1, size: 2_048 },
      { key: "hermes/monthly-report.txt", hoursAgo: 1, size: 2_048 },
    ]);
    const rNone = await checkHermesBackupFreshness(env(sidecarsOnly.r2, memoryKV().kv), { nowMs: NOW, notify: false });
    assert.equal(rNone.ok, false);
    assert.equal(rNone.problem, "no_backups");
    assert.equal(rNone.objectCount, 0);
  });
});
