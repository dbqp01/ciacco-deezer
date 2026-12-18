import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ensureDataDir,
  loadOrCreateSidecarToken,
  saveStoredArl,
} from "../src/config.mjs";
import { createPluginServer } from "../src/server.mjs";
import { StreamRegistry } from "../src/streams.mjs";
import { encryptStripeData, pattern } from "./helpers.mjs";

function freePort() {
  return new Promise((resolve, reject) => {
    const socket = net.createServer();
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", () => {
      const { port } = socket.address();
      socket.close(() => resolve(port));
    });
  });
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function rangeResponse(request, data, contentType = "audio/mpeg") {
  const raw = request.headers.range;
  const match = raw ? /^bytes=(\d+)-(\d*)$/.exec(raw) : null;
  let start = 0;
  let end = data.length - 1;
  let status = 200;
  if (match) {
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), data.length - 1) : data.length - 1;
    if (start >= data.length || end < start) {
      request.res?.writeHead?.(416, { "Content-Range": `bytes */${data.length}` });
      return { status: 416, start, end, body: Buffer.alloc(0) };
    }
    status = 206;
  }
  const headers = {
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
    "Content-Length": String(end - start + 1),
  };
  if (status === 206) headers["Content-Range"] = `bytes ${start}-${end}/${data.length}`;
  return { status, start, end, body: data.subarray(start, end + 1), headers };
}

async function startUpstream(data, options = {}) {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push({ url: request.url, range: request.headers.range });
    if (request.url === "/expired") {
      response.writeHead(403, { "Content-Type": "text/plain" });
      response.end("expired");
      return;
    }
    const resolved = rangeResponse(request, data);
    response.writeHead(resolved.status, resolved.headers);
    if (request.method === "HEAD") response.end();
    else response.end(resolved.body);
  });
  await listen(server);
  const { port } = server.address();
  return {
    server,
    requests,
    url: `http://127.0.0.1:${port}/audio`,
    expiredUrl: `http://127.0.0.1:${port}/expired`,
  };
}

function fakeClient(upstream) {
  let resolveCalls = 0;
  return {
    seenArls: [],
    async authStatus() {
      return {
        authenticated: true,
        libraryImportAvailable: true,
        method: "cookies",
        state: "connected",
      };
    },
    async search(_query, _kind, _page, arl) {
      this.seenArls.push(arl);
      return { items: [] };
    },
    async getHome() {
      return { shelves: [] };
    },
    async resolveTrack() {
      resolveCalls += 1;
      if (upstream.expiredUrl && resolveCalls === 1) {
        return {
          id: "3135556",
          upstreamUrl: upstream.expiredUrl,
          format: "MP3_128",
          encrypted: true,
          mime: "audio/mpeg",
          bitrate: 128,
        };
      }
      return {
        id: "3135556",
        upstreamUrl: upstream.url,
        format: "MP3_128",
        encrypted: true,
        mime: "audio/mpeg",
        bitrate: 128,
      };
    },
  };
}

test("HTTP plugin serves search, auth secrets and a seekable decrypted stream", async (context) => {
  const plain = pattern(6144 * 3 + 300);
  const encrypted = encryptStripeData(plain, "3135556");
  const upstream = await startUpstream(encrypted);
  context.after(() => close(upstream.server));
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const dataDir = ensureDataDir(
    fs.mkdtempSync(path.join(os.tmpdir(), "ciacco-deezer-plugin-")),
  );
  context.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const sidecarToken = loadOrCreateSidecarToken(dataDir, origin);
  const client = fakeClient(upstream);
  const registry = new StreamRegistry({
    client,
    origin,
    allowLocalAudio: true,
  });
  const plugin = createPluginServer({
    origin,
    dataDir,
    sidecarToken,
    client,
    registry,
  });
  await new Promise((resolve) => plugin.listen(port, "127.0.0.1", resolve));
  context.after(() => close(plugin));

  const configuredArl = `configured-${"a".repeat(170)}`;
  await fetch(`${origin}/v1/search?q=daft&kind=track`, {
    headers: { Authorization: `Bearer ${configuredArl}` },
  });
  assert.equal(client.seenArls.at(-1), configuredArl);

  const storedArl = `stored-${"b".repeat(174)}`;
  saveStoredArl(dataDir, storedArl);
  await fetch(`${origin}/v1/search?q=daft&kind=track`, {
    headers: { Authorization: `Bearer ${sidecarToken}` },
  });
  assert.equal(client.seenArls.at(-1), storedArl);

  const resolvedResponse = await fetch(`${origin}/v1/streams/resolve`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${storedArl}`,
    },
    body: JSON.stringify({ remoteId: "3135556", quality: "lossless" }),
  });
  assert.equal(resolvedResponse.status, 200);
  const resolved = await resolvedResponse.json();
  assert.equal(resolved.mime, "audio/mpeg");
  assert.equal(resolved.bitrate, 128);
  assert.match(resolved.url, /\/v1\/audio\/[a-f0-9]{36}$/);

  const audio = (range, token = resolved.headers.Authorization) =>
    fetch(resolved.url, {
      headers: {
        Authorization: token,
        ...(range ? { Range: range } : {}),
      },
    });

  const first = await audio("bytes=0-5000");
  assert.equal(first.status, 206);
  assert.equal(first.headers.get("content-range"), `bytes 0-5000/${plain.length}`);
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), plain.subarray(0, 5001));

  const crossing = await audio("bytes=2048-9000");
  assert.equal(crossing.status, 206);
  assert.deepEqual(Buffer.from(await crossing.arrayBuffer()), plain.subarray(2048, 9001));

  const laterStripe = await audio("bytes=12500-15000");
  assert.equal(laterStripe.status, 206);
  assert.deepEqual(
    Buffer.from(await laterStripe.arrayBuffer()),
    plain.subarray(12500, 15001),
  );

  const full = await audio(null);
  assert.equal(full.status, 200);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), plain);

  const invalid = await audio("bytes=0-10", "Bearer wrong");
  assert.equal(invalid.status, 401);

  const head = await fetch(resolved.url, {
    method: "HEAD",
    headers: { Authorization: resolved.headers.Authorization },
  });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(plain.length));
  assert.equal(head.headers.get("accept-ranges"), "bytes");

  const method = await fetch(`${origin}/v1/home`, { method: "POST" });
  assert.equal(method.status, 405);
});

test("expired Deezer media URLs are refreshed once before proxying", async (context) => {
  const plain = pattern(6144 + 500);
  const encrypted = encryptStripeData(plain, "3135556");
  const upstream = await startUpstream(encrypted);
  context.after(() => close(upstream.server));
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const dataDir = ensureDataDir(
    fs.mkdtempSync(path.join(os.tmpdir(), "ciacco-deezer-refresh-")),
  );
  context.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const sidecarToken = loadOrCreateSidecarToken(dataDir, origin);
  const client = fakeClient(upstream);
  const registry = new StreamRegistry({
    client,
    origin,
    allowLocalAudio: true,
  });
  const plugin = createPluginServer({
    origin,
    dataDir,
    sidecarToken,
    client,
    registry,
  });
  await new Promise((resolve) => plugin.listen(port, "127.0.0.1", resolve));
  context.after(() => close(plugin));

  const resolved = await (
    await fetch(`${origin}/v1/streams/resolve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sidecarToken}`,
      },
      body: JSON.stringify({ remoteId: "3135556" }),
    })
  ).json();

  const response = await fetch(resolved.url, {
    headers: {
      Authorization: resolved.headers.Authorization,
      Range: "bytes=100-500",
    },
  });
  assert.equal(response.status, 206);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), plain.subarray(100, 501));
  assert.equal(
    upstream.requests.filter((request) => request.url === "/expired").length,
    1,
  );
});
