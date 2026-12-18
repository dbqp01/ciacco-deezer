import assert from "node:assert/strict";
import test from "node:test";
import { DeezerClient, DeezerError } from "../src/deezer.mjs";

function json(body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

test("resolveTrack uses the logged-in media flow and falls back by quality", async () => {
  const arl = `arl-${"x".repeat(180)}`;
  const calls = [];
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    calls.push({ url: url.toString(), method: init.method || "GET", body: init.body });
    if (url.hostname === "www.deezer.com") {
      const method = url.searchParams.get("method");
      if (method === "deezer.getUserData") {
        const loggedIn = String(init.headers.Cookie || "").includes("arl=");
        return json(
          {
            error: [],
            results: {
              checkForm: "csrf-token",
              USER: {
                USER_ID: loggedIn ? 42 : 0,
                OPTIONS: {
                  license_token: loggedIn ? "license-token" : "guest-token",
                  web_lossless: loggedIn,
                  web_hq: loggedIn,
                  web_sound_quality: { lossless: loggedIn, high: loggedIn },
                },
              },
            },
          },
          { "set-cookie": "sid=session-cookie; path=/; HttpOnly" },
        );
      }
      if (method === "song.getData") {
        assert.match(String(init.headers.Cookie), /arl=/);
        assert.match(String(init.headers.Cookie), /sid=session-cookie/);
        assert.equal(url.searchParams.get("api_token"), "csrf-token");
        return json({
          error: [],
          results: {
            SNG_ID: "3135556",
            TRACK_TOKEN: "track-token",
            FALLBACK: null,
          },
        });
      }
    }
    if (url.hostname === "media.deezer.com") {
      const body = JSON.parse(init.body);
      const format = body.media[0].formats[0].format;
      if (format === "FLAC") {
        return json({ data: [{ errors: [{ code: 2002, message: "geo" }] }] });
      }
      return json({
        data: [
          {
            media: [
              {
                sources: [
                  { url: `https://cdns-proxy-1.dzcdn.net/api/1/${format}` },
                ],
              },
            ],
          },
        ],
      });
    }
    throw new Error(`URL inesperada: ${url}`);
  };

  const client = new DeezerClient({ fetch });
  const resolved = await client.resolveTrack("3135556", "lossless", arl);
  assert.equal(resolved.format, "MP3_320");
  assert.equal(resolved.mime, "audio/mpeg");
  assert.equal(resolved.bitrate, 320);
  assert.equal(
    resolved.upstreamUrl,
    "https://cdns-proxy-1.dzcdn.net/api/1/MP3_320",
  );
  assert.equal(
    calls.filter((call) => call.url.includes("media.deezer.com")).length,
    2,
  );
});

test("resolveTrack requires an authenticated ARL", async () => {
  const client = new DeezerClient({
    fetch: async () =>
      json({
        error: [],
        results: {
          checkForm: "csrf",
          USER: { USER_ID: 0, OPTIONS: { license_token: "guest" } },
        },
      }),
  });
  await assert.rejects(
    () => client.resolveTrack("3135556", "lossless", null),
    (error) => error instanceof DeezerError && error.status === 401,
  );
});
