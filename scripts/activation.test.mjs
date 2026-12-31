import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";

// Run both ends of the activation request without a live project or credentials.
const bundle = await build({
  stdin: {
    contents: `
      import "./supabase/functions/activate/index.ts";
      export { activateApp } from "./src/lib/activation/activate.ts";
    `,
    resolveDir: process.cwd(),
  },
  bundle: true, write: false, format: "iife", globalName: "client",
  define: {
    "import.meta.env.VITE_SUPABASE_URL": '"https://example.invalid"',
    "import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEYS": '"test-key"',
  },
  plugins: [{
    name: "activation-boundaries",
    setup(builder) {
      builder.onResolve({ filter: /^https:\/\/deno\.land\/.*\/http\/server\.ts$/ },
        () => ({ path: "serve", namespace: "mock" }));
      builder.onResolve({ filter: /\/shared\/supabase\.ts$/ },
        () => ({ path: "database", namespace: "mock" }));
      builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({
        contents: path === "serve"
          ? "export const serve = handler => globalThis.handler = handler"
          : "export const supabaseServiceClient = () => globalThis.database",
      }));
    },
  }],
});

function fixture(attempts = 0) {
  const rows = {
    app_installations: { installation_id: "device" },
    activation_attempts: { installation_id: "device", attempts },
    activation_codes: {
      id: "license", status: "active",
      code_hash: createHash("sha256").update("TEST123").digest("hex"),
    },
  };
  const context = {
    crypto, Request, Response, Headers, TextEncoder, TextDecoder,
    localStorage: { getItem: () => "device" },
    database: {
      from(table) {
        const row = rows[table];
        return {
          upsert(values) { Object.assign(row, values); },
          select: () => ({
            eq: (key, value) => ({
              maybeSingle: () => ({ data: row[key] === value ? row : null }),
            }),
          }),
          update: values => ({
            eq(key, value) {
              assert.equal(row[key], value);
              Object.assign(row, values);
            },
          }),
        };
      },
    },
    fetch(url, options) {
      assert.equal(url, "https://example.invalid/functions/v1/activate");
      assert.equal(options.headers.apikey, "test-key");
      return context.handler(new Request(url, options));
    },
  };
  runInNewContext(bundle.outputFiles[0].text, context);
  return { activate: context.client.activateApp, rows };
}

test("activation redeems a normalized code for this installation", async () => {
  const { activate, rows } = fixture(2);
  const result = await activate("test-123");
  assert.equal(result.status, 200);
  assert.equal(result.activated, true);
  assert.equal(rows.app_installations.activated, true);
  assert.equal(rows.activation_codes.redeemed_installation_id, "device");
  assert.equal(rows.activation_attempts.attempts, 0);
});

test("empty codes are rejected and five failures lock the installation", async () => {
  const { activate, rows } = fixture();
  assert.equal((await activate("")).status, 400);
  for (let left = 4; left >= 0; left--) {
    const result = await activate("invalid");
    assert.equal(result.ok, false);
    assert.equal(result.attempts_left, left);
  }
  assert.equal((await activate("test-123")).locked, true);
  assert.equal(rows.activation_codes.status, "active");
});
