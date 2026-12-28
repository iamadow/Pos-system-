import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import handler from "../api/[...path].mjs";

async function request(path, { method = "GET", headers = {}, body } = {}) {
  const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]);
  req.url = `/api/${path}`;
  req.method = method;
  req.headers = { host: "bafana.test", ...headers };
  let status;
  let responseBody;
  let responseHeaders = {};
  const res = {
    writeHead(code, responseHeadersArg) { status = code; responseHeaders = responseHeadersArg; },
    setHeader(name, value) { responseHeaders[name] = value; },
    end(value) { responseBody = value ? JSON.parse(value) : null; },
  };
  await handler(req, res);
  return { status, body: responseBody, headers: responseHeaders };
}

test("Vercel API reports unconfigured Neon database without a fake success", async () => {
  const previous = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    const response = await request("session");
    assert.equal(response.status, 503);
    assert.match(response.body.error, /DATABASE_URL/);
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});

test("Vercel API rejects cross-origin mutations before touching the database", async () => {
  const response = await request("login", { method: "POST", headers: { origin: "https://attacker.example" }, body: {} });
  assert.equal(response.status, 403);
});
