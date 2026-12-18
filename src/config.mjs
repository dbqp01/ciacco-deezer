import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PLUGIN_ID = "deezer";
export const DEFAULT_ORIGIN = "http://127.0.0.1:7397";
const MAX_CONFIG_BYTES = 32 * 1024;

export function pluginDataDir(env = process.env, platform = process.platform) {
  const override = env.CIACCO_PLUGIN_TOKEN_DIR?.trim();
  if (override) return path.join(override, PLUGIN_ID);
  if (platform === "win32") {
    const roaming = env.APPDATA?.trim() || env.LOCALAPPDATA?.trim();
    if (!roaming) throw new Error("APPDATA no está definido");
    return path.join(roaming, "Ciacco", "plugins", PLUGIN_ID);
  }
  const xdg = env.XDG_DATA_HOME?.trim();
  const base = xdg || path.join(os.homedir(), ".local", "share");
  return path.join(base, "ciacco", "plugins", PLUGIN_ID);
}

export function ensureDataDir(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return dataDir;
}

function writePrivateAtomic(filePath, content) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temporary, filePath);
    if (process.platform !== "win32") {
      fs.chmodSync(filePath, 0o600);
    }
  } finally {
    if (fs.existsSync(temporary)) {
      fs.unlinkSync(temporary);
    }
  }
}

function readSmallJson(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function loadStoredArl(dataDir) {
  const config = readSmallJson(path.join(dataDir, "config.json"));
  const arl = typeof config?.arl === "string" ? config.arl.trim() : "";
  return arl || null;
}

export function saveStoredArl(dataDir, arl) {
  const normalized = String(arl || "").trim();
  if (!normalized || normalized.length > 1024) {
    throw new Error("El ARL debe tener entre 1 y 1024 caracteres");
  }
  if (/[\r\n\0]/.test(normalized)) {
    throw new Error("El ARL contiene caracteres de control");
  }
  ensureDataDir(dataDir);
  writePrivateAtomic(
    path.join(dataDir, "config.json"),
    `${JSON.stringify({ arl: normalized }, null, 2)}\n`,
  );
}

function validCredential(value, origin) {
  return (
    value &&
    value.pluginId === PLUGIN_ID &&
    value.origin === origin &&
    typeof value.token === "string" &&
    /^dzp_[a-f0-9]{64}$/.test(value.token)
  );
}

export function loadOrCreateSidecarToken(dataDir, origin) {
  const filePath = path.join(dataDir, "sidecar.json");
  const existing = readSmallJson(filePath);
  if (validCredential(existing, origin)) {
    return existing.token;
  }
  const token = `dzp_${randomBytes(32).toString("hex")}`;
  ensureDataDir(dataDir);
  writePrivateAtomic(
    filePath,
    `${JSON.stringify({ pluginId: PLUGIN_ID, origin, token }, null, 2)}\n`,
  );
  return token;
}

export function bearerToken(request) {
  const raw = request.headers.authorization;
  if (typeof raw !== "string" || raw.length > 4096) return null;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  if (!match) return null;
  const token = match[1].trim();
  return token && !/[\r\n\0]/.test(token) ? token : null;
}

export function resolveArl(request, sidecarToken, dataDir, env = process.env) {
  const bearer = bearerToken(request);
  if (bearer && bearer !== sidecarToken) {
    return { arl: bearer, source: "plugin-config" };
  }
  const fromEnvironment = env.DEEZER_ARL?.trim();
  if (fromEnvironment) {
    return { arl: fromEnvironment, source: "environment" };
  }
  const stored = loadStoredArl(dataDir);
  return stored
    ? { arl: stored, source: "config.json" }
    : { arl: null, source: "none" };
}
