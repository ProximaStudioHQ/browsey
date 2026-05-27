import assert from "node:assert/strict";
import test from "node:test";

import { LABEL } from "../../src/core/labels.mjs";
import { createReceipt } from "../../src/core/receipts.mjs";
import {
  assertProviderAdapter,
  enforceProviderReceiptBoundary,
} from "../../src/providers/provider.mjs";

function createContractAdapter() {
  return {
    name: "contract-fake",
    capabilities() {
      return { provider: "contract-fake" };
    },
    async start_session() {},
    async run_prompt() {},
    async run_command() {},
    async page_map() {},
    async stop_session() {},
  };
}

test("ProviderAdapter contract requires name and public operations", () => {
  const adapter = createContractAdapter();

  assert.equal(assertProviderAdapter(adapter), adapter);
  assert.throws(() => assertProviderAdapter(null), /requires a provider adapter/);
  assert.throws(
    () => assertProviderAdapter({ ...adapter, name: "" }),
    /missing name/,
  );
  assert.throws(
    () => assertProviderAdapter({ ...adapter, run_command: undefined }),
    /missing method: run_command/,
  );
});

test("ProviderAdapter receipt boundary rejects non-receipt values", () => {
  const receipt = enforceProviderReceiptBoundary("run_command", null, {
    idFactory: () => "fixed",
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.operation, "run_command");
  assert.equal(receipt.label, LABEL.PROVIDER_FAILED);
});

test("ProviderAdapter receipt boundary strips nested raw provider fields", () => {
  const receipt = createReceipt({
    operation: "page_map",
    ok: true,
    session_id: "bsn_1",
    provider: "contract-fake",
    page_map: {
      source: "fake",
      elements: [
        {
          ref: "submit",
          label: "Submit",
          provider_response: {
            id: "raw-provider-id",
            cdpUrl: "wss://provider.example/raw",
          },
        },
      ],
      raw: {
        firecrawl_session: "raw-provider-id",
      },
    },
    output: {
      stdout: "ok",
      sdk_response: {
        authorization: "Bearer provider-secret",
      },
    },
  });

  const bounded = enforceProviderReceiptBoundary("page_map", receipt);

  assert.equal(bounded.page_map.raw, undefined);
  assert.equal(bounded.page_map.elements[0].provider_response, undefined);
  assert.equal(bounded.output.sdk_response, undefined);
  assert.doesNotMatch(
    JSON.stringify(bounded),
    /raw-provider-id|provider\.example|provider-secret/,
  );
});
