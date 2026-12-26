import { describe, it, expect, vi } from "vitest";
import { createNavidromeAdmin } from "../src/navidrome.js";

function stubFetch(responses: Array<{ status?: number; body: unknown }>) {
  let i = 0;
  return vi.fn(async () => {
    const r = responses[i++];
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
}

describe("navidrome admin", () => {
  it("logs in and creates a user", async () => {
    const fetchImpl = stubFetch([
      { body: { token: "tok" } },
      { body: { id: "u1", userName: "alice" } },
    ]);
    const nd = createNavidromeAdmin({ baseUrl: "http://nd", username: "admin", password: "pw", fetchImpl });
    await expect(nd.createUser({ username: "alice", password: "temp" })).resolves.toEqual({ id: "u1" });
    const second = (fetchImpl as any).mock.calls[1];
    expect(second[1].headers["x-nd-authorization"]).toBe("Bearer tok");
  });

  it("updates password while preserving username, name, email, and admin flag", async () => {
    const currentUser = { id: "u1", userName: "alice", name: "Alice", email: "alice@example.com", isAdmin: true };
    const fetchImpl = stubFetch([
      { body: { token: "tok" } },
      { body: currentUser },
      { body: currentUser },
    ]);
    const nd = createNavidromeAdmin({ baseUrl: "http://nd", username: "admin", password: "pw", fetchImpl });
    await nd.setPassword("u1", "newpass");
    const put = (fetchImpl as any).mock.calls[2];
    expect(put[0]).toBe("http://nd/api/user/u1");
    expect(put[1].method).toBe("PUT");
    expect(JSON.parse(put[1].body)).toEqual({
      userName: "alice",
      name: "Alice",
      email: "alice@example.com",
      isAdmin: true,
      password: "newpass",
    });
  });

  it("updates username while preserving other user fields", async () => {
    const currentUser = { id: "u1", userName: "alice", name: "Alice", email: "", isAdmin: false };
    const fetchImpl = stubFetch([
      { body: { token: "tok" } },
      { body: currentUser },
      { body: currentUser },
    ]);
    const nd = createNavidromeAdmin({ baseUrl: "http://nd", username: "admin", password: "pw", fetchImpl });
    await nd.updateUsername("u1", "alice2");
    const put = (fetchImpl as any).mock.calls[2];
    expect(JSON.parse(put[1].body)).toEqual({
      userName: "alice2",
      name: "Alice",
      email: "",
      isAdmin: false,
    });
  });

  it("sets username and password in a single user update", async () => {
    const currentUser = { id: "u1", userName: "member-123", name: "Member", email: "", isAdmin: false };
    const fetchImpl = stubFetch([
      { body: { token: "tok" } },
      { body: currentUser },
      { body: currentUser },
    ]);
    const nd = createNavidromeAdmin({ baseUrl: "http://nd", username: "admin", password: "pw", fetchImpl });
    await nd.setupAccount("u1", "alice", "longpassword1");
    const puts = (fetchImpl as any).mock.calls.filter((c: any[]) => c[1]?.method === "PUT");
    expect(puts).toHaveLength(1);
    expect(JSON.parse(puts[0][1].body)).toEqual({
      userName: "alice",
      name: "Member",
      email: "",
      isAdmin: false,
      password: "longpassword1",
    });
  });

  it("triggers a library scan via Subsonic API", async () => {
    const fetchImpl = stubFetch([{ body: { "subsonic-response": { status: "ok" } } }]);
    const nd = createNavidromeAdmin({ baseUrl: "http://nd", username: "admin", password: "pw", fetchImpl });
    await nd.startScan();
    const [url] = (fetchImpl as any).mock.calls[0];
    expect(url).toContain("/rest/startScan?");
    expect(url).toContain("u=admin");
    expect(url).toContain("t=");
  });

  it("creates a library and stringifies its id", async () => {
    const fetchImpl = stubFetch([
      { body: { token: "tok" } },
      { body: { id: 7, name: "member-x", path: "/music/member/x/music" } },
    ]);
    const nd = createNavidromeAdmin({ baseUrl: "http://nd", username: "admin", password: "pw", fetchImpl });
    await expect(nd.createLibrary({ name: "member-x", path: "/music/member/x/music" })).resolves.toEqual({ id: "7" });
    const [, init] = (fetchImpl as any).mock.calls[1];
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ name: "member-x", path: "/music/member/x/music" });
  });

  it("throws when the admin API rejects the request", async () => {
    const fetchImpl = stubFetch([{ body: { token: "tok" } }, { status: 401, body: { error: "no" } }]);
    const nd = createNavidromeAdmin({ baseUrl: "http://nd", username: "admin", password: "pw", fetchImpl });
    await expect(nd.createUser({ username: "alice", password: "temp" })).rejects.toThrow(/401/);
  });
});
