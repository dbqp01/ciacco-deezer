import { createServer as createHttpServer } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  bearerToken,
  DEFAULT_ORIGIN,
  ensureDataDir,
  loadOrCreateSidecarToken,
  pluginDataDir,
  resolveArl,
  saveStoredArl,
} from "./config.mjs";
import { captureInTemporaryBrowser } from "@ciacco/provider-kit/browser-login";
import { DeezerClient, DeezerError } from "./deezer.mjs";
import { StreamRegistry } from "./streams.mjs";

const MAX_BODY_BYTES = 64 * 1024;

function sendJson(response, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function sendError(response, status, code, message) {
  sendJson(response, status, { error: { code, message } });
}

function methodNotAllowed(response, allowed) {
  response.setHeader("Allow", allowed);
  sendError(response, 405, "method_not_allowed", "Método no permitido");
}

async function readJsonBody(request) {
  const contentType = String(request.headers["content-type"] || "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    const error = new DeezerError(415, "unsupported_media_type", "Se requiere application/json");
    throw error;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new DeezerError(413, "payload_too_large", "El cuerpo de la petición es demasiado grande");
    }
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new DeezerError(400, "invalid_json", "El cuerpo JSON no es válido");
  }
}

function decodeSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new DeezerError(400, "invalid_url", "El identificador de la ruta no es válido");
  }
}

function pageFrom(searchParams, fallback = 0) {
  const raw = searchParams.get("page");
  if (raw === null || raw === "") return fallback;
  return raw;
}

export function createPluginServer(options = {}) {
  const origin = options.origin || DEFAULT_ORIGIN;
  const dataDir = options.dataDir || ensureDataDir(pluginDataDir());
  const sidecarToken =
    options.sidecarToken || loadOrCreateSidecarToken(dataDir, origin);
  const client = options.client || new DeezerClient();
  const registry =
    options.registry ||
    new StreamRegistry({ client, origin, fetch: options.fetch });
  const expectedHost = new URL(origin).host;
  let browserLogin = null;
  let capturedArl = null;

  async function startBrowserLogin() {
    if (browserLogin?.state === "pending") return browserLogin;
    browserLogin = { state: "pending" };
    captureInTemporaryBrowser({
      url: "https://www.deezer.com/login",
      inspect: ({ cookies }) => {
        const cookie = cookies.find((entry) => {
          const domain = String(entry.domain || "").replace(/^\./, "");
          return entry.name === "arl" && domain.endsWith("deezer.com");
        });
        return cookie?.value || null;
      },
      timeoutMs: 300_000,
    })
      .then((arl) => {
        if (typeof arl !== "string" || arl.length < 32) {
          throw new Error("Deezer no entregó una cookie arl válida.");
        }
        saveStoredArl(dataDir, arl);
        capturedArl = arl;
        browserLogin = { state: "done" };
      })
      .catch((error) => {
        browserLogin = {
          state: "failed",
          error: error instanceof Error ? error.message : "No se pudo iniciar sesión en Deezer.",
        };
      });
    return browserLogin;
  }

  function browserStatus() {
    if (browserLogin?.state === "pending") {
      return {
        authenticated: false,
        libraryImportAvailable: false,
        method: "browser",
        state: "pending",
      };
    }
    if (browserLogin?.state === "failed") {
      return {
        authenticated: false,
        libraryImportAvailable: false,
        method: "browser",
        state: "failed",
        error: browserLogin.error,
      };
    }
    return null;
  }

  return createHttpServer(async (request, response) => {
    try {
      if (request.headers.host !== expectedHost) {
        sendError(response, 403, "invalid_host", "Host no permitido");
        return;
      }

      const url = new URL(request.url || "/", origin);
      const segments = url.pathname
        .split("/")
        .filter(Boolean)
        .map(decodeSegment);
      if (segments[0] !== "v1") {
        sendError(response, 404, "not_found", "Ruta no encontrada");
        return;
      }

      const method = request.method || "GET";
      const arl = capturedArl || resolveArl(request, sidecarToken, dataDir).arl;
      const route = segments.slice(1);

      if (route.length === 1 && route[0] === "health") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        const auth = await client.authStatus(arl);
        sendJson(response, 200, { status: auth.authenticated ? "ok" : "degraded" });
        return;
      }

      if (route.length === 1 && route[0] === "home") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await client.getHome(arl));
        return;
      }

      if (route.length === 1 && route[0] === "search") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        const query = url.searchParams.get("q");
        const kind = url.searchParams.get("kind") || "all";
        sendJson(
          response,
          200,
          await client.search(query, kind, pageFrom(url.searchParams), arl),
        );
        return;
      }

      if (route.length === 2 && route[0] === "streams" && route[1] === "resolve") {
        if (method !== "POST") return methodNotAllowed(response, "POST");
        const body = await readJsonBody(request);
        const remoteId = typeof body.remoteId === "string" || typeof body.remoteId === "number"
          ? String(body.remoteId)
          : "";
        const quality = typeof body.quality === "string" ? body.quality : null;
        sendJson(response, 200, await registry.resolve(remoteId, quality, arl));
        return;
      }

      if (route.length === 2 && route[0] === "albums") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await client.getAlbum(route[1], arl));
        return;
      }

      if (route.length === 2 && route[0] === "playlists") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await client.getPlaylist(route[1], arl));
        return;
      }

      if (route.length === 2 && route[0] === "artists") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await client.getArtist(route[1], arl));
        return;
      }

      if (route.length === 2 && route[0] === "related") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await client.getRelated(route[1], arl));
        return;
      }

      if (route.length === 2 && route[0] === "lyrics") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await client.getLyrics(route[1], arl));
        return;
      }

      if (route.length === 3 && route[0] === "radio") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(
          response,
          200,
          await client.getRadio(route[1], route[2], pageFrom(url.searchParams), arl),
        );
        return;
      }

      if (route.length === 2 && route[0] === "user") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        const page = pageFrom(url.searchParams);
        if (route[1] === "playlists") {
          sendJson(response, 200, await client.listUserPlaylists(page, arl));
          return;
        }
        if (route[1] === "likes") {
          sendJson(response, 200, await client.getLikes(page, arl));
          return;
        }
        if (route[1] === "subscriptions") {
          sendJson(response, 200, await client.getSubscriptions(page, arl));
          return;
        }
      }

      if (route.length === 2 && route[0] === "auth" && route[1] === "status") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        const pending = browserStatus();
        if (pending) return sendJson(response, 200, pending);
        sendJson(response, 200, await client.authStatus(arl));
        return;
      }

      if (route.length === 2 && route[0] === "auth" && route[1] === "device") {
        if (method !== "POST") return methodNotAllowed(response, "POST");
        await readJsonBody(request);
        if (browserLogin?.state === "pending") {
          sendJson(response, 200, browserStatus());
          return;
        }
        if (browserLogin?.state === "failed") browserLogin = null;
        const current = await client.authStatus(arl);
        if (current.authenticated) {
          sendJson(response, 200, current);
          return;
        }
        await startBrowserLogin();
        sendJson(response, 200, browserStatus());
        return;
      }

      if (route.length === 2 && route[0] === "auth" && route[1] === "logout") {
        if (method !== "POST") return methodNotAllowed(response, "POST");
        await readJsonBody(request);
        sendJson(response, 200, {
          authenticated: false,
          libraryImportAvailable: false,
          method: "cookies",
          state: "failed",
          error: "Borra el ARL en Configurar (o en DEEZER_ARL/config.json) para cerrar sesión.",
        });
        return;
      }

      if (route.length === 2 && route[0] === "audio") {
        if (method !== "GET" && method !== "HEAD") {
          return methodNotAllowed(response, "GET, HEAD");
        }
        const record = registry.get(route[1], bearerToken(request) || "");
        if (!record) {
          sendError(response, 401, "invalid_stream", "El enlace de audio no es válido o caducó");
          return;
        }
        try {
          await registry.serve(request, response, record);
        } catch (error) {
          if (!response.headersSent) {
            sendError(
              response,
              error.statusCode || 502,
              "audio_proxy_error",
              "No se pudo reproducir el audio de Deezer",
            );
          } else {
            response.destroy();
          }
        }
        return;
      }

      sendError(response, 404, "not_found", "Ruta no encontrada");
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (error instanceof DeezerError) {
        sendError(response, error.status, error.code, error.message);
        return;
      }
      sendError(
        response,
        Number.isInteger(error?.statusCode) ? error.statusCode : 500,
        "internal_error",
        "No se pudo completar la operación en el plugin de Deezer",
      );
    }
  });
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
}

if (isEntryPoint()) {
  const origin = DEFAULT_ORIGIN;
  const dataDir = ensureDataDir(pluginDataDir());
  const sidecarToken = loadOrCreateSidecarToken(dataDir, origin);
  const server = createPluginServer({ origin, dataDir, sidecarToken });
  const port = new URL(origin).port;
  server.on("error", (error) => {
    console.error(`No se pudo iniciar el plugin Deezer: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(Number(port), "127.0.0.1", () => {
    console.log(`Plugin Deezer escuchando en ${origin}`);
  });
  const stop = () => server.close(() => process.exit(0));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
