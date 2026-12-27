import { once } from "node:events";
import { createServer } from "node:http";

// This app always acknowledges the write. Only a fresh read exposes a lost update.
// The repaired version also replaces the original form's IDs and wrappers.
function editor(redesigned) {
  const fields = redesigned
    ? '<fieldset><legend>Email preferences</legend><label><input type="checkbox" name="digest"> Weekly digest</label></fieldset><footer><button>Save</button></footer>'
    : '<input id="weekly" type="checkbox" name="digest"><label for="weekly">Weekly digest</label><button>Save</button>';
  return `<!doctype html><title>Edit profile</title>
    <main><h1>Edit profile</h1><form>${fields}</form><p role="status"></p></main>
    <script>
      document.querySelector("form").onsubmit = async event => {
        event.preventDefault();
        const response = await fetch("/save", { method: "POST", body: new FormData(event.target).get("digest") });
        document.querySelector("[role=status]").textContent = response.ok ? "Saved" : "Try again";
      };
    </script>`;
}

export async function startProfile(version) {
  const audit = { status: null, writes: 0, reads: 0, digest: "Off" };
  const server = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    if (request.method === "GET" && request.url === "/edit") {
      return response.end(editor(version === "repaired_redesign"));
    }
    if (request.method === "POST" && request.url === "/save") {
      audit.writes++;
      response.once("finish", () => { audit.status = response.statusCode; });
      let body = "";
      try {
        for await (const chunk of request) {
          if (body.length + chunk.length > 32) return response.writeHead(413).end();
          body += chunk;
        }
      } catch { return response.destroy(); }
      if (body !== "on") return response.writeHead(400).end();
      if (version !== "dropped_write") audit.digest = "On";
      return response.writeHead(200).end();
    }
    if (request.method === "GET" && request.url === "/profile") {
      audit.reads++;
      return response.end(`<!doctype html><title>Profile</title><main><h1>Profile</h1><p>Weekly digest: ${audit.digest}</p></main>`);
    }
    response.writeHead(request.url === "/favicon.ico" ? 204 : 404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: "http://127.0.0.1:" + /** @type {import("node:net").AddressInfo} */ (server.address()).port,
    audit,
    close: () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
