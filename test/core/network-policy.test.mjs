import assert from "node:assert/strict";
import test from "node:test";

import {
  assertNetworkPolicyAddresses,
  isProtocolReadOnlyPolicy,
  normalizeNetworkPolicy,
} from "../../src/core/network-policy.mjs";

const PUBLIC_POLICY = Object.freeze({
  allowed_hosts: ["golf.example"],
  allow_private_networks: false,
});

test("network policy is closed, exact-hosted, and canonical", () => {
  assert.deepEqual(normalizeNetworkPolicy(PUBLIC_POLICY), PUBLIC_POLICY);
  assert.throws(
    () => normalizeNetworkPolicy({
      ...PUBLIC_POLICY,
      allowed_hosts: ["*.example"],
    }),
    /host/i,
  );
  assert.throws(
    () => normalizeNetworkPolicy({
      ...PUBLIC_POLICY,
      allowed_hosts: ["golf.example"],
      extra: true,
    }),
    /unknown/i,
  );
});

test("protocol-read-only policy is explicit while legacy host policy remains compatible", () => {
  const strict = normalizeNetworkPolicy({
    mode: "protocol_read_only_v1",
    ...PUBLIC_POLICY,
  });
  assert.equal(isProtocolReadOnlyPolicy(strict), true);
  assert.equal(isProtocolReadOnlyPolicy(normalizeNetworkPolicy(PUBLIC_POLICY)), false);
  assert.throws(
    () => normalizeNetworkPolicy({ mode: "unknown", ...PUBLIC_POLICY }),
    /unknown/i,
  );
});

test("network preflight rejects private and metadata destinations before acquisition", async () => {
  for (const address of [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.2",
    "169.254.169.254",
    "192.0.2.1",
    "198.51.100.1",
    "203.0.113.1",
    "::1",
    "fc00::1",
    "fe80::1",
    "64:ff9b::7f00:1",
    "2001:db8::1",
    "3fff::1",
  ]) {
    await assert.rejects(
      assertNetworkPolicyAddresses(PUBLIC_POLICY, {
        provider: "local",
        resolveHost: async () => [{ address }],
      }),
      /private|disallowed/i,
      address,
    );
  }
});

test("network preflight accepts public addresses and scopes private opt-in to Local", async () => {
  const resolvePublic = async () => [
    { address: "8.8.8.8" },
    { address: "2606:4700:4700::1111" },
  ];
  await assertNetworkPolicyAddresses(PUBLIC_POLICY, {
    provider: "steel",
    resolveHost: resolvePublic,
  });

  const privatePolicy = {
    allowed_hosts: ["fixture.localhost"],
    allow_private_networks: true,
  };
  await assertNetworkPolicyAddresses(privatePolicy, {
    provider: "local",
    resolveHost: async () => [{ address: "127.0.0.1" }],
  });
  await assert.rejects(
    assertNetworkPolicyAddresses(privatePolicy, {
      provider: "steel",
      resolveHost: resolvePublic,
    }),
    /local/i,
  );
});

test("one disallowed DNS answer fails the whole host policy", async () => {
  await assert.rejects(
    assertNetworkPolicyAddresses(PUBLIC_POLICY, {
      provider: "local",
      resolveHost: async () => [
        { address: "8.8.8.8" },
        { address: "127.0.0.1" },
      ],
    }),
    /disallowed/i,
  );
});
