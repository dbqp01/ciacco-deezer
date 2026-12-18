export function parseYear(value) {
  const match = /^(\d{4})/.exec(String(value || ""));
  return match ? Number(match[1]) : undefined;
}

export function uniqueArtists(values) {
  const names = values
    .map((value) =>
      typeof value === "string"
        ? value
        : value?.ART_NAME || value?.name,
    )
    .map((value) => String(value || "").trim())
    .filter(Boolean);
  return [...new Set(names)];
}

export function remoteId(value) {
  const id = String(value ?? "").trim();
  return /^\d+$/.test(id) ? id : null;
}

function albumImage(album) {
  if (!album) return undefined;
  return (
    album.cover_xl ||
    album.cover_big ||
    album.cover_medium ||
    album.cover ||
    undefined
  );
}

function albumImageById(id) {
  const normalized = remoteId(id);
  return normalized
    ? `https://api.deezer.com/album/${normalized}/image?size=xl`
    : undefined;
}

function artistImageById(id) {
  const normalized = remoteId(id);
  return normalized
    ? `https://api.deezer.com/artist/${normalized}/image?size=xl`
    : undefined;
}

function playlistImageById(id) {
  const normalized = remoteId(id);
  return normalized
    ? `https://api.deezer.com/playlist/${normalized}/image?size=xl`
    : undefined;
}

export function mapTrack(track, options = {}) {
  const id = remoteId(track?.id ?? track?.SNG_ID);
  if (!id) return null;
  const album = options.album || track.album;
  const artists = uniqueArtists([
    track.artist,
    ...(Array.isArray(track.contributors) ? track.contributors : []),
  ]);
  const mapped = {
    kind: "track",
    remoteId: id,
    title: String(track.title || track.title_short || "").trim(),
    artists,
    album: String(album?.title || "").trim(),
    durationMs: Math.max(0, Number(track.duration || 0) * 1000),
  };
  const artwork = albumImage(album) || albumImageById(album?.id);
  if (artwork) mapped.artworkUrl = artwork;
  if (typeof options.lossless === "boolean") mapped.lossless = options.lossless;
  return mapped;
}

export function mapGwTrack(track, options = {}) {
  const id = remoteId(track?.SNG_ID ?? track?.id);
  if (!id) return null;
  const artists = uniqueArtists(
    Array.isArray(track.ARTISTS) && track.ARTISTS.length > 0
      ? track.ARTISTS
      : [track.ART_NAME, track.artist],
  );
  const mapped = {
    kind: "track",
    remoteId: id,
    title: String(track.SNG_TITLE || track.title || "").trim(),
    artists,
    album: String(track.ALB_TITLE || track.album || "").trim(),
    durationMs: Math.max(0, Number(track.DURATION || track.duration || 0) * 1000),
  };
  const artwork =
    track.ALB_PICTURE && options.allowDeezerImages !== false
      ? `https://e-cdns-images.dzcdn.net/images/cover/${encodeURIComponent(track.ALB_PICTURE)}/1000x1000-000000-80-0-0.jpg`
      : albumImageById(track.ALB_ID);
  if (artwork) mapped.artworkUrl = artwork;
  if (typeof options.lossless === "boolean") mapped.lossless = options.lossless;
  return mapped;
}

export function mapAlbum(album) {
  const id = remoteId(album?.id ?? album?.ALB_ID);
  if (!id) return null;
  const mapped = {
    kind: "album",
    remoteId: id,
    title: String(album.title || album.ALB_TITLE || "").trim(),
    artists: uniqueArtists([
      album.artist,
      ...(Array.isArray(album.contributors) ? album.contributors : []),
      album.artist?.name,
    ]),
  };
  const year = parseYear(album.release_date);
  if (year) mapped.year = year;
  const artwork = albumImage(album) || albumImageById(id);
  if (artwork) mapped.artworkUrl = artwork;
  return mapped;
}

export function mapPlaylist(playlist) {
  const id = remoteId(playlist?.id ?? playlist?.PLAYLIST_ID);
  if (!id) return null;
  const mapped = {
    kind: "playlist",
    remoteId: id,
    title: String(playlist.title || playlist.TITLE || "").trim(),
  };
  const count = Number(
    playlist.nb_tracks ??
      playlist.NB_SONG ??
      playlist.NB_SONGS ??
      playlist.track_count,
  );
  if (Number.isFinite(count) && count >= 0) mapped.trackCount = count;
  const artwork =
    playlist.picture_xl ||
    playlist.picture_big ||
    playlist.picture_medium ||
    playlistImageById(id);
  if (artwork) mapped.artworkUrl = artwork;
  return mapped;
}

export function mapArtist(artist) {
  const id = remoteId(artist?.id ?? artist?.ART_ID);
  if (!id) return null;
  const mapped = {
    kind: "artist",
    remoteId: id,
    name: String(artist.name || artist.ART_NAME || "").trim(),
  };
  const artwork = artist.picture_xl || artistImageById(id);
  if (artwork) mapped.artworkUrl = artwork;
  const fans = Number(artist.fans ?? artist.NB_FAN);
  if (Number.isFinite(fans) && fans >= 0) mapped.subscriberCount = fans;
  return mapped;
}

export function mapSearchItems(items, kind, options = {}) {
  const map = {
    track: mapTrack,
    album: mapAlbum,
    artist: mapArtist,
    playlist: mapPlaylist,
  };
  if (!map[kind]) return [];
  return (Array.isArray(items) ? items : [])
    .map((item) => map[kind](item, options))
    .filter(Boolean);
}

export function mapLrcFromSync(sync) {
  let entries = sync;
  if (typeof entries === "string") {
    try {
      entries = JSON.parse(entries);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(entries)) return null;

  const lines = [];
  for (const entry of entries) {
    let milliseconds = Number(entry?.milliseconds);
    if (!Number.isFinite(milliseconds)) {
      const timestamp = String(entry?.lrc_timestamp || "");
      const match = /^\[(\d+):(\d+(?:\.\d+)?)]/.exec(timestamp);
      if (!match) continue;
      milliseconds = Number(match[1]) * 60_000 + Number(match[2]) * 1000;
    }
    const text = String(entry?.line || entry?.text || "").trim();
    if (!text || milliseconds < 0) continue;
    const minutes = Math.floor(milliseconds / 60_000)
      .toString()
      .padStart(2, "0");
    const seconds = ((milliseconds % 60_000) / 1000)
      .toFixed(2)
      .padStart(5, "0");
    lines.push(`[${minutes}:${seconds}]${text}`);
  }
  return lines.length ? lines.join("\n") : null;
}
