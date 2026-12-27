import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/process.py", import.meta.url));

function py(code: string): string {
  return execFileSync("python3", ["-c", code], { encoding: "utf8" }).trim();
}

describe("process.py helpers", () => {
  it("sanitizes path segments so metadata cannot escape the music directory", () => {
    const out = py(`import importlib.util, json
spec = importlib.util.spec_from_file_location("proc", ${JSON.stringify(script)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
print(json.dumps([m.safe_segment("../../etc", "Unknown"), m.safe_segment("A/B\\\\C", "Unknown"), m.safe_segment("..", "Unknown"), m.safe_segment("Artist", "Unknown")]))
`);
    const values = JSON.parse(out) as string[];
    expect(values[0]).not.toContain("/");
    expect(values[0].startsWith(".")).toBe(false);
    expect(values[0]).not.toBe("..");
    expect(values[1]).not.toContain("/");
    expect(values[1]).not.toContain("\\");
    expect(values[2]).toBe("Unknown");
    expect(values[3]).toBe("Artist");
  });

  it("skips beets for fast info-based imports and version tracks", () => {
    const out = py(`import importlib.util, json
spec = importlib.util.spec_from_file_location("proc", ${JSON.stringify(script)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
print(json.dumps({
  "derived": m.needs_beets_lookup({}, {"title": "Song", "artist": "Artist"}, "Uploader", ""),
  "version": m.needs_beets_lookup({}, {}, "Uploader", "Remix"),
  "complete": m.needs_beets_lookup({"title": "Song", "artist": "Artist", "album": "Album"}, {}, "", ""),
  "noalbum": m.needs_beets_lookup({"title": "Song", "artist": "Artist", "album": "YouTube Singles"}, {}, "", ""),
  "noartist": m.needs_beets_lookup({"title": "Song", "artist": "", "album": "Album"}, {}, "", ""),
}, ensure_ascii=False))
`);
    expect(JSON.parse(out)).toEqual({ derived: false, version: false, complete: false, noalbum: true, noartist: true });
  });

  it("normalizes credit chains and swaps reversed title and artist", () => {
    const out = py(`import importlib.util, json
spec = importlib.util.spec_from_file_location("proc", ${JSON.stringify(script)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
print(json.dumps({
  "artist": m.primary_artist("HIMEHINA, Gohgo & someone feat. Guest"),
  "covered": m.primary_artist("Mrs. GREEN APPLE Covered by 可不 & 内緒のピアス"),
  "swapped": m.is_swapped_title_artist("Kanaria", "【歌ってみた】KING"),
  "pair": m.swap_title_artist("Kanaria", "【歌ってみた】KING"),
  "coverPair": m.swap_title_artist("Mrs. GREEN APPLE Covered by 可不 & 内緒のピアス", "【歌ってみた】点描の唄 (feat. 井上苑子)"),
}, ensure_ascii=False))
`);
    expect(JSON.parse(out)).toEqual({
      artist: "HIMEHINA",
      covered: "Mrs. GREEN APPLE",
      swapped: true,
      pair: ["KING", "Kanaria"],
      coverPair: ["点描の唄 (feat. 井上苑子)", "Mrs. GREEN APPLE"],
    });
  });

  it("configures beets metadata, acoustic fingerprint and artwork enrichment", () => {
    const cfg = readFileSync(new URL("../config/beets.yaml", import.meta.url), "utf8");
    for (const plugin of ["chroma", "fetchart", "embedart", "musicbrainz", "fromfilename"]) {
      expect(cfg).toContain(`  - ${plugin}`);
    }
    expect(cfg).toContain("search_limit: 5");
    expect(cfg).toContain("ifempty: yes");
    expect(readFileSync(new URL("../Dockerfile", import.meta.url), "utf8")).toContain("libchromaprint-tools");
    const req = readFileSync(new URL("../requirements.txt", import.meta.url), "utf8");
    expect(req).toContain("pyacoustid==1.3.1");
    expect(req).toContain("audioread==3.1.0");
  });

  it("builds safe lyrics queries with nested parenthetical fallback", () => {
    const backfill = fileURLToPath(new URL("../scripts/backfill_lyrics.py", import.meta.url));
    const out = py(`import importlib.util, json
spec = importlib.util.spec_from_file_location("backfill", ${JSON.stringify(backfill)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
print(json.dumps({
  "nested": m.build_queries("スイマー (takachi(muque)Remix)", "KAF"),
  "cover": m.build_queries("回る空うさぎ at I SCREAM LIVE (Cover)", "KAF"),
}, ensure_ascii=False))
`);
    expect(JSON.parse(out)).toEqual({
      nested: ["KAF スイマー (takachi(muque)Remix)", "KAF スイマー", "スイマー (takachi(muque)Remix)"],
      cover: ["KAF 回る空うさぎ at I SCREAM LIVE (Cover)", "KAF 回る空うさぎ at I SCREAM LIVE", "回る空うさぎ at I SCREAM LIVE (Cover)"],
    });
  });
});
