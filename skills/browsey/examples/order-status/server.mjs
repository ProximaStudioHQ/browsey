// A disposable local app for the bundled suite. Both modes render the same
// optimistic confirmation. Only the response and final UI reveal a bad save.
import { createServer } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";

const document = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Order review</title><link rel="icon" href="data:,"></head>
<body><main><h1>Order 42</h1><p id="state" role="status">Pending</p><button id="review">Review order</button>
<dialog aria-labelledby="heading"><h2 id="heading">Confirm approval</h2><button id="cancel" autofocus>Cancel</button>
<button id="approve">Approve order</button></dialog><p id="message" aria-live="polite"></p></main>
<script>
const dialog = document.querySelector('dialog');
document.querySelector('#review').onclick = () => dialog.showModal();
document.querySelector('#cancel').onclick = () => dialog.close();
document.querySelector('#approve').onclick = async () => {
  const response = await fetch('/api/order/42', { method: 'POST' });
  const result = await response.json();
  document.querySelector('#state').textContent = result.order.state === 'approved' ? 'Approved' : 'Pending';
  document.querySelector('#message').textContent = 'Approval submitted';
  if (!response.ok) console.error('Order approval failed');
  dialog.close();
};
</script></body></html>`;

export async function startOrderFixture({ broken = false, port = 0 } = {}) {
  let approved = false;
  const server = createServer((req, res) => {
    if (req.url === "/api/order/42" && req.method === "POST") {
      approved = !broken;
      const body = JSON.stringify({ order: { state: broken ? "pending" : "approved" }, private_note: "body-canary-42" });
      res.writeHead(broken ? 503 : 200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      return res.end(body);
    }
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(approved ? document.replace(">Pending<", ">Approved<") : document);
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve()); });
  return { url: "http://127.0.0.1:" + /** @type {import("node:net").AddressInfo} */ (server.address()).port + "/",
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fixture = await startOrderFixture({ broken: process.argv.includes("--broken") });
  console.log("ORDER_URL=" + fixture.url + " browsey verify " + JSON.stringify(fileURLToPath(new URL("./order.suite.json", import.meta.url))) + " --require-outcome --brief");
}
