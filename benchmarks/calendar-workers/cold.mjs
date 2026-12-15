import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as pause } from "node:timers/promises";
import { interpret } from "./page.mjs";

const exec = promisify(execFile);
const binary = fileURLToPath(new URL("../../bin/browsey", import.meta.url));

async function cli(...args) {
  const { stdout } = await exec(binary, [...args, "--json"], { timeout: 30000, maxBuffer: 2e6 });
  const result = JSON.parse(stdout);
  if (!result.ok) throw Error(result.label);
  return result;
}
export async function cold(fixture, input) {
  if (!["ash", "birch", "cedar"].includes(input.site) || !/^2027-01-(0[1-9]|1[0-8])$/.test(input.date)) {
    throw Error("Invalid calendar selection");
  }
  const url = fixture.url(input);
  if (url !== fixture.origin + "/calendar?site=" + input.site + "&date=" + input.date ||
      !/^http:\/\/127\.0\.0\.1:\d+$/.test(fixture.origin)) throw Error("Local fixture required");
  const session = await cli("session", "start", "--input", JSON.stringify({
    url, profile_writeback: false, network_policy: {mode:"protocol_read_only_v1", allowed_hosts:["127.0.0.1"], allow_private_networks:true},
  }));
  try {
    const deadline = performance.now() + 15000;
    while (performance.now() < deadline) {
      const {page_map: map} = await cli("page", session.session_id);
      if (map.truncated || !map.content_complete || map.url !== url) throw Error("Incomplete page");
      const names = map.elements.filter(e => e.role === "link").map(e => e.label);
      if (names.at(-1)?.startsWith("Complete ") && map.content.some(row => row.text === "Finished")) {
        // A stale form control must fail even if all the result labels match.
        const selector = 'main:has(select#site option:checked[value="' + input.site +
          '"]):has(select#date option:checked[value="' + input.date + '"])';
        const { stdout } = await exec(binary,
          ["command", session.session_id, "--lean", "--json", "--", "get", "count", selector],
          { timeout: 15000, maxBuffer: 2e6 });
        const control = JSON.parse(stdout);
        if (!control.ok || control.output?.stdout?.trim() !== "1") throw Error("Wrong calendar controls");
        return interpret(input, names);
      }
      await pause(100);
    }
    throw Error("No final observation");
  } finally { await cli("session", "stop", session.session_id); }
}
