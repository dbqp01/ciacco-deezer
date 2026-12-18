import assert from "node:assert/strict";
import test from "node:test";
import {
  mapAlbum,
  mapArtist,
  mapLrcFromSync,
  mapPlaylist,
  mapSearchItems,
  mapTrack,
} from "../src/mapping.mjs";

const track = {
  id: 3135556,
  title: "Harder, Better, Faster, Stronger",
  duration: 224,
  artist: { name: "Daft Punk" },
  album: {
    id: 302127,
    title: "Discovery",
    cover_xl: "https://cdn-images.deezer.com/images/cover/example/1000x1000.jpg",
  },
};

test("maps tracks, albums, artists and playlists to the plugin contract", () => {
  const mappedTrack = mapTrack(track, { lossless: true });
  assert.deepEqual(mappedTrack, {
    kind: "track",
    remoteId: "3135556",
    title: "Harder, Better, Faster, Stronger",
    artists: ["Daft Punk"],
    album: "Discovery",
    durationMs: 224000,
    artworkUrl: "https://cdn-images.deezer.com/images/cover/example/1000x1000.jpg",
    lossless: true,
  });

  assert.deepEqual(
    mapAlbum({
      id: 302127,
      title: "Discovery",
      artist: { name: "Daft Punk" },
      release_date: "2001-03-12",
      cover_xl: "https://cdn-images.deezer.com/album.jpg",
    }),
    {
      kind: "album",
      remoteId: "302127",
      title: "Discovery",
      artists: ["Daft Punk"],
      year: 2001,
      artworkUrl: "https://cdn-images.deezer.com/album.jpg",
    },
  );

  assert.deepEqual(
    mapArtist({
      id: 27,
      name: "Daft Punk",
      fans: 123,
      picture_xl: "https://cdn-images.deezer.com/artist.jpg",
    }),
    {
      kind: "artist",
      remoteId: "27",
      name: "Daft Punk",
      artworkUrl: "https://cdn-images.deezer.com/artist.jpg",
      subscriberCount: 123,
    },
  );

  assert.deepEqual(
    mapPlaylist({
      id: 908622995,
      title: "Chill",
      nb_tracks: 42,
      picture_xl: "https://cdn-images.deezer.com/playlist.jpg",
    }),
    {
      kind: "playlist",
      remoteId: "908622995",
      title: "Chill",
      trackCount: 42,
      artworkUrl: "https://cdn-images.deezer.com/playlist.jpg",
    },
  );
});

test("search mapping rejects entries without a numeric Deezer id", () => {
  assert.deepEqual(mapSearchItems([track, { title: "sin id" }], "track"), [
    mapTrack(track),
  ]);
});

test("converts Deezer synchronization entries to LRC", () => {
  assert.equal(
    mapLrcFromSync([
      { milliseconds: 1000, line: "One" },
      { lrc_timestamp: "[00:02.50]Two", line: "Two" },
    ]),
    "[00:01.00]One\n[00:02.50]Two",
  );
  assert.equal(mapLrcFromSync("not json"), null);
  assert.equal(mapLrcFromSync([]), null);
});
