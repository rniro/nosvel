import { createHash, randomBytes } from "node:crypto";

export type NavidromeAlbum = { id: string; libraryId: number; name: string; artist: string; songCount?: number };
export type NavidromeSong = { id: string; libraryId: number; title: string; artist: string; album: string; path: string; duration?: number; albumArtist?: string; date?: string; genre?: string; trackNo?: number; discNo?: number; bitRate?: number; sampleRate?: number; channels?: number; hasArt?: boolean };
export type NavidromeLibrary = { id: number; path: string };

export type NavidromeAdmin = {
  listAlbums(): Promise<NavidromeAlbum[]>;
  listSongs(): Promise<NavidromeSong[]>;
  listLibraries(): Promise<NavidromeLibrary[]>;
  deleteUser(userId: string): Promise<void>;
  deleteLibrary(libraryId: string | number): Promise<void>;
  subsonicStreamUrl(songId: string): string;
  createUser(input: { username: string; password: string }): Promise<{ id: string }>;
  setPassword(userId: string, password: string): Promise<void>;
  createLibrary(input: { name: string; path: string }): Promise<{ id: string }>;
  assignLibrary(userId: string, libraryId: string): Promise<void>;
  startScan(): Promise<void>;
  verifyPassword(username: string, password: string): Promise<boolean>;
  updateUsername(userId: string, username: string): Promise<void>;
  setupAccount(userId: string, username: string, password: string): Promise<void>;
};

export function createNavidromeAdmin(opts: {
  baseUrl: string;
  username: string;
  password: string;
  fetchImpl?: typeof fetch;
}): NavidromeAdmin {
  const doFetch = opts.fetchImpl ?? fetch;
  let token: string | null = null;

  async function login(): Promise<string> {
    if (token) return token;
    const res = await doFetch(`${opts.baseUrl}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: opts.username, password: opts.password }),
    });
    if (!res.ok) throw new Error(`Navidrome login failed: ${res.status}`);
    token = ((await res.json()) as { token: string }).token;
    return token;
  }

  async function api(path: string, init: RequestInit = {}): Promise<Response> {
    const t = await login();
    const res = await doFetch(`${opts.baseUrl}${path}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        "x-nd-authorization": `Bearer ${t}`,
        ...(init.headers ?? {}),
      },
    });
    if (!res.ok) throw new Error(`Navidrome API ${path} failed: ${res.status}`);
    return res;
  }

  type CurrentUser = {
    userName?: string;
    name?: string;
    email?: string;
    isAdmin?: boolean;
  };

  async function getUser(userId: string): Promise<CurrentUser> {
    return (await (await api(`/api/user/${userId}`)).json()) as CurrentUser;
  }

  function userPayload(current: CurrentUser, overrides: Record<string, unknown> = {}) {
    return {
      userName: current.userName ?? "",
      name: current.name ?? "",
      email: current.email ?? "",
      isAdmin: Boolean(current.isAdmin),
      ...overrides,
    };
  }

  async function verifyPassword(username: string, password: string): Promise<boolean> {
    const res = await doFetch(`${opts.baseUrl}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    return res.ok;
  }

  return {
    async verifyPassword(username, password) {
      return verifyPassword(username, password);
    },
    async updateUsername(userId, username) {
      const current = await getUser(userId);
      await api(`/api/user/${userId}`, {
        method: "PUT",
        body: JSON.stringify(userPayload(current, { userName: username })),
      });
    },
    async createUser(input) {
      const res = await api("/api/user", {
        method: "POST",
        body: JSON.stringify({ userName: input.username, password: input.password, isAdmin: false }),
      });
      const data = (await res.json()) as { id: string };
      return { id: data.id };
    },
    async setPassword(userId, password) {
      // Navidrome の PUT は未指定フィールドを初期化するため、現在のユーザー情報を保持して送る
      const current = await getUser(userId);
      await api(`/api/user/${userId}`, {
        method: "PUT",
        body: JSON.stringify(userPayload(current, { password })),
      });
    },
    async setupAccount(userId, username, password) {
      const current = await getUser(userId);
      await api(`/api/user/${userId}`, {
        method: "PUT",
        body: JSON.stringify(userPayload(current, { userName: username, password })),
      });
    },
    async startScan() {
      const salt = randomBytes(8).toString("hex");
      const tokenHash = createHash("md5").update(opts.password + salt).digest("hex");
      const params = new URLSearchParams({
        u: opts.username,
        t: tokenHash,
        s: salt,
        v: "1.16.1",
        c: "music-community",
        f: "json",
      });
      const res = await doFetch(`${opts.baseUrl}/rest/startScan?${params.toString()}`);
      if (!res.ok) throw new Error(`Navidrome startScan failed: ${res.status}`);
    },
    subsonicStreamUrl(songId) {
      const salt = randomBytes(8).toString("hex");
      const token = createHash("md5").update(opts.password + salt).digest("hex");
      const params = new URLSearchParams({ id: songId, u: opts.username, t: token, s: salt, v: "1.16.1", c: "nosvel", f: "json" });
      return `${opts.baseUrl}/rest/stream?${params.toString()}`;
    },
    async listAlbums() {
      const data = (await (await api("/api/album")).json()) as Record<string, unknown>[];
      return (Array.isArray(data) ? data : []).map((a) => ({
        id: String(a.id ?? ""),
        libraryId: Number(a.libraryId ?? 0),
        name: String(a.name ?? ""),
        artist: String(a.albumArtist ?? a.artist ?? ""),
        ...(typeof a.songCount === "number" ? { songCount: a.songCount } : {}),
      }));
    },
    async listSongs() {
      const data = (await (await api("/api/song")).json()) as Record<string, unknown>[];
      return (Array.isArray(data) ? data : []).map((s) => ({
        id: String(s.id ?? ""),
        libraryId: Number(s.libraryId ?? 0),
        title: String(s.title ?? ""),
        artist: String(s.artist ?? ""),
        album: String(s.album ?? ""),
        path: String(s.path ?? ""),
        ...(typeof s.duration === "number" ? { duration: s.duration } : {}),
        ...(typeof s.albumArtist === "string" ? { albumArtist: s.albumArtist } : {}),
        ...(typeof s.date === "string" ? { date: s.date } : {}),
        ...(typeof s.genre === "string" ? { genre: s.genre } : {}),
        ...(typeof s.trackNumber === "number" ? { trackNo: s.trackNumber } : {}),
        ...(typeof s.discNumber === "number" ? { discNo: s.discNumber } : {}),
        ...(typeof s.bitRate === "number" ? { bitRate: s.bitRate } : {}),
        ...(typeof s.sampleRate === "number" ? { sampleRate: s.sampleRate } : {}),
        ...(typeof s.channels === "number" ? { channels: s.channels } : {}),
        ...(typeof s.hasCoverArt === "boolean" ? { hasArt: s.hasCoverArt } : {}),
      }));
    },
    async deleteUser(userId: string) {
      await api(`/api/user/${userId}`, { method: "DELETE" });
    },
    async deleteLibrary(libraryId: string | number) {
      await api(`/api/library/${libraryId}`, { method: "DELETE" });
    },
    async listLibraries() {
      const data = (await (await api("/api/library")).json()) as Record<string, unknown>[];
      return (Array.isArray(data) ? data : []).map((l) => ({ id: Number(l.id ?? 0), path: String(l.path ?? "") }));
    },
    async createLibrary(input) {
      const res = await api("/api/library", {
        method: "POST",
        body: JSON.stringify({ name: input.name, path: input.path }),
      });
      const data = (await res.json()) as { id: string | number };
      return { id: String(data.id) };
    },
    async assignLibrary(userId, libraryId) {
      await api(`/api/user/${userId}/library`, {
        method: "PUT",
        body: JSON.stringify({ libraryIds: [Number(libraryId)] }),
      });
    },
  };
}
