import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

const MAX_HOSTS = 100;
export const PROTOCOL_READ_ONLY_POLICY_MODE = "protocol_read_only_v1";

export function normalizeNetworkPolicy(value) {
  if (value === undefined || value === null) return null;
  const strict = value?.mode === PROTOCOL_READ_ONLY_POLICY_MODE;
  assertClosedObject(
    value,
    strict
      ? ["mode", "allowed_hosts", "allow_private_networks"]
      : ["allowed_hosts", "allow_private_networks"],
    "network_policy",
  );
  if (
    !Array.isArray(value.allowed_hosts) ||
    value.allowed_hosts.length === 0 ||
    value.allowed_hosts.length > MAX_HOSTS
  ) {
    throw new TypeError(`network_policy.allowed_hosts must contain from 1 to ${MAX_HOSTS} hosts.`);
  }
  const allowedHosts = value.allowed_hosts.map((host) => {
    if (!isCanonicalHost(host)) {
      throw new TypeError("network_policy.allowed_hosts must contain canonical exact hosts.");
    }
    return host;
  });
  if (new Set(allowedHosts).size !== allowedHosts.length) {
    throw new TypeError("network_policy.allowed_hosts must be unique.");
  }
  if (typeof value.allow_private_networks !== "boolean") {
    throw new TypeError("network_policy.allow_private_networks must be boolean.");
  }
  return Object.freeze({
    ...(strict ? { mode: PROTOCOL_READ_ONLY_POLICY_MODE } : {}),
    allowed_hosts: Object.freeze([...allowedHosts]),
    allow_private_networks: value.allow_private_networks,
  });
}

export function isProtocolReadOnlyPolicy(value) {
  return value?.mode === PROTOCOL_READ_ONLY_POLICY_MODE;
}

/**
 * @param {{ mode?: string, allowed_hosts: string[], allow_private_networks: boolean }} value
 * @param {{ provider?: string, resolveHost?: typeof defaultResolveHost }} [options]
 */
export async function assertNetworkPolicyAddresses(
  value,
  {
    provider,
    resolveHost = defaultResolveHost,
  } = {},
) {
  const policy = normalizeNetworkPolicy(value);
  if (policy === null) return null;
  if (policy.allow_private_networks && provider !== "local") {
    throw new TypeError("Private-network Recipe replay is supported only by the Local provider.");
  }
  if (policy.allow_private_networks) return policy;

  for (const host of policy.allowed_hosts) {
    const lookupHost = host.startsWith("[") && host.endsWith("]")
      ? host.slice(1, -1)
      : host;
    const literalFamily = isIP(lookupHost);
    const answers = literalFamily
      ? [{ address: lookupHost, family: literalFamily }]
      : await resolveHost(lookupHost);
    if (!Array.isArray(answers) || answers.length === 0) {
      throw new Error(`Network policy could not resolve allowed host ${host}.`);
    }
    for (const answer of answers) {
      const address = typeof answer === "string" ? answer : answer?.address;
      if (typeof address !== "string" || !isPublicAddress(address)) {
        /** @type {Error & { code?: string }} */
        const error = new Error(`Network policy rejected a disallowed private address for ${host}.`);
        error.code = "PRIVATE_NETWORK_BLOCKED";
        throw error;
      }
    }
  }
  return policy;
}

export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return isPublicIpv4(address);
  if (family === 6) return isPublicIpv6(address);
  return false;
}

async function defaultResolveHost(host) {
  return dnsLookup(host, { all: true, verbatim: true });
}

function isPublicIpv4(address) {
  const octets = address.split(".").map(Number);
  if (
    octets.length !== 4 ||
    octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) return false;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && [0, 2].includes(octets[2])) return false;
  if (a === 192 && b === 88 && octets[2] === 99) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && [18, 19].includes(b)) return false;
  if (a === 198 && b === 51 && octets[2] === 100) return false;
  if (a === 203 && b === 0 && octets[2] === 113) return false;
  if (a >= 224) return false;
  return true;
}

function isPublicIpv6(address) {
  const value = ipv6BigInt(address);
  if (value === null || value === 0n || value === 1n) return false;
  if ((value >> 32n) === 0xffffn) {
    return isPublicEmbeddedIpv4(value);
  }
  if ((value >> 32n) === 0x64ff9b0000000000000000n) {
    return isPublicEmbeddedIpv4(value);
  }
  if ((value >> 96n) === 0x2002n) return false; // deprecated 6to4
  if ((value >> 105n) === 0x100080n) return false; // 2001::/23 special-purpose
  if ((value >> 96n) === 0x20010db8n) return false; // documentation
  if ((value >> 108n) === 0x3fff0n) return false; // documentation
  return (value >> 125n) === 1n; // globally routed 2000::/3 only
}

function isPublicEmbeddedIpv4(value) {
  const embedded = Number(value & 0xffffffffn);
  return isPublicIpv4([
    (embedded >>> 24) & 255,
    (embedded >>> 16) & 255,
    (embedded >>> 8) & 255,
    embedded & 255,
  ].join("."));
}

function ipv6BigInt(address) {
  const zoneIndex = address.indexOf("%");
  const source = zoneIndex >= 0 ? address.slice(0, zoneIndex) : address;
  if (isIP(source) !== 6) return null;
  const [leftRaw, rightRaw = ""] = source.split("::");
  const left = leftRaw === "" ? [] : leftRaw.split(":");
  const right = rightRaw === "" ? [] : rightRaw.split(":");
  const missing = 8 - left.length - right.length;
  if (!source.includes("::") && missing !== 0) return null;
  const groups = [
    ...left,
    ...Array.from({ length: Math.max(0, missing) }, () => "0"),
    ...right,
  ];
  if (groups.length !== 8) return null;
  let value = 0n;
  for (const group of groups) {
    const number = Number.parseInt(group || "0", 16);
    if (!Number.isInteger(number) || number < 0 || number > 0xffff) return null;
    value = (value << 16n) | BigInt(number);
  }
  return value;
}

function isCanonicalHost(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 253 ||
    value.includes("*") ||
    value !== value.toLowerCase()
  ) return false;
  try {
    return new URL(`https://${value}/`).hostname === value;
  } catch {
    return false;
  }
}

function assertClosedObject(value, fields, label) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError(`${label} must be a closed object.`);
  }
  const allowed = new Set(fields);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`${label} contains unknown field ${key}.`);
  }
  for (const field of fields) {
    if (!Object.hasOwn(value, field)) throw new TypeError(`${label} requires ${field}.`);
  }
}
