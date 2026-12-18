import { randomBytes, timingSafeEqual } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  alignStripeRange,
  createStripeDecryptTransform,
  stripeConstants,
} from "./crypto.mjs";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const STREAM_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_STREAMS = 256;
const HEADER_TIMEOUT_MS = 20_000;
const EMPTY = Buffer.alloc(0);

function allowedAudioUrl(raw, allowLocalAudio = false) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("URL de audio inválida");
  }
  const local =
    allowLocalAudio &&
    url.protocol === "http:" &&
    url.hostname === "127.0.0.1";
  if ((!local && url.protocol !== "https:") || url.username || url.password) {
    throw new Error("URL de audio no segura");
  }
  const host = url.hostname.toLowerCase();
  if (
    !local &&
    !host.endsWith(".dzcdn.net") &&
    !host.endsWith(".deezer.com")
  ) {
    throw new Error("Dominio de audio no permitido");
  }
  return url.toString();
}

function seekSecret(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string") return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function parseContentRange(value) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(String(value || "").trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start ||
    total <= end
  ) {
    return null;
  }
  return { start, end, total };
}

function parseRangeHeader(value) {
  if (value === undefined) return null;
  const raw = String(value).trim();
  if (!raw || raw.includes(",")) {
    const error = new Error("Rango no admitido");
    error.statusCode = 416;
    throw error;
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(raw);
  if (!match || (!match[1] && !match[2])) {
    const error = new Error("Rango no válido");
    error.statusCode = 416;
    throw error;
  }
  if (!match[1]) {
    const length = Number(match[2]);
    if (!Number.isSafeInteger(length) || length <= 0) {
      const error = new Error("Rango sufijo no válido");
      error.statusCode = 416;
      throw error;
    }
    return { kind: "suffix", length };
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : null;
  if (
    !Number.isSafeInteger(start) ||
    (end !== null && (!Number.isSafeInteger(end) || end < start))
  ) {
    const error = new Error("Rango no válido");
    error.statusCode = 416;
    throw error;
  }
  return { kind: "bounded", start, end };
}

class SkipTransform extends Transform {
  constructor(skip) {
    super();
    this.skip = skip;
  }

  _transform(chunk, _encoding, callback) {
    if (this.skip > 0) {
      if (chunk.length <= this.skip) {
        this.skip -= chunk.length;
        callback();
        return;
      }
      chunk = chunk.subarray(this.skip);
      this.skip = 0;
    }
    this.push(chunk);
    callback();
  }
}

class SliceTransform extends Transform {
  constructor(skip, take) {
    super();
    this.skip = skip;
    this.take = take;
  }

  _transform(chunk, _encoding, callback) {
    if (this.skip > 0) {
      if (chunk.length <= this.skip) {
        this.skip -= chunk.length;
        callback();
        return;
      }
      chunk = chunk.subarray(this.skip);
      this.skip = 0;
    }
    if (this.take > 0 && chunk.length > 0) {
      const output = chunk.subarray(0, Math.min(this.take, chunk.length));
      this.take -= output.length;
      this.push(output);
    }
    callback();
  }
}

export class StreamRegistry {
  constructor(options) {
    this.client = options.client;
    this.origin = options.origin;
    this.fetch = options.fetch || globalThis.fetch;
    this.allowLocalAudio = options.allowLocalAudio === true;
    this.now = options.now || Date.now;
    this.ttlMs = options.ttlMs || STREAM_TTL_MS;
    this.maxEntries = options.maxEntries || MAX_STREAMS;
    this.records = new Map();
  }

  prune() {
    const now = this.now();
    for (const [id, record] of this.records) {
      if (record.expiresAt <= now) this.records.delete(id);
    }
    while (this.records.size >= this.maxEntries) {
      const oldest = this.records.keys().next().value;
      if (oldest === undefined) break;
      this.records.delete(oldest);
    }
  }

  async resolve(remoteId, quality, arl) {
    const resolved = await this.client.resolveTrack(remoteId, quality, arl);
    this.prune();
    const streamId = randomBytes(18).toString("hex");
    const secret = randomBytes(24).toString("hex");
    const record = {
      streamId,
      secret,
      remoteId: String(remoteId),
      trackId: resolved.id || String(remoteId),
      quality: quality || null,
      arl,
      ...resolved,
      createdAt: this.now(),
      expiresAt: this.now() + this.ttlMs,
    };
    this.records.set(streamId, record);
    return {
      url: `${this.origin}/v1/audio/${streamId}`,
      headers: { Authorization: `Bearer ${secret}` },
      mime: record.mime,
      bitrate: record.bitrate,
      expiresAt: record.expiresAt ? new Date(record.expiresAt).toISOString() : undefined,
    };
  }

  get(id, secret) {
    const record = this.records.get(id);
    if (!record) return null;
    if (record.expiresAt <= this.now()) {
      this.records.delete(id);
      return null;
    }
    return seekSecret(secret, record.secret) ? record : null;
  }

  async refresh(record) {
    const refreshed = await this.client.resolveTrack(
      record.remoteId,
      record.quality,
      record.arl,
    );
    const changed = refreshed.upstreamUrl !== record.upstreamUrl;
    Object.assign(record, refreshed);
    record.expiresAt = this.now() + this.ttlMs;
    return changed;
  }

  async fetchUpstream(record, rangeHeader) {
    let url = allowedAudioUrl(record.upstreamUrl, this.allowLocalAudio);
    for (let redirects = 0; redirects < 4; redirects += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), HEADER_TIMEOUT_MS);
      let response;
      try {
        response = await this.fetch(url, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            "User-Agent": USER_AGENT,
            "Accept-Encoding": "identity",
            ...(rangeHeader ? { Range: rangeHeader } : {}),
          },
        });
      } finally {
        clearTimeout(timer);
      }
      if (![301, 302, 303, 307, 308].includes(response.status)) {
        return response;
      }
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location) throw new Error("Redirección de audio sin destino");
      url = allowedAudioUrl(
        new URL(location, url).toString(),
        this.allowLocalAudio,
      );
    }
    throw new Error("Demasiadas redirecciones de audio");
  }

  async fetchPlayable(record, rangeHeader) {
    let response = await this.fetchUpstream(record, rangeHeader);
    if ([401, 403, 410].includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      const changed = await this.refresh(record);
      if (changed) {
        response = await this.fetchUpstream(record, rangeHeader);
      }
    }
    return response;
  }

  async serve(request, response, record) {
    await this.serveInner(request, response, record);
  }

  async serveInner(request, response, record) {
    let requested;
    try {
      requested = parseRangeHeader(request.headers.range);
    } catch (error) {
      response.writeHead(error.statusCode || 416, {
        "Content-Type": "text/plain; charset=utf-8",
        "Accept-Ranges": "bytes",
      });
      response.end(error.message);
      return;
    }

    if (request.method === "HEAD") {
      const probe = await this.fetchPlayable(record, "bytes=0-0");
      if (![200, 206].includes(probe.status)) {
        await probe.body?.cancel().catch(() => {});
        response.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Deezer no devolvió el audio");
        return;
      }
      const parsed = parseContentRange(probe.headers.get("content-range"));
      const total =
        parsed?.total ||
        Number(probe.headers.get("content-length")) ||
        0;
      await probe.body?.cancel().catch(() => {});
      if (!Number.isSafeInteger(total) || total <= 0) {
        response.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Deezer no informó el tamaño del audio");
        return;
      }
      response.writeHead(200, {
        "Content-Type": record.mime || "application/octet-stream",
        "Content-Length": String(total),
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
      });
      response.end();
      return;
    }

    let upstream;
    let upstreamStart = 0;
    let total = 0;
    let start = 0;
    let end = 0;
    let alignedStart = 0;

    if (requested?.kind === "suffix") {
      const probe = await this.fetchPlayable(record, "bytes=0-0");
      if (![200, 206].includes(probe.status)) {
        await probe.body?.cancel().catch(() => {});
        response.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Deezer no devolvió el audio");
        return;
      }
      const parsed = parseContentRange(probe.headers.get("content-range"));
      total = parsed?.total || Number(probe.headers.get("content-length")) || 0;
      await probe.body?.cancel().catch(() => {});
      if (!Number.isSafeInteger(total) || total <= 0) {
        response.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Deezer no informó el tamaño del audio");
        return;
      }
      start = Math.max(0, total - requested.length);
      end = total - 1;
      const aligned = alignStripeRange(start, end, total);
      alignedStart = aligned.alignedStart;
      upstream = await this.fetchPlayable(
        record,
        `bytes=${alignedStart}-${aligned.alignedEnd}`,
      );
    } else if (requested?.kind === "bounded") {
      start = requested.start;
      alignedStart = Math.floor(start / stripeConstants.stripeBytes) *
        stripeConstants.stripeBytes;
      const alignedEnd = requested.end === null
        ? null
        : Math.ceil((requested.end + 1) / stripeConstants.stripeBytes) *
            stripeConstants.stripeBytes - 1;
      const range = alignedEnd === null
        ? `bytes=${alignedStart}-`
        : `bytes=${alignedStart}-${alignedEnd}`;
      upstream = await this.fetchPlayable(record, range);
    } else {
      upstream = await this.fetchPlayable(record, null);
    }

    if (![200, 206].includes(upstream.status)) {
      await upstream.body?.cancel().catch(() => {});
      response.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Deezer no devolvió el audio");
      return;
    }

    const contentRange = parseContentRange(upstream.headers.get("content-range"));
    if (upstream.status === 206) {
      if (!contentRange) {
        await upstream.body?.cancel().catch(() => {});
        response.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Deezer devolvió un rango inválido");
        return;
      }
      total = contentRange.total;
      upstreamStart = contentRange.start;
      if (upstreamStart > alignedStart) {
        await upstream.body?.cancel().catch(() => {});
        response.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Deezer devolvió un rango incompleto");
        return;
      }
    } else {
      total = Number(upstream.headers.get("content-length")) || 0;
      upstreamStart = 0;
    }
    if (!Number.isSafeInteger(total) || total <= 0) {
      await upstream.body?.cancel().catch(() => {});
      response.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Deezer no informó el tamaño del audio");
      return;
    }

    if (requested) {
      if (requested.kind === "bounded" && start >= total) {
        await upstream.body?.cancel().catch(() => {});
        response.writeHead(416, { "Content-Range": `bytes */${total}` });
        response.end();
        return;
      }
      if (requested.kind === "bounded") {
        end = requested.end === null
          ? total - 1
          : Math.min(requested.end, total - 1);
      }
    } else {
      start = 0;
      end = total - 1;
    }
    if (end < start) {
      await upstream.body?.cancel().catch(() => {});
      response.writeHead(416, { "Content-Range": `bytes */${total}` });
      response.end();
      return;
    }

    const headers = {
      "Content-Type": record.mime || "application/octet-stream",
      "Content-Length": String(end - start + 1),
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
    };
    if (requested) {
      headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
    }
    response.writeHead(requested ? 206 : 200, headers);

    if (!upstream.body) {
      response.end();
      return;
    }

    const skipUpstream = alignedStart - upstreamStart;
    const skipDecrypted = start - alignedStart;
    let stream = Readable.fromWeb(upstream.body);
    if (skipUpstream > 0) stream = stream.pipe(new SkipTransform(skipUpstream));
    stream = stream.pipe(
      createStripeDecryptTransform(
        record.trackId || record.remoteId,
        alignedStart,
        record.encrypted !== false,
      ),
    );
    stream = stream.pipe(new SliceTransform(skipDecrypted, end - start + 1));
    await pipeline(stream, response);
  }
}

export const streamHelpers = {
  parseRangeHeader,
  parseContentRange,
};
