// JOSA-1135 (B3 K5): follow-up pins for the hub's canonical patient filter (edge-hub PR 79).
// Synthetic data only. Identifier-looking strings are assembled at run time from label + digits.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { env as workerEnv } from "cloudflare:workers";
import "../src/index.ts"; // joins the off switch to the program's settings
import { mayHoldPatientDetails } from "../src/shareCheck.ts";
import { redactSecrets, strictObjectStoreSendPatientData, strictStoreSendPatientData } from "../src/security.ts";

const digits = (n: number, seed = 4) => Array.from({ length: n }, (_, i) => (seed + i * 3) % 10).join("");
const NAME = ["Zed", "Quokka"].join(" ");

describe("store_send blocks a made-up name followed by a labelled record number (5 and 10 digits)", () => {
  const labels = ["MRN", "MRN:", "MRN no.", "MRN number:", "UMRN", "UMRN:", "URN", "URN #"];
  for (const len of [5, 10]) {
    it(`blocks name + labelled ${len}-digit number as a string, nested object and split object`, () => {
      for (const label of labels) {
        const id = digits(len);
        const text = `${NAME} ${label} ${id}`;
        const asString = strictObjectStoreSendPatientData(text);
        assert.equal(asString.blocked, true, `string: ${label} ${len} digits`);
        assert.ok(asString.reasons.includes("read_umrn_and_name"), `string reasons [${asString.reasons.join(",")}]`);

        const nested = strictObjectStoreSendPatientData({ note: { text } });
        assert.equal(nested.blocked, true, `nested: ${label} ${len} digits`);

        const split = strictObjectStoreSendPatientData({ patient: { name: NAME }, detail: `${label} ${id}` });
        assert.equal(split.blocked, true, `split: ${label} ${len} digits`);

        assert.equal(strictStoreSendPatientData(text).blocked, true, `strictStoreSendPatientData: ${label}`);
      }
    });
  }

  it("does not block a bare name or an unlabelled number on its own (guards against over-blocking)", () => {
    assert.equal(strictObjectStoreSendPatientData(`${NAME} attended the planning meeting`).blocked, false);
    assert.equal(strictObjectStoreSendPatientData(`Build counter ${digits(5)} completed`).blocked, false);
  });
});

describe("hub fails closed when the canonical filter throws", () => {
  it("handleMcp returns no tool output when the vendored filter throws", () => {
    // Node's ESM loader requires file:// URLs (not bare Windows drive paths) for --import and dynamic import().
    const hooksUrl = new URL("./mock-cf-workers.mjs", import.meta.url).href;
    const mcpUrl = new URL("../src/mcp.ts", import.meta.url).href;
    const vendorUrl = new URL("../src/vendor/light/light-finder.mjs", import.meta.url).href;
    const script = `
      import assert from 'node:assert/strict';
      import { registerHooks } from 'node:module';
      const vendorUrl = ${JSON.stringify(vendorUrl)};
      const stub = 'data:text/javascript,' + encodeURIComponent(
        'export function findCoreSpans() { throw new Error("injected filter fault"); }');
      registerHooks({
        resolve(specifier, context, next) {
          const r = next(specifier, context);
          return r.url === vendorUrl ? { ...r, url: stub, shortCircuit: true } : r;
        },
      });
      const { handleMcp } = await import(${JSON.stringify(mcpUrl)});
      const req = new Request('https://edge.example.test/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer synthetic-test-token', 'x-edge-client-id': 'claude-local' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'edge_ai_gateway_info', arguments: {} } }),
      });
      let resp = null, threw = false;
      try { resp = await handleMcp(req, { EDGE_HUB_TOKEN: 'synthetic-test-token', CF_ACCOUNT_ID: 'acct-synthetic', AI_GATEWAY_ID: 'gw-synthetic' }); } catch { threw = true; }
      // Fail closed: either the call is rejected, or any response carries no tool output.
      if (resp) {
        const text = await resp.text();
        assert.ok(!text.includes('acct-synthetic'), 'tool output leaked past a throwing filter: ' + text);
        assert.ok(!text.includes('"content"') || text.includes('"isError":true'), 'content returned past a throwing filter: ' + text);
      } else {
        assert.equal(threw, true);
      }
      console.log(threw ? 'REJECTED' : 'NO_OUTPUT');
    `;
    const run = spawnSync(
      process.execPath,
      ["--import", hooksUrl, "--experimental-strip-types", "--input-type=module", "--eval", script],
      { encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(run.status, 0, [run.stdout, run.stderr].join("\n"));
    assert.match(run.stdout, /REJECTED|NO_OUTPUT/);
  });

  it("control: the same call returns the tool output when the filter is not stubbed", async () => {
    const { handleMcp } = await import("../src/mcp.ts");
    const resp = await handleMcp(
      new Request("https://edge.example.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer synthetic-test-token",
          "x-edge-client-id": "claude-local",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "edge_ai_gateway_info", arguments: {} },
        }),
      }),
      { EDGE_HUB_TOKEN: "synthetic-test-token", CF_ACCOUNT_ID: "acct-synthetic", AI_GATEWAY_ID: "gw-synthetic" } as never,
    );
    assert.match(await resp.text(), /acct-synthetic/);
  });
});

describe("the lighter filter hides labelled numbers and leaves doses alone", () => {
  for (const [label, number] of [["UMRN", "Z" + digits(7, 1)], ["MRN", digits(7, 1)], ["Medicare", ["2" + digits(3, 1), digits(5), "1"].join(".")]] as const) {
    it(`${label}, with doses and a date after it`, () => {
      for (const after of ["1 000 000 to 2 000 000 units benzylpenicillin IV", "1 200 000 international units benzathine benzylpenicillin IM stat", "10-12-26 09:15 clozapine 300 mg", "lithium 450 mg, level 0.8 mmol/L"]) {
        const out = redactSecrets(`${label} ${number}, ${after}`);
        assert.match(out, /^\S+ \[(?:patient|Medicare) number hidden\], /);
        assert.ok(out.endsWith(after), out);
      }
    });
  }
  const grouped = (seed: number, mark: string, ...sizes: number[]) => sizes.map((n, i) => digits(n, seed + i)).join(mark);
  for (const number of [grouped(1, " ", 2, 5), grouped(1, "-", 3, 3), grouped(1, "-", 3, 3, 3), grouped(1, " ", 3, 3, 3)]) {
    it(`a number in groups of ${number.split(/[ -]/).map((x) => x.length).join("+")} goes, the dose after it stays`, () => {
      for (const after of [number.length > 8 ? "; 400 mg lithium" : " 400 mg amisulpride nocte", ", 10 mg olanzapine", ", 1 200 000 international units benzathine benzylpenicillin IM"]) {
        assert.equal(redactSecrets(`MRN ${number}${after}`), `MRN [patient number hidden]${after}`);
      }
    });
  }
  it("a nine-digit number goes whole when a three-digit tablet dose follows it", () => {
    for (const after of [" 400 mg amisulpride nocte", ", 10 mg olanzapine"]) {
      for (const mark of [" ", "-"]) assert.equal(redactSecrets(`MRN ${grouped(1, mark, 3, 3, 3)}${after}`), `MRN [patient number hidden]${after}`);
    }
  });
  it("a made-up password shaped like a date or an amount goes, in a line and in a table", () => {
    for (const value of ["12-01-2020", "1200000mg"]) {
      assert.equal(redactSecrets(`Password: ${value}`), "Password: [password hidden]");
      assert.equal(redactSecrets(`Password\t${value}`), "Password\t[password hidden]");
    }
  });
});

describe("the patient filter's off switch", () => {
  const settings = workerEnv as { PATIENT_FILTER?: string };
  const number = ["UMRN", `A${digits(7)}`].join(" ");
  const password = ["password:", ["Zebra", "Quartz", "8841"].join("-")].join(" ");
  const withSwitch = (value: string | undefined, run: () => void) => {
    if (value !== undefined) settings.PATIENT_FILTER = value;
    try { run(); } finally { delete settings.PATIENT_FILTER; }
  };
  it("stays on unless the setting is exactly off", () => {
    for (const value of [undefined, "on", "OFF", "false", ""]) withSwitch(value, () => assert.equal(redactSecrets(number), "UMRN [patient number hidden]", String(value)));
  });
  it("off lets a patient number through and still hides a password", () => {
    withSwitch("off", () => {
      assert.equal(redactSecrets(number), number);
      assert.ok(!redactSecrets(password).includes("Quartz"));
    });
    assert.equal(redactSecrets(number), "UMRN [patient number hidden]");
  });
  it("public share links are checked the same either way", () => {
    for (const value of [undefined, "off"]) withSwitch(value, () => {
      assert.equal(mayHoldPatientDetails(`${number} for review`), true, String(value));
      assert.equal(mayHoldPatientDetails("Team lunch on Friday"), false, String(value));
    });
  });
});
