import { createHash } from "node:crypto";
import {
  mapAlbum,
  mapArtist,
  mapGwTrack,
  mapLrcFromSync,
  mapPlaylist,
  mapSearchItems,
  mapTrack,
  remoteId,
} from "./mapping.mjs";

const API_BASE = "https://api.deezer.com";
const WEB_BASE = "https://www.deezer.com";
const MEDIA_URL = "https://media.deezer.com/v1/get_url";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const PAGE_SIZE = 25;
const TRACK_PAGE_SIZE = 100;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
const SESSION_TTL_MS = 5 * 60 * 1000;
const STREAM_SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_SESSIONS = 16;

export class DeezerError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "DeezerError";
    this.status = status;
    this.code = code;
  }
}

function invalidArgument(message) {
  return new DeezerError(400, "invalid_argument", message);
}

function authRequired(message = "Configura un ARL válido para usar el audio.") {
  return new DeezerError(401, "auth_required", message);
}

function requireRemoteId(value, kind = "recurso") {
  const id = remoteId(value);
  if (!id) throw invalidArgument(`El identificador de ${kind} no es válido`);
  return id;
}

function normalizePage(value) {
  const page = Number(value ?? 0);
  if (!Number.isSafeInteger(page) || page < 0 || page > 100_000) {
    throw invalidArgument("La página debe ser un entero no negativo");
  }
  return page;
}

function normalizeArl(value) {
  const arl = String(value || "").trim();
  if (!arl) return null;
  if (
    arl.length < 32 ||
    arl.length > 1024 ||
    /[\s\0-\x1f\x7f]/.test(arl)
  ) {
    throw authRequired("El ARL configurado no tiene un formato válido.");
  }
  return arl;
}

function sessionKey(arl) {
  return arl
    ? createHash("sha256").update(arl).digest("hex")
    : "anonymous";
}

function allowedProviderUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new DeezerError(502, "invalid_upstream", "Deezer devolvió una URL inválida");
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new DeezerError(502, "invalid_upstream", "Deezer devolvió una URL no segura");
  }
  const host = url.hostname.toLowerCase();
  const allowed =
    host === "api.deezer.com" ||
    host === "www.deezer.com" ||
    host === "media.deezer.com" ||
    host === "cdn-images.deezer.com" ||
    host.endsWith(".deezer.com") ||
    host.endsWith(".dzcdn.net");
  if (!allowed) {
    throw new DeezerError(502, "invalid_upstream", "Deezer devolvió un dominio no permitido");
  }
  return url;
}

async function readLimitedJson(response, maxBytes = MAX_JSON_BYTES) {
  const rawLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(rawLength) && rawLength > maxBytes) {
    await response.body?.cancel();
    throw new DeezerError(502, "response_too_large", "La respuesta de Deezer es demasiado grande");
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new DeezerError(502, "response_too_large", "La respuesta de Deezer es demasiado grande");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new DeezerError(502, "invalid_json", "Deezer devolvió una respuesta no válida");
  }
}

function mergeCookies(headers, jar) {
  const combined = headers.get("set-cookie");
  const values = typeof headers.getSetCookie === "function"
    ? headers.getSetCookie()
    : combined
      ? combined.split(/,(?=\s*[^;,]+=)/)
      : [];
  for (const cookie of values) {
    const first = String(cookie).split(";", 1)[0];
    const separator = first.indexOf("=");
    if (separator <= 0) continue;
    const name = first.slice(0, separator).trim();
    const value = first.slice(separator + 1).trim();
    if (!name) continue;
    if (/max-age=0\b/i.test(cookie)) {
      jar.delete(name);
    } else {
      jar.set(name, value);
    }
  }
}

function cookieHeader(session) {
  return [...session.cookies]
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

function streamFormatInfo(format) {
  if (format === "FLAC") {
    return { mime: "audio/flac", bitrate: 1411 };
  }
  if (format === "MP3_320") {
    return { mime: "audio/mpeg", bitrate: 320 };
  }
  return { mime: "audio/mpeg", bitrate: 128 };
}

export class DeezerClient {
  constructor(options = {}) {
    this.fetch = options.fetch || globalThis.fetch;
    this.now = options.now || Date.now;
    this.sessions = new Map();
  }

  async requestJson(url, init = {}, maxBytes = MAX_JSON_BYTES) {
    allowedProviderUrl(url);
    const response = await this.fetch(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) {
        throw new DeezerError(502, "invalid_redirect", "Redirección de Deezer sin destino");
      }
      const target = new URL(location, url).toString();
      return this.requestJson(target, init, maxBytes);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new DeezerError(
        502,
        "upstream_error",
        `Deezer respondió HTTP ${response.status}`,
      );
    }
    return readLimitedJson(response, maxBytes);
  }

  async publicApi(pathOrUrl, params = {}) {
    const url = new URL(pathOrUrl, `${API_BASE}/`);
    if (url.origin !== API_BASE) {
      throw new DeezerError(502, "invalid_upstream", "URL de catálogo fuera de Deezer");
    }
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value));
      }
    }
    const body = await this.requestJson(url.toString(), {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    });
    if (body?.error) {
      throw new DeezerError(
        502,
        "deezer_api_error",
        String(body.error.message || "Error de la API pública de Deezer"),
      );
    }
    return body;
  }

  async getSession(arlValue) {
    let arl;
    try {
      arl = normalizeArl(arlValue);
    } catch (error) {
      if (error instanceof DeezerError) throw error;
      throw authRequired();
    }
    const key = sessionKey(arl);
    const existing = this.sessions.get(key);
    if (existing?.expiresAt > this.now()) return existing;
    if (existing?.pending) return existing.pending;

    if (this.sessions.size >= MAX_SESSIONS) {
      const oldest = [...this.sessions.entries()]
        .sort((a, b) => a[1].touchedAt - b[1].touchedAt)[0];
      if (oldest && oldest[0] !== key) this.sessions.delete(oldest[0]);
    }

    const session = existing || {
      key,
      arl,
      cookies: new Map([["comeback", "1"]]),
      apiToken: null,
      userData: null,
      authenticated: false,
      userId: "",
      lovedTracksId: "",
      licenseToken: "",
      canLossless: false,
      canHq: false,
      expiresAt: 0,
      touchedAt: this.now(),
      pending: null,
    };
    if (arl) session.cookies.set("arl", arl);
    this.sessions.set(key, session);
    session.pending = this.refreshSession(session).finally(() => {
      session.pending = null;
    });
    return session.pending;
  }

  async refreshSession(session) {
    const url = new URL("/ajax/gw-light.php", WEB_BASE);
    url.searchParams.set("method", "deezer.getUserData");
    url.searchParams.set("input", "3");
    url.searchParams.set("api_version", "1.0");
    url.searchParams.set("api_token", "null");
    const response = await this.fetch(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
        Origin: WEB_BASE,
        Referer: `${WEB_BASE}/`,
        "X-Requested-With": "XMLHttpRequest",
        Cookie: cookieHeader(session),
      },
      body: "{}",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new DeezerError(502, "upstream_error", "No se pudo iniciar la sesión de Deezer");
    }
    mergeCookies(response.headers, session.cookies);
    const body = await readLimitedJson(response);
    if (!body?.results || (body.error && Object.keys(body.error).length > 0)) {
      throw new DeezerError(502, "upstream_error", "Deezer no devolvió una sesión válida");
    }

    const result = body.results;
    const user = result.USER || {};
    const options = user.OPTIONS || {};
    const quality = options.web_sound_quality || {};
    session.apiToken = String(result.checkForm || "");
    session.userData = result;
    session.authenticated = Number(user.USER_ID || 0) > 0;
    session.userId = String(user.USER_ID || "");
    session.lovedTracksId = String(user.LOVEDTRACKS_ID || "");
    session.licenseToken = String(options.license_token || "");
    session.canLossless =
      options.web_lossless === true ||
      options.mobile_lossless === true ||
      quality.lossless === true;
    session.canHq =
      options.web_hq === true ||
      options.mobile_hq === true ||
      quality.high === true;
    session.expiresAt = this.now() + SESSION_TTL_MS;
    session.touchedAt = this.now();
    return session;
  }

  async gwCallWithSession(session, method, args = {}, retry = true) {
    if (!session.apiToken) {
      await this.refreshSession(session);
    }
    const url = new URL("/ajax/gw-light.php", WEB_BASE);
    url.searchParams.set("api_version", "1.0");
    url.searchParams.set("api_token", session.apiToken);
    url.searchParams.set("input", "3");
    url.searchParams.set("method", method);
    const response = await this.fetch(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
        Origin: WEB_BASE,
        Referer: `${WEB_BASE}/`,
        "X-Requested-With": "XMLHttpRequest",
        Cookie: cookieHeader(session),
      },
      body: JSON.stringify(args),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new DeezerError(502, "upstream_error", "Deezer rechazó la operación");
    }
    mergeCookies(response.headers, session.cookies);
    const body = await readLimitedJson(response);
    session.touchedAt = this.now();

    const error = body?.error;
    const errorText = error ? JSON.stringify(error) : "";
    if (
      retry &&
      (errorText.includes("invalid api token") ||
        errorText.includes("VALID_TOKEN_REQUIRED") ||
        errorText.includes("Invalid CSRF token"))
    ) {
      session.expiresAt = 0;
      await this.refreshSession(session);
      return this.gwCallWithSession(session, method, args, false);
    }
    if (retry && body?.payload?.FALLBACK && typeof body.payload.FALLBACK === "object") {
      return this.gwCallWithSession(
        session,
        method,
        { ...args, ...body.payload.FALLBACK },
        false,
      );
    }
    if (error && typeof error === "object" && Object.keys(error).length > 0) {
      if (method === "song.getLyrics" && error.DATA_ERROR) return null;
      throw new DeezerError(502, "upstream_error", "Deezer rechazó la operación");
    }
    return body?.results ?? null;
  }

  async gwCall(arl, method, args = {}) {
    const session = await this.getSession(arl);
    return this.gwCallWithSession(session, method, args);
  }

  async requireAuthenticatedSession(arl) {
    const session = await this.getSession(arl);
    if (!session.authenticated || !session.licenseToken) {
      throw authRequired();
    }
    return session;
  }

  async authStatus(arlValue) {
    let arl;
    try {
      arl = normalizeArl(arlValue);
    } catch {
      return {
        authenticated: false,
        libraryImportAvailable: false,
        method: "cookies",
        state: "failed",
        error: "El ARL configurado no tiene un formato válido.",
      };
    }
    try {
      const session = await this.getSession(arl);
      if (session.authenticated) {
        return {
          authenticated: true,
          libraryImportAvailable: true,
          method: "cookies",
          state: "connected",
        };
      }
      return {
        authenticated: false,
        libraryImportAvailable: false,
        method: "cookies",
        state: "failed",
        error: arl
          ? "Deezer no aceptó el ARL. Vuelve a copiar la cookie arl de tu sesión web."
          : "Reproducir exige una cuenta Deezer: gratis para MP3 128; plan con HQ para MP3 320 y lossless/Premium para FLAC. Pega tu cookie arl en Configurar, DEEZER_ARL o config.json.",
      };
    } catch {
      return {
        authenticated: false,
        libraryImportAvailable: false,
        method: "cookies",
        state: "failed",
        error: "No se pudo comprobar la sesión de Deezer.",
      };
    }
  }

  async canLosslessFor(arl) {
    try {
      const session = await this.getSession(arl);
      return session.authenticated && session.canLossless;
    } catch {
      return false;
    }
  }

  async search(queryValue, kindValue, pageValue, arl) {
    const query = String(queryValue || "").trim();
    if (!query) throw invalidArgument("La consulta no puede estar vacía");
    if (query.length > 256) throw invalidArgument("La consulta es demasiado larga");
    const kind = String(kindValue || "all").toLowerCase();
    if (!["all", "track", "album", "artist", "playlist"].includes(kind)) {
      throw invalidArgument("El tipo de búsqueda no es válido");
    }
    const page = normalizePage(pageValue);
    const index = page * PAGE_SIZE;
    const lossless = await this.canLosslessFor(arl);
    const kinds = kind === "all"
      ? ["track", "album", "artist", "playlist"]
      : [kind];

    const responses = await Promise.allSettled(
      kinds.map((itemKind) =>
        this.publicApi(`/search/${itemKind}`, {
          q: query,
          limit: PAGE_SIZE,
          index,
        }),
      ),
    );
    const items = [];
    let nextPage = null;
    let succeeded = 0;
    let lastError = null;
    for (let kindIndex = 0; kindIndex < responses.length; kindIndex += 1) {
      const result = responses[kindIndex];
      if (result.status === "rejected") {
        lastError = result.reason;
        continue;
      }
      succeeded += 1;
      items.push(
        ...mapSearchItems(result.value.data, kinds[kindIndex], { lossless }),
      );
      if (Number(result.value.total || 0) > index + PAGE_SIZE) {
        nextPage = page + 1;
      }
    }
    if (succeeded === 0) throw lastError || new DeezerError(502, "upstream_error", "Deezer no respondió");
    const response = { items };
    if (nextPage) response.nextPage = nextPage;
    return response;
  }

  async getHome(arl) {
    const chart = await this.publicApi("/chart", { limit: 20 });
    const lossless = await this.canLosslessFor(arl);
    const shelves = [
      {
        id: "trending-tracks",
        title: "Tendencias",
        subtitle: "Lo más escuchado en Deezer",
        items: mapSearchItems(chart.tracks?.data, "track", { lossless }),
      },
      {
        id: "trending-albums",
        title: "Álbumes destacados",
        items: mapSearchItems(chart.albums?.data, "album"),
      },
      {
        id: "trending-artists",
        title: "Artistas populares",
        items: mapSearchItems(chart.artists?.data, "artist"),
      },
      {
        id: "trending-playlists",
        title: "Listas populares",
        items: mapSearchItems(chart.playlists?.data, "playlist"),
      },
    ];
    return { shelves: shelves.filter((shelf) => shelf.items.length > 0) };
  }

  async fetchAllPages(firstPath, maxPages, maxItems) {
    const items = [];
    let next = firstPath;
    let pages = 0;
    let incomplete = false;
    while (next && pages < maxPages && items.length < maxItems) {
      const page = await this.publicApi(next);
      items.push(...(Array.isArray(page.data) ? page.data : []));
      pages += 1;
      next = page.next || null;
    }
    if (next && (pages >= maxPages || items.length >= maxItems)) {
      incomplete = true;
    }
    return { items: items.slice(0, maxItems), incomplete };
  }

  async getAlbum(remoteIdValue, arl) {
    const id = requireRemoteId(remoteIdValue, "álbum");
    const album = await this.publicApi(`/album/${id}`);
    const lossless = await this.canLosslessFor(arl);
    let tracks;
    try {
      const result = await this.fetchAllPages(
        `/album/${id}/tracks?limit=${TRACK_PAGE_SIZE}`,
        10,
        1000,
      );
      tracks = result.items
        .map((track) => mapTrack(track, { album, lossless }))
        .filter(Boolean);
    } catch {
      tracks = (album.tracks?.data || [])
        .map((track) => mapTrack(track, { album, lossless }))
        .filter(Boolean);
    }
    return { album: mapAlbum(album), tracks };
  }

  async getPlaylist(remoteIdValue, arl) {
    const id = requireRemoteId(remoteIdValue, "lista");
    try {
      const playlist = await this.publicApi(`/playlist/${id}`);
      const lossless = await this.canLosslessFor(arl);
      let tracks = [];
      let incomplete = false;
      try {
        const result = await this.fetchAllPages(
          `/playlist/${id}/tracks?limit=${TRACK_PAGE_SIZE}`,
          20,
          2000,
        );
        tracks = result.items
          .map((track) => mapTrack(track, { lossless }))
          .filter(Boolean);
        incomplete = result.incomplete;
      } catch {
        tracks = (playlist.tracks?.data || [])
          .map((track) => mapTrack(track, { lossless }))
          .filter(Boolean);
        incomplete = true;
      }
      return { playlist: mapPlaylist(playlist), tracks, incomplete };
    } catch (error) {
      if (!arl) throw error;
      let session;
      try {
        session = await this.requireAuthenticatedSession(arl);
      } catch {
        throw error;
      }
      const metadata = await this.gwCallWithSession(
        session,
        "deezer.pagePlaylist",
        { PLAYLIST_ID: id, lang: "en", header: true, tab: 0 },
      );
      const songs = await this.gwCallWithSession(
        session,
        "playlist.getSongs",
        { PLAYLIST_ID: id, nb: -1 },
      );
      const rawTracks = Array.isArray(songs?.data) ? songs.data : [];
      const playlist = { ...(metadata?.DATA || {}), id };
      return {
        playlist: mapPlaylist(playlist),
        tracks: rawTracks
          .slice(0, 2000)
          .map((track) => mapGwTrack(track, { lossless: session.canLossless }))
          .filter(Boolean),
        incomplete: rawTracks.length > 2000,
      };
    }
  }

  async getArtist(remoteIdValue, arl) {
    const id = requireRemoteId(remoteIdValue, "artista");
    const [artistResult, topResult, albumsResult, relatedResult] =
      await Promise.allSettled([
        this.publicApi(`/artist/${id}`),
        this.publicApi(`/artist/${id}/top`, { limit: 100 }),
        this.publicApi(`/artist/${id}/albums`, { limit: 100 }),
        this.publicApi(`/artist/${id}/related`, { limit: 50 }),
      ]);
    if (artistResult.status === "rejected") throw artistResult.reason;
    const lossless = await this.canLosslessFor(arl);
    return {
      artist: mapArtist(artistResult.value),
      description: artistResult.value?.description || undefined,
      tracks:
        topResult.status === "fulfilled"
          ? mapSearchItems(topResult.value.data, "track", { lossless })
          : [],
      albums:
        albumsResult.status === "fulfilled"
          ? mapSearchItems(albumsResult.value.data, "album")
          : [],
      playlists: [],
      similarArtists:
        relatedResult.status === "fulfilled"
          ? mapSearchItems(relatedResult.value.data, "artist")
          : [],
      radioId: id,
    };
  }

  async getRadio(kindValue, remoteIdValue, pageValue, arl) {
    const kind = String(kindValue || "").toLowerCase();
    if (!["track", "artist", "playlist"].includes(kind)) {
      throw invalidArgument("La radio sólo admite track, artist o playlist");
    }
    const id = requireRemoteId(remoteIdValue, "radio");
    const page = normalizePage(pageValue);
    const limit = 25;
    const index = page * limit;
    let artistId = id;

    if (kind === "track") {
      const track = await this.publicApi(`/track/${id}`);
      artistId = remoteId(track.artist?.id);
    } else if (kind === "playlist") {
      const playlistTracks = await this.publicApi(`/playlist/${id}/tracks`, {
        limit: 1,
        index: 0,
      });
      artistId = remoteId(playlistTracks.data?.[0]?.artist?.id);
    }
    if (!artistId) return { tracks: [] };

    const data = await this.publicApi(`/artist/${artistId}/radio`, {
      limit,
      index,
    });
    const lossless = await this.canLosslessFor(arl);
    const response = {
      tracks: mapSearchItems(data.data, "track", { lossless }),
    };
    if (data.next || response.tracks.length === limit) response.nextPage = page + 1;
    return response;
  }

  async getRelated(remoteIdValue, arl) {
    const id = requireRemoteId(remoteIdValue, "pista");
    const track = await this.publicApi(`/track/${id}`);
    const artistId = remoteId(track.artist?.id);
    if (!artistId) {
      return { tracks: [], otherVersions: [], albums: [], artists: [], playlists: [] };
    }
    const [topResult, albumsResult, relatedResult] = await Promise.allSettled([
      this.publicApi(`/artist/${artistId}/top`, { limit: 50 }),
      this.publicApi(`/artist/${artistId}/albums`, { limit: 25 }),
      this.publicApi(`/artist/${artistId}/related`, { limit: 50 }),
    ]);
    const lossless = await this.canLosslessFor(arl);
    return {
      tracks:
        topResult.status === "fulfilled"
          ? mapSearchItems(topResult.value.data, "track", { lossless })
          : [],
      otherVersions: [],
      albums:
        albumsResult.status === "fulfilled"
          ? mapSearchItems(albumsResult.value.data, "album")
          : [],
      artists:
        relatedResult.status === "fulfilled"
          ? mapSearchItems(relatedResult.value.data, "artist")
          : [],
      playlists: [],
    };
  }

  async getLyrics(remoteIdValue, arl) {
    const id = requireRemoteId(remoteIdValue, "pista");
    const result = await this.gwCall(arl, "song.getLyrics", { SNG_ID: id });
    if (!result) return { remoteId: id, body: "", lrc: null };
    const lrc = mapLrcFromSync(result.LYRICS_SYNC_JSON);
    return {
      remoteId: id,
      body: String(result.LYRICS_TEXT || "").trim(),
      lrc,
      footer:
        typeof result.LYRICS_COPYRIGHTS === "string"
          ? result.LYRICS_COPYRIGHTS
          : undefined,
    };
  }

  async listUserPlaylists(pageValue, arl) {
    const page = normalizePage(pageValue);
    const session = await this.requireAuthenticatedSession(arl);
    const limit = 25;
    const start = page * limit;
    const result = await this.gwCallWithSession(
      session,
      "deezer.pageProfile",
      { USER_ID: session.userId, tab: "playlists", nb: -1 },
    );
    const data = result?.TAB?.playlists?.data || [];
    const response = {
      playlists: data
        .slice(start, start + limit)
        .map(mapPlaylist)
        .filter(Boolean),
    };
    if (data.length > start + limit) response.nextPage = page + 1;
    return response;
  }

  async getLikes(pageValue, arl) {
    const page = normalizePage(pageValue);
    const session = await this.requireAuthenticatedSession(arl);
    const limit = 25;
    const start = page * limit;
    const idsResult = await this.gwCallWithSession(
      session,
      "song.getFavoriteIds",
      { nb: limit, start },
    );
    const favoriteEntries = Array.isArray(idsResult?.data) ? idsResult.data : [];
    const ids = favoriteEntries.map((entry) => entry.SNG_ID).filter(Boolean);
    if (ids.length === 0) return { tracks: [] };
    const tracksResult = await this.gwCallWithSession(
      session,
      "song.getListData",
      { SNG_IDS: ids },
    );
    const lossless = session.canLossless;
    const response = {
      tracks: (tracksResult?.data || [])
        .map((track) => mapGwTrack(track, { lossless }))
        .filter(Boolean),
    };
    if (favoriteEntries.length === limit) response.nextPage = page + 1;
    return response;
  }

  async getSubscriptions(pageValue, arl) {
    const page = normalizePage(pageValue);
    const session = await this.requireAuthenticatedSession(arl);
    const limit = 25;
    const start = page * limit;
    const result = await this.gwCallWithSession(
      session,
      "deezer.pageProfile",
      { USER_ID: session.userId, tab: "artists", nb: -1 },
    );
    const data = result?.TAB?.artists?.data || [];
    const response = {
      artists: data
        .slice(start, start + limit)
        .map(mapArtist)
        .filter(Boolean),
      tracks: [],
    };
    if (data.length > start + limit) response.nextPage = page + 1;
    return response;
  }

  async requestStreamUrl(session, trackToken, format) {
    const body = await this.requestJson(
      MEDIA_URL,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": USER_AGENT,
          Cookie: cookieHeader(session),
        },
        body: JSON.stringify({
          license_token: session.licenseToken,
          media: [
            {
              type: "FULL",
              formats: [{ cipher: "BF_CBC_STRIPE", format }],
            },
          ],
          track_tokens: [trackToken],
        }),
      },
      1 * 1024 * 1024,
    ).catch((error) => {
      if (error instanceof DeezerError && error.code === "upstream_error") return null;
      throw error;
    });
    if (!body) return null;
    const item = body?.data?.[0];
    const source = item?.media?.[0]?.sources?.[0]?.url;
    if (!source || item?.errors?.length) return null;
    allowedProviderUrl(source);
    return source;
  }

  async resolveTrack(remoteIdValue, quality, arl) {
    const id = requireRemoteId(remoteIdValue, "pista");
    const session = await this.requireAuthenticatedSession(arl);
    const track = await this.gwCallWithSession(session, "song.getData", {
      SNG_ID: id,
    });
    if (!track?.TRACK_TOKEN) {
      throw new DeezerError(404, "not_available", "La pista no está disponible en Deezer");
    }

    const wantLossless = String(quality || "").toLowerCase() === "lossless";
    let formats;
    if (wantLossless && session.canLossless) {
      formats = ["FLAC", "MP3_320", "MP3_128"];
    } else if (session.canHq) {
      formats = ["MP3_320", "MP3_128"];
    } else {
      formats = ["MP3_128"];
    }

    const candidates = [{ token: track.TRACK_TOKEN, id }];
    const fallback = track.FALLBACK;
    if (fallback?.SNG_ID) {
      let fallbackToken = fallback.TRACK_TOKEN;
      if (!fallbackToken) {
        try {
          const fallbackTrack = await this.gwCallWithSession(
            session,
            "song.getData",
            { SNG_ID: String(fallback.SNG_ID) },
          );
          fallbackToken = fallbackTrack?.TRACK_TOKEN;
        } catch {
          fallbackToken = null;
        }
      }
      if (fallbackToken) {
        candidates.push({
          token: fallbackToken,
          id: String(fallback.SNG_ID),
        });
      }
    }

    for (const candidate of candidates) {
      for (const format of formats) {
        const url = await this.requestStreamUrl(session, candidate.token, format);
        if (url) {
          return {
            id: candidate.id,
            upstreamUrl: url,
            format,
            encrypted: true,
            ...streamFormatInfo(format),
            expiresAt: new Date(this.now() + STREAM_SESSION_TTL_MS).toISOString(),
          };
        }
      }
    }
    throw new DeezerError(404, "not_available", "Deezer no ofreció una fuente para esta pista");
  }
}
