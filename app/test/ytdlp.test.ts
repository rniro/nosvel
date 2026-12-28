import { describe, it, expect } from "vitest";
import { parseCandidates, createYtDlp, isYoutubeUrl, isYoutubeVideoUrl, normalizeYoutubeChannelInput } from "../src/ytdlp.js";

describe("ytdlp", () => {
  it("parses search entries", () => {
    const out = JSON.stringify({
      entries: [
        { id: "abc", title: "Song A", uploader: "Artist A", duration: 213, url: "https://www.youtube.com/watch?v=abc" },
        { id: "def", title: "Song B", channel: "Artist B", duration: 180 },
      ],
    });
    expect(parseCandidates(out)).toEqual([
      { url: "https://www.youtube.com/watch?v=abc", title: "Song A", uploader: "Artist A", durationSec: 213 },
      { url: "https://www.youtube.com/watch?v=def", title: "Song B", uploader: "Artist B", durationSec: 180 },
    ]);
  });

  it("searches YouTube videos with Japanese locale and metadata", async () => {
    let args: string[] = [];
    const yt = createYtDlp({ run: async (_bin, a) => {
      args = a;
      return { stdout: JSON.stringify({ entries: [
        { id: "UCabc", title: "bad id" },
        { id: "abcdefghijk", title: "Song A", channel: "Artist A", duration: 213, view_count: 1000, thumbnails: [{ url: "https://i.ytimg.com/a.jpg", width: 320 }] },
      ] }), stderr: "" };
    } });
    const res = await yt.search("hello", 3);
    expect(args[args.length - 1]).toBe("ytsearch3:hello");
    expect(args).toContain("youtube:lang=ja");
    expect(args).toContain("Accept-Language:ja-JP,ja;q=0.9");
    expect(res).toEqual([{
      url: "https://www.youtube.com/watch?v=abcdefghijk", title: "Song A", uploader: "Artist A",
      durationSec: 213, thumbnail: "https://i.ytimg.com/a.jpg", videoId: "abcdefghijk", viewCount: 1000,
    }]);
  });

  it("filters search results to music and podcasts only", async () => {
    const yt = createYtDlp({ run: async () => ({ stdout: JSON.stringify({ entries: [
      { id: "aaaaaaaaaaa", title: "【歌ってみた】Song A", channel: "Artist A", duration: 213 },
      { id: "bbbbbbbbbbb", title: "【朗読】カンザキイオリ 小説『命に嫌われている。』", channel: "Iori", duration: 500 },
      { id: "ccccccccccc", title: "小説PV 最新作", channel: "Iori", duration: 120 },
      { id: "ddddddddddd", title: "2nd Album クロスフェード", channel: "Iori", duration: 300 },
      { id: "eeeeeeeeeee", title: "爆弾【予告編】", channel: "Iori", duration: 90 },
      { id: "fffffffffff", title: "Song #Shorts", channel: "Iori", duration: 200 },
      { id: "ggggggggggg", title: "アフターミュージック", channel: "Iori", duration: 9005, live_status: "was_live" },
      { id: "hhhhhhhhhhh", title: "【Podcast】第1回 雑談", channel: "Radio", duration: 3600 },
    ] }), stderr: "" }) });
    const res = await yt.search("test", 20);
    expect(res.map((c) => c.videoId)).toEqual(["aaaaaaaaaaa", "hhhhhhhhhhh"]);
  });

  it("filters non-music and live entries from channel lists", async () => {
    const yt = createYtDlp({ run: async () => ({ stdout: JSON.stringify({
      channel: "Iori",
      entries: [
        { id: "aaaaaaaaaaa", title: "正体/カンザキイオリ", duration: 294, url: "https://www.youtube.com/watch?v=aaaaaaaaaaa" },
        { id: "bbbbbbbbbbb", title: "【朗読】小説", duration: 500, url: "https://www.youtube.com/watch?v=bbbbbbbbbbb" },
        { id: "ccccccccccc", title: "小説PV", duration: 120, url: "https://www.youtube.com/watch?v=ccccccccccc" },
        { id: "ddddddddddd", title: "Live", duration: 300, url: "https://www.youtube.com/watch?v=ddddddddddd", live_status: "was_live" },
        { id: "eeeeeeeeeee", title: "#Shorts clip", duration: 30, url: "https://www.youtube.com/watch?v=eeeeeeeeeee" },
        { id: "fffffffffff", title: "【Podcast】第1回", duration: 3600, url: "https://www.youtube.com/watch?v=fffffffffff" },
      ],
    }), stderr: "" }) });
    const res = await yt.fetchChannel("@foo", 50);
    expect(res.items.map((c) => c.videoId)).toEqual(["aaaaaaaaaaa", "fffffffffff"]);
  });

  it("downloads m4a with thumbnail into per-job workdir", async () => {
    let args: string[] = [];
    const yt = createYtDlp({ run: async (_bin, a) => { args = a; return { stdout: "", stderr: "" }; } });
    await yt.download("https://www.youtube.com/watch?v=abc", "/tmp/work/j1");
    expect(args).toContain("-x");
    expect(args).toContain("m4a");
    expect(args).not.toContain("--max-filesize");
    expect(args).toContain("--embed-metadata");
    expect(args).toContain("--write-thumbnail");
    expect(args).toContain("--write-info-json");
    expect(args).toContain("--no-playlist");
    expect(args).toContain("/tmp/work/j1/raw.%(ext)s");
  });

  it("allows playlists when requested", async () => {
    let args: string[] = [];
    const yt = createYtDlp({ run: async (_bin, a) => { args = a; return { stdout: "", stderr: "" }; } });
    await yt.download("https://www.youtube.com/playlist?list=X", "/tmp/work/j1", { playlist: true });
    expect(args).not.toContain("--no-playlist");
    expect(args).toContain("--playlist-end");
    expect(args).toContain("20");
  });

  it("parses card metadata and preview fields", () => {
    const out = JSON.stringify({
      entries: [{
        id: "TQ8WlA2GXbk",
        title: "Song A",
        uploader: "Artist A",
        duration: 213,
        url: "https://www.youtube.com/watch?v=TQ8WlA2GXbk",
        channel_is_verified: true,
        view_count: 1234567,
        description: "Line1\nLine2",
        release_timestamp: 1555372800,
        thumbnails: [{ url: "https://i.ytimg.com/vi/small.jpg", width: 360 }, { url: "https://i.ytimg.com/vi/hq720.jpg", width: 720 }],
      }],
    });
    expect(parseCandidates(out)).toEqual([{
      url: "https://www.youtube.com/watch?v=TQ8WlA2GXbk",
      title: "Song A",
      uploader: "Artist A",
      durationSec: 213,
      videoId: "TQ8WlA2GXbk",
      thumbnail: "https://i.ytimg.com/vi/hq720.jpg",
      channelVerified: true,
      viewCount: 1234567,
      description: "Line1\nLine2",
      releaseDate: new Date(1555372800 * 1000).toISOString().slice(0, 10),
    }]);
  });

  it("allows only YouTube download URLs", () => {
    expect(isYoutubeUrl("https://www.youtube.com/watch?v=TQ8WlA2GXbk")).toBe(true);
    expect(isYoutubeUrl("https://youtu.be/TQ8WlA2GXbk")).toBe(true);
    expect(isYoutubeUrl("https://music.youtube.com/watch?v=TQ8WlA2GXbk")).toBe(true);
    expect(isYoutubeUrl("https://www.youtube.com/playlist?list=PL123")).toBe(true);
    expect(isYoutubeUrl("https://example.com/watch?v=x")).toBe(false);
    expect(isYoutubeUrl("http://127.0.0.1:8080/")).toBe(false);
    expect(isYoutubeUrl("javascript:alert(1)")).toBe(false);
  });

  it("distinguishes single-video URLs from channels and playlists", () => {
    expect(isYoutubeVideoUrl("https://www.youtube.com/watch?v=TQ8WlA2GXbk")).toBe(true);
    expect(isYoutubeVideoUrl("https://youtu.be/TQ8WlA2GXbk")).toBe(true);
    expect(isYoutubeVideoUrl("https://www.youtube.com/shorts/TQ8WlA2GXbk")).toBe(true);
    expect(isYoutubeVideoUrl("https://www.youtube.com/channel/UCFv2z4iM5vHrS8bZPq4fHQQ")).toBe(false);
    expect(isYoutubeVideoUrl("https://www.youtube.com/playlist?list=PL123")).toBe(false);
    expect(isYoutubeVideoUrl("https://example.com/watch?v=TQ8WlA2GXbk")).toBe(false);
  });

  it("normalizes channel URLs and handles", () => {
    expect(normalizeYoutubeChannelInput("https://www.youtube.com/channel/UCFv2z4iM5vHrS8bZPq4fHQQ")).toBe("https://www.youtube.com/channel/UCFv2z4iM5vHrS8bZPq4fHQQ/videos");
    expect(normalizeYoutubeChannelInput("@HIMEHINA")).toBe("https://www.youtube.com/@HIMEHINA/videos");
    expect(normalizeYoutubeChannelInput("https://www.youtube.com/@foo/videos")).toBe("https://www.youtube.com/@foo/videos");
    expect(normalizeYoutubeChannelInput("UCFv2z4iM5vHrS8bZPq4fHQQ")).toBe("https://www.youtube.com/channel/UCFv2z4iM5vHrS8bZPq4fHQQ/videos");
    expect(normalizeYoutubeChannelInput("https://www.youtube.com/watch?v=TQ8WlA2GXbk")).toBeNull();
    expect(normalizeYoutubeChannelInput("https://example.com/@foo")).toBeNull();
  });

  it("fetches a channel video list", async () => {
    let args: string[] = [];
    const yt = createYtDlp({
      run: async (_bin, a) => {
        args = a;
        return {
          stdout: JSON.stringify({
            channel: "Test Channel",
            uploader: "Test Channel",
            entries: [
              { id: "TQ8WlA2GXbk", title: "Song A", duration: 213, url: "https://www.youtube.com/watch?v=TQ8WlA2GXbk" },
              { id: "[Private video]", title: "[Private video]" },
            ],
          }),
          stderr: "",
        };
      },
    });
    const res = await yt.fetchChannel("@foo", 50);
    expect(args).toContain("--flat-playlist");
    expect(args).toContain("50");
    expect(args).toContain("https://www.youtube.com/@foo/videos");
    expect(res.title).toBe("Test Channel");
    expect(res.items).toHaveLength(1);
    expect(res.items[0].title).toBe("Song A");
    expect(res.truncated).toBe(false);
  });

  it("defaults search limit to 20", async () => {
    let args: string[] = [];
    const yt = createYtDlp({ run: async (_bin, a) => { args = a; return { stdout: '{"entries":[]}', stderr: "" }; } });
    await yt.search("hello");
    expect(args[args.length - 1]).toBe("ytsearch20:hello");
    expect(args).toContain("--playlist-end");
    expect(args[args.indexOf("--playlist-end") + 1]).toBe("20");
  });

  it("searches artists and albums and fetches album tracks", async () => {
    const calls: string[][] = [];
    const run = async (_bin: string, args: string[]) => {
      calls.push(args);
      const target = args[args.length - 1];
      if (target.includes("sp=EgIQAg")) return { stdout: JSON.stringify({ entries: [
        { ie_key: "YoutubeTab", id: "UCabc", title: "Artist A", url: "https://www.youtube.com/channel/UCabc" },
        { ie_key: "YoutubeTab", id: "UCtopic", title: "Artist A - Topic", url: "https://www.youtube.com/channel/UCtopic" },
        { ie_key: "Youtube", id: "vid", title: "song", url: "https://www.youtube.com/watch?v=x" },
      ] }), stderr: "" };
      if (target.includes("music.youtube.com/search")) return { stdout: JSON.stringify({ entries: [
        { ie_key: "YoutubeTab", id: "MPREb_album1", url: "https://music.youtube.com/browse/MPREb_album1" },
      ] }), stderr: "" };
      if (target.includes("MPREb_album1")) {
        if (args.includes("1") && args[args.indexOf("--playlist-end") + 1] === "1") return { stdout: JSON.stringify({ title: "Album One", playlist_count: 2 }), stderr: "" };
        return { stdout: JSON.stringify({ title: "Album One", entries: [
          { id: "abcdefghijk", title: "Track 1", channel: "Artist A", url: "https://music.youtube.com/watch?v=abcdefghijk" },
        ] }), stderr: "" };
      }
      return { stdout: "{}", stderr: "" };
    };
    const yt = createYtDlp({ run });
    expect(await yt.searchArtists("Artist A")).toEqual([{ id: "UCabc", name: "Artist A", channelUrl: "https://www.youtube.com/channel/UCabc" }]);
    expect(await yt.searchAlbums("Album One")).toEqual([{ id: "MPREb_album1", name: "Album One", browseUrl: "https://music.youtube.com/browse/MPREb_album1", trackCount: 2 }]);
    const album = await yt.fetchAlbum("https://music.youtube.com/browse/MPREb_album1");
    expect(album.title).toBe("Album One");
    expect(album.items[0].title).toBe("Track 1");
    expect(calls.length).toBeGreaterThanOrEqual(4);
  });
});
