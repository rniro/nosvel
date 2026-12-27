import { describe, it, expect } from "vitest";
import { parsePodcastFeed, safeFetchBytes } from "../src/podcasts.js";

describe("podcast feed parser", () => {
  it("parses channel metadata and episodes", () => {
    const xml = `<?xml version="1.0"?><rss><channel>
      <title>Test &amp; Show</title>
      <description><![CDATA[<b>Hello</b> world]]></description>
      <itunes:image href="https://img.example/cover.jpg"/>
      <item>
        <title>Episode 1</title>
        <guid>ep-1</guid>
        <enclosure url="https://audio.example/ep1.mp3" type="audio/mpeg" length="123"/>
        <pubDate>Tue, 02 Jan 2024 03:04:05 GMT</pubDate>
        <description><![CDATA[first episode]]></description>
        <itunes:duration>01:02:03</itunes:duration>
      </item>
      <item>
        <title>No enclosure</title>
      </item>
    </channel></rss>`;
    const feed = parsePodcastFeed(xml);
    expect(feed).toMatchObject({ title: "Test & Show", description: "Hello world", imageUrl: "https://img.example/cover.jpg" });
    expect(feed.episodes).toHaveLength(1);
    expect(feed.episodes[0]).toMatchObject({
      guid: "ep-1", title: "Episode 1", description: "first episode",
      enclosureUrl: "https://audio.example/ep1.mp3", publishedAt: "2024-01-02T03:04:05.000Z", durationSec: 3723,
    });
  });

  it("rejects local and private URLs", async () => {
    await expect(safeFetchBytes("http://localhost/feed", { maxBytes: 1000 })).rejects.toThrow();
    await expect(safeFetchBytes("http://127.0.0.1/feed", { maxBytes: 1000 })).rejects.toThrow();
    await expect(safeFetchBytes("http://169.254.169.254/latest/meta-data", { maxBytes: 1000 })).rejects.toThrow();
    await expect(safeFetchBytes("file:///etc/passwd", { maxBytes: 1000 })).rejects.toThrow();
  });
});