import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { DIRECTORY_OLD_MS, JOBS_CACHE_KEY, PC_JOBS_KEY, cronWords, jobsForHub, joinJobs, parseCatalogue, parseDirectory, pcReadings, readState, refreshJobsIfDue, scheduleWords, usualGapMs, withReadings } from "../src/hubJobs.ts";
import { didNothing, withOtherEvidence } from "../src/hub.ts";
import type { Env } from "../src/types.ts";

const AT = Date.parse("2026-12-31T09:40:00+08:00");
const HEAD = "# Schedule directory\n**2026-12-31 09:40 Perth** · 454 tracked records\n| Source and ID | Job | Schedule | State and evidence | Last | Next |\n|---|---|---|---|---|---|\n";
const row = (id: string, name: string, schedule: string, state: string, last = "2026-12-31 07:00") => `| GitHub · example ${id.repeat(16)} | ${name} | ${schedule} | ${state} | ${last} | — |\n`;
const agents = HEAD
  + row("a", "nightly-check", "0 23 \\* \\* \\* UTC", "observed · active · success · 0 failed in last 8")
  + row("b", "broken-check", "0 23 \\* \\* \\* UTC", "observed · active · failure · 5 failed in last 8")
  + row("c", "skipped-check", "0 \\*/4 \\* \\* \\* UTC", "observed · active · skipped · 0 failed in last 8")
  + row("d", "gone", "FREQ=HOURLY", "missing · Missing · 16 Dec snapshot")
  + row("e", "started-only", "Daily 09:35", "observed · ACTIVE · Last trigger only")
  + row("f", "late-one", "FREQ=DAILY", "observed · Enabled · ok", "2026-12-20 07:00");
const windows = "# Windows\n**2026-12-31 09:40 Perth**\n| Source and ID | Job | State | Evidence |\n|---|---|---|---|\n| Windows 1111111111111111 | Example\\_Copy | Ready | Scheduler code 1 |\n| Windows 2222222222222222 | Old | Missing | Scheduler code 0 |\n| Windows 3333333333333333 | [private detail withheld] | Ready | Scheduler code 0 |\n";
const catalogue = (jobs: unknown[], checked = "2026-12-31T00:00:00Z") => "Text\n```json\n" + JSON.stringify({ version: 1, checked, jobs }) + "\n```";

describe("schedule directory", () => {
  it("calls only a finished good run ok", () => {
    assert.equal(readState("observed · active · success · 1 failed in last 8").result, "ok");
    assert.equal(readState("observed · Enabled · direct scheduler read · ok as of 2026-12-31 09:39").result, "ok");
    assert.equal(readState("observed · Enabled · direct scheduler read · error as of 2026-12-31 09:39").result, "failed");
    assert.equal(readState("observed · active · failure · 1 failed in last 1").result, "failed");
    assert.equal(readState("observed · Enabled · Definition only").result, "unknown");
    assert.equal(readState("observed · ACTIVE · Last trigger only").result, "unknown");
    assert.equal(readState("Ready · Scheduler code 0").result, "ok");
    assert.equal(readState("Ready · Scheduler code 1").result, "failed");
    assert.equal(readState("Ready · Check Windows history").result, "unknown");
    assert.deepEqual(readState("observed · Paused · ok"), { present: true, off: true, result: "ok" });
  });
  it("drops missing and withheld rows and reads Perth times", () => {
    const d = parseDirectory(agents);
    assert.equal(d.at, AT);
    assert.deepEqual(d.rows.map((r) => r.name), ["nightly-check", "broken-check", "skipped-check", "started-only", "late-one"]);
    assert.equal(d.rows[0].last, Date.parse("2026-12-31T07:00:00+08:00"));
    const w = parseDirectory(windows);
    assert.deepEqual(w.rows.map((r) => [r.name, r.where, r.result, r.last]), [["Example_Copy", "Your PC", "failed", null]]);
  });
  it("puts times in Perth words and stays quiet when unsure", () => {
    assert.equal(cronWords("30 23 * * *", 480), "Every day, 7:30 am");
    assert.equal(cronWords("7 22 * * 0", 480), "Mondays, 6:07 am");
    assert.equal(cronWords("0 1 * * 1", 480), "Mondays, 9 am");
    assert.equal(cronWords("0 0 * * 6", -60), "Fridays, 11 pm");
    assert.equal(cronWords("3-59/10 * * * *", 480), "Every 10 minutes");
    assert.equal(cronWords("0 7 1,15 * *", 480), null);
    assert.equal(cronWords("0 20 * * 1-5", 480), null);
    assert.equal(scheduleWords("0 1 * * * UTC"), "Every day, 9 am");
    assert.equal(scheduleWords("Map estimate · every 30m."), "Every 30 minutes");
    assert.equal(scheduleWords("Daily 07:30"), "Every day, 7:30 am");
    assert.equal(scheduleWords("Map estimate · Sundays 17:30 Australia/Perth."), "Sundays, 5:30 pm");
    assert.equal(scheduleWords("Every 1 minutes"), "Every minute");
    assert.equal(scheduleWords("Daily 25:00"), "Daily 25:00");
    assert.equal(scheduleWords("BEGIN:VEVENT X-UNSCHEDULED:1 END:VEVENT Australia/Perth"), "Once");
    assert.equal(scheduleWords("Cadence unavailable"), null);
    assert.equal(usualGapMs("Mondays, 9 am"), 7 * 86_400_000);
    assert.equal(usualGapMs("Every 10 minutes"), 600_000);
    assert.equal(usualGapMs("When you sign in"), null);
  });
});

describe("job list", () => {
  it("describes, hides, adds and marks late jobs", () => {
    const cat = parseCatalogue(catalogue([
      { id: "a".repeat(16), name: "Nightly check", what: "Checks things" },
      { id: "c".repeat(16), hide: true },
      { id: "pc-example", task: "example_copy", name: "Example copy", what: "Copies things", when: "Every day, 4:30 am", result: "ok", last: "2026-12-30T20:30:00Z" },
      { id: "claude-brief", name: "Morning brief", where: "Claude", when: "Every day, 7:30 am" },
      { id: "claude-brief", name: "Twice" }, { id: "Bad Id!" }, "x",
    ]));
    const list = joinJobs([parseDirectory(agents), parseDirectory(windows)], cat);
    const by = new Map(list.map((j) => [j.name, j]));
    assert.deepEqual([...by.keys()], ["Nightly check", "broken-check", "started-only", "late-one", "Example copy", "Morning brief"]);
    assert.equal(by.get("Nightly check")!.what, "Checks things");
    assert.equal(by.get("Nightly check")!.late, false);
    assert.equal(by.get("late-one")!.late, true);
    // The directory (9:40 am) is newer than the catalogue reading (8 am), so its failure stands.
    assert.equal(by.get("Example copy")!.result, "failed");
    assert.equal(by.get("Morning brief")!.result, "unknown");
  });
  it("lets a newer catalogue reading win", () => {
    const cat = parseCatalogue(catalogue([{ id: "pc-example", task: "Example_Copy", result: "ok", last: "2026-12-31T20:30:00Z", off: true }], "2026-12-31T22:00:00Z"));
    const [j] = joinJobs([parseDirectory(windows)], cat);
    assert.equal(j.result, "ok");
    assert.equal(j.off, true);
  });
  it("lets a reading of a later run beat a newer directory, and never an older one", () => {
    const body = agents.replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} Perth/, "2027-01-01 09:40 Perth");
    const dir = parseDirectory(body);
    const old = dir.rows.find((r) => r.result === "failed" && r.last !== null)!;
    const read = (last: number) => joinJobs([dir], parseCatalogue(catalogue([{ id: old.id, name: old.name, result: "ok", last: new Date(last).toISOString() }], "2026-12-31T22:00:00Z")))
      .find((j) => j.id === old.id)!.result;
    assert.ok(dir.at! > Date.parse("2026-12-31T22:00:00Z"));
    assert.equal(read(old.last! + 3_600_000), "ok");
    assert.equal(read(old.last! - 3_600_000), "failed");
    // Whether it is switched on still comes from whichever looked more recently: here, the directory.
    const offCat = parseCatalogue(catalogue([{ id: old.id, name: old.name, result: "ok", last: new Date(old.last! + 3_600_000).toISOString(), off: !old.off }], "2026-12-31T22:00:00Z"));
    assert.equal(joinJobs([dir], offCat).find((j) => j.id === old.id)!.off, old.off);
  });
  it("leaves out Windows' own promotion tasks", () => {
    const rows = parseDirectory(windows.replace("Example\\_Copy", "SoftLandingCreativeManagementTask")).rows;
    assert.deepEqual(rows, []);
  });
  it("removes key-like text and refuses other shapes", () => {
    const cat = parseCatalogue(catalogue([{ id: "x-job", name: "Job Bearer abcdefghijklmnopqrstuvwxyz012345" }]));
    assert.doesNotMatch(joinJobs([], cat)[0].name, /abcdefghijklmnop/);
    assert.equal(parseCatalogue("not json"), null);
    assert.equal(parseCatalogue('{"version":2,"jobs":[]}'), null);
  });
});

describe("short catalogue rows and later readings", () => {
  it("fills in a Windows task's id and place, and labels a guess", () => {
    const [job] = parseCatalogue(catalogue([{ task: "Example_Copy (Daily)", name: "Copy", guess: true }]))!.jobs;
    assert.deepEqual([job.id, job.where, job.note], ["pc-example-copy-daily", "Your PC", "What it does is read from its name, not confirmed"]);
  });
  it("lays only newer readings over known jobs", () => {
    const base = parseCatalogue(catalogue([{ id: "job-one", name: "One", result: "ok", last: "2026-12-30T00:00:00Z", note: "Kept" }]));
    const at = (checked: string, jobs: unknown[]) => withReadings(base, parseCatalogue(catalogue(jobs, checked)))!.jobs;
    const newer = at("2027-01-04T00:00:00Z", [{ id: "job-one", result: "failed", last: "2027-01-03T00:00:00Z" }, { id: "job-two", name: "Stray" }]);
    assert.equal(newer.length, 1);
    assert.deepEqual([newer[0].name, newer[0].result, newer[0].last, newer[0].note], ["One", "failed", "2027-01-03T00:00:00Z", "Kept"]);
    assert.equal(at("2026-12-01T00:00:00Z", [{ id: "job-one", result: "failed" }])[0].result, "ok");
    assert.equal(at("2027-01-04T00:00:00Z", [{ id: "job-one" }])[0].result, undefined);
    assert.equal(withReadings(base, null), base);
  });
  it("lists a job the catalogue lacks only when its row says what it is, and drops old proof after a bad run", () => {
    const base = parseCatalogue(catalogue([{ id: "job-one", name: "One", when: "Mondays", result: "ok", note: "Proof: 3 pages checked", task: "Job_One" }], "2027-01-01T00:00:00Z"));
    const at = (jobs: unknown[]) => withReadings(base, parseCatalogue(catalogue(jobs, "2027-01-04T00:00:00Z")))!.jobs;
    const [one, two, ...rest] = at([{ id: "pc-job-one", name: "One", what: "Same task", result: "failed", when: "Sundays" }, { id: "job-two", name: "Two", what: "Copies files", result: "ok", note: "Proof: 9 files copied" }, { id: "job-three", result: "ok" }]);
    assert.deepEqual([one.id, one.result, one.note, one.when], ["job-one", "failed", undefined, "Sundays"]);
    assert.deepEqual([two.id, two.note, two.checked, rest.length], ["job-two", "Proof: 9 files copied", "2027-01-04T00:00:00.000Z", 0]);
    const shown = joinJobs([], { at: AT, jobs: [two] })[0];
    assert.deepEqual([shown.name, shown.result, shown.note], ["Two", "ok", "Proof: 9 files copied"]);
  });
  it("keeps updating when a catalogue note is not text", () => {
    const base = parseCatalogue(catalogue([{ id: "job-one", name: "One", result: "ok", note: 3 }], "2027-01-01T00:00:00Z"));
    assert.equal(withReadings(base, parseCatalogue(catalogue([{ id: "job-one", result: "failed" }], "2027-01-04T00:00:00Z")))!.jobs[0].result, "failed");
  });
  it("matches a posted task to an ID chosen by hand", () => {
    const ownId = parseCatalogue(catalogue([{ id: "pc-example", task: "Example_Copy", result: "ok" }]));
    const posted = pcReadings([{ task: "Example_Copy", result: "failed", off: false }], AT);
    assert.equal(withReadings(ownId, parseCatalogue(JSON.stringify(posted)))!.jobs[0].result, "failed", "a task is matched even when its catalogue ID was chosen by hand");
  });
});

describe("job list cache", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });
  const kv = () => {
    const m = new Map<string, string>();
    return { m, get: async (k: string, t?: string) => { const v = m.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; }, put: async (k: string, v: string) => void m.set(k, v) };
  };
  const env = (store: ReturnType<typeof kv>) => ({ OAUTH_KV: store, PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test", PAPERCLIP_SPEND_HUB_ISSUE_ID: "issue", PAPERCLIP_API_KEY: "test-key" }) as unknown as Env;
  const docs: Record<string, string> = { agents, projects: agents, "windows-m-z": windows, "hub-jobs": catalogue([{ id: "claude-brief", name: "Morning brief" }]), "hub-jobs-claude": catalogue([{ id: "claude-brief", result: "ok" }], "2026-12-31T01:00:00Z") };
  const serve = (down: string[] = []) => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const key = String(input instanceof Request ? input.url : input).split("/").pop()!;
      if (!(key in docs)) return new Response("none", { status: 404 });
      return down.includes(key) ? new Response("no", { status: 503 }) : Response.json({ key, body: docs[key] });
    }) as typeof fetch;
  };
  it("lays the PC's own newer results over the list", async () => {
    const store = kv(), e = env(store), was = docs["hub-jobs"];
    docs["hub-jobs"] = catalogue([{ task: "Nightly_Copy", name: "Nightly copy", result: "ok" }]);
    try {
      serve();
      await store.put(PC_JOBS_KEY, JSON.stringify(pcReadings([{ task: "Nightly_Copy", last: "2026-12-31T00:30:00Z", result: "failed", off: false }, { task: "Private thing", result: "ok", off: false }], AT)));
      await refreshJobsIfDue(e, AT);
      const items = (await jobsForHub(e, AT)).items;
      assert.deepEqual(items.filter((j) => j.id === "pc-nightly-copy").map((j) => [j.name, j.result, j.last_run]), [["Nightly copy", "failed", "2026-12-31T00:30:00.000Z"]]);
      assert.equal(items.some((j) => j.id === "pc-private-thing"), false, "a task the catalogue doesn't describe is never shown");
    } finally { docs["hub-jobs"] = was; }
  });
  it("reads once per half hour, keeps the last good list, and says when it is old", async () => {
    const store = kv(), e = env(store);
    serve();
    assert.equal(await refreshJobsIfDue(e, AT), "refreshed");
    assert.equal(await refreshJobsIfDue(e, AT + 60_000), "fresh");
    const good = await jobsForHub(e, AT);
    assert.equal(good.known, true);
    assert.equal(good.old, false);
    assert.equal(good.items.find((j) => j.id === "claude-brief")?.result, "ok");
    assert.equal(good.error, undefined, "a missing readings document is normal");
    assert.equal(good.counts.working + good.counts.attention + good.counts.unknown + good.counts.off, good.items.length);
    serve(["agents"]);
    assert.equal(await refreshJobsIfDue(e, AT + 3_600_000), "kept");
    const kept = await jobsForHub(e, AT + DIRECTORY_OLD_MS + 1);
    assert.equal(kept.items.length, good.items.length);
    assert.equal(kept.old, true);
    assert.match(kept.error ?? "", /agents: HTTP 503/);
  });
  it("ages old good readings and doesn't count an unfinished run as working", async () => {
    const store = kv(), e = env(store);
    const job = (id: string, result: string, when: string, last: number) => ({ id, name: id, what: null, where: "Your PC", when, last_run: new Date(last).toISOString(), result, checked: new Date(AT).toISOString(), late: false, off: false, note: null });
    await store.put(JOBS_CACHE_KEY, JSON.stringify({ built_at: AT, directory_at: AT, catalogue_at: AT, errors: [], items: [
      job("daily", "ok", "Every day, 7 am", AT), job("weekly", "ok", "Mondays, 7 am", AT - 3 * 86_400_000), job("service", "running", "Always on", AT), job("timed", "running", "Every day, 7 am", AT),
    ] }));
    assert.deepEqual((await jobsForHub(e, AT)).counts, { working: 3, attention: 0, unknown: 1, off: 0 });
    const later = await jobsForHub(e, AT + 5 * 86_400_000);
    assert.deepEqual(later.items.map((j) => j.result), ["unknown", "ok", "unknown", "unknown"]);
    assert.match(later.items[0].note ?? "", /Nothing has read it since/);
  });
  it("lets a newer catalogue switch a listed job off without giving a result", () => {
    const rows = [{ at: AT, rows: parseDirectory(agents).rows }];
    const id = "a".repeat(16);
    const off = (checked: string) => joinJobs(rows, parseCatalogue(catalogue([{ id, off: true }], checked))).find((j) => j.id === id)!.off;
    assert.equal(off("2026-12-31T16:00:00Z"), true);
    assert.equal(off("2026-12-30T16:00:00Z"), false);
  });
  it("is honest with nothing cached and skips without settings", async () => {
    const store = kv();
    assert.equal((await jobsForHub(env(store), AT)).known, false);
    assert.equal(await refreshJobsIfDue({ OAUTH_KV: store } as unknown as Env, AT), "skipped");
    assert.equal(store.m.has(JOBS_CACHE_KEY), false);
  });
});

describe("a job that ran but did nothing", () => {
  const did = (note: string, kind = "timer") => didNothing({ kind, note } as Parameters<typeof didNothing>[0]);
  it("flags only all-zero work counts", () => {
    assert.equal(did("ok, uploaded 0"), true);
    assert.equal(did("0 documents uploaded, 0 failed"), true);
    assert.equal(did("uploaded 0, copied 4"), false);
    assert.equal(did("checked 12, 0 failing"), false);
    assert.equal(did("uploaded 0, 31 already there"), false);
    assert.equal(did("uploaded 10 files"), false);
    assert.equal(did(""), false);
    assert.equal(did("uploaded 0", "agent"), false);
  });
});

describe("connections with no daily test", () => {
  it("adds evidence the hub already holds and invents none", () => {
    const daily = { day: "2026-12-31", connections: [{ id: "a", state: "ok" }, { id: "b", state: "unconfigured" }, { id: "todoist", state: "unconfigured" }, { id: "d", state: "unconfigured" }] };
    const rows = [{ agent: "a", observed: "fail", last_seen_at: "x" }, { agent: "b", observed: "stale", last_seen_at: "y" }] as unknown as Parameters<typeof withOtherEvidence>[1];
    const out = withOtherEvidence(daily, rows, [{ target: "my-todoist", status: "up", last_checked_at: "z" }]) as typeof daily;
    assert.deepEqual(out.connections, [{ id: "a", state: "ok" }, { id: "b", state: "unconfigured", seen: { state: "stale", at: "y" } }, { id: "todoist", state: "unconfigured", seen: { state: "up", at: "z" } }, { id: "d", state: "unconfigured" }]);
    assert.equal(withOtherEvidence(null, [], []), null);
  });
});
