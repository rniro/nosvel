import type { DatabaseSync } from "node:sqlite";

export function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS members (
      id TEXT PRIMARY KEY,
      navidrome_user_id TEXT NOT NULL UNIQUE,
      username TEXT NOT NULL,
      simplex_contact TEXT UNIQUE,
      recovery_hash TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','deleted')),
      created_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE TABLE IF NOT EXISTS invite_rate_limits (
      ip TEXT PRIMARY KEY,
      last_issued_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS portal_invites (
      id TEXT PRIMARY KEY,
      issued_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT
    );
    CREATE TABLE IF NOT EXISTS short_links (
      id TEXT PRIMARY KEY,
      target TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS login_tokens (
      token_hash TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS setup_tokens (
      token_hash TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      expires_at TEXT NOT NULL,
      used_at TEXT
    );
    CREATE TABLE IF NOT EXISTS shared_tracks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      artist TEXT NOT NULL,
      url TEXT,
      note TEXT,
      added_by TEXT NOT NULL REFERENCES members(id),
      created_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE TABLE IF NOT EXISTS licenses (
      id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL UNIQUE REFERENCES members(id),
      plan TEXT NOT NULL CHECK (plan IN ('free','super','custom')),
      quota_bytes INTEGER NOT NULL CHECK (quota_bytes > 0),
      issued_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tracks_added_by ON shared_tracks(added_by);
    CREATE TABLE IF NOT EXISTS download_jobs (
      id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
      created_at TEXT NOT NULL,
      finished_at TEXT,
      notification_text TEXT,
      notified_at TEXT
    );
    CREATE TABLE IF NOT EXISTS download_items (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES download_jobs(id),
      position INTEGER NOT NULL,
      url TEXT NOT NULL,
      uploader TEXT,
      candidate_title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
      error TEXT,
      title TEXT,
      artist TEXT,
      album TEXT,
      has_art INTEGER NOT NULL DEFAULT 0,
      has_lyrics INTEGER NOT NULL DEFAULT 0,
      added_at TEXT,
      failed_at TEXT,
      dismissed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS upload_jobs (
      id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      filename TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
      error TEXT,
      created_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_upload_jobs_member ON upload_jobs(member_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_upload_jobs_status ON upload_jobs(status, created_at);
    CREATE TABLE IF NOT EXISTS channel_previews (
      id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      channel_title TEXT NOT NULL,
      channel_url TEXT NOT NULL,
      items_json TEXT NOT NULL,
      truncated INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_alerts (
      id TEXT PRIMARY KEY,
      message TEXT NOT NULL,
      created_at TEXT NOT NULL,
      notified_at TEXT
    );
    CREATE TABLE IF NOT EXISTS added_tracks (
      id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      job_id TEXT NOT NULL,
      url TEXT NOT NULL,
      title TEXT NOT NULL,
      artist TEXT NOT NULL,
      album TEXT NOT NULL,
      has_art INTEGER NOT NULL DEFAULT 0,
      has_lyrics INTEGER NOT NULL DEFAULT 0,
      added_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_download_items_job ON download_items(job_id, position);
    CREATE INDEX IF NOT EXISTS idx_download_jobs_member ON download_jobs(member_id, created_at);
  `);
  ensureColumn(db, "members", "bio", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "admin_alerts", "details", "TEXT");
  ensureColumn(db, "download_jobs", "notification_text", "TEXT");
  ensureColumn(db, "download_jobs", "notified_at", "TEXT");
  ensureColumn(db, "download_items", "failed_at", "TEXT");
  ensureColumn(db, "download_items", "dismissed_at", "TEXT");
  ensureColumn(db, "download_jobs", "cancel_requested", "INTEGER NOT NULL DEFAULT 0");
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_download_jobs_pending_notify ON download_jobs(notified_at, finished_at);
    CREATE INDEX IF NOT EXISTS idx_download_items_done ON download_items(status, added_at);
    CREATE INDEX IF NOT EXISTS idx_download_items_failed ON download_items(status, failed_at);
    CREATE INDEX IF NOT EXISTS idx_added_tracks_member ON added_tracks(member_id, added_at);
    CREATE INDEX IF NOT EXISTS idx_admin_alerts_pending ON admin_alerts(notified_at, created_at);
    CREATE TABLE IF NOT EXISTS session_revocations (
      member_id TEXT PRIMARY KEY REFERENCES members(id),
      revoked_before INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_push_subscriptions_member ON push_subscriptions(member_id);
    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      read_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_notifications_member ON notifications(member_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS library_tracks (
      id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      title TEXT NOT NULL,
      artist TEXT NOT NULL,
      album TEXT NOT NULL,
      album_artist TEXT,
      date TEXT,
      genre TEXT,
      track_no INTEGER,
      disc_no INTEGER,
      duration_sec REAL,
      bit_rate INTEGER,
      sample_rate INTEGER,
      channels INTEGER,
      has_art INTEGER NOT NULL DEFAULT 0,
      has_lyrics INTEGER NOT NULL DEFAULT 0,
      lyrics TEXT NOT NULL DEFAULT '',
      ext TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      object_key TEXT NOT NULL UNIQUE,
      size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
      sha256 TEXT NOT NULL,
      added_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_library_tracks_member ON library_tracks(member_id, deleted_at, added_at DESC);
    CREATE INDEX IF NOT EXISTS idx_library_tracks_album ON library_tracks(member_id, album_artist, album);
    CREATE TABLE IF NOT EXISTS track_cache (
      track_id TEXT PRIMARY KEY REFERENCES library_tracks(id),
      cache_path TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      last_accessed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS passkeys (
      id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      public_key TEXT NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      transports TEXT,
      device_type TEXT,
      backed_up INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      last_used_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_passkeys_member ON passkeys(member_id);
    CREATE TABLE IF NOT EXISTS webauthn_challenges (
      id TEXT PRIMARY KEY,
      member_id TEXT,
      challenge TEXT NOT NULL,
      kind TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS simplex_link_requests (
      id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT
    );
    CREATE TABLE IF NOT EXISTS member_simplex_contacts (
      contact_id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_member_simplex_member ON member_simplex_contacts(member_id);
    INSERT OR IGNORE INTO member_simplex_contacts (contact_id, member_id, created_at)
      SELECT simplex_contact, id, created_at FROM members WHERE simplex_contact IS NOT NULL;
    CREATE TABLE IF NOT EXISTS used_altcha (
      signature TEXT PRIMARY KEY,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      token_hash TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_password_reset_expiry ON password_reset_tokens(expires_at);
    CREATE TABLE IF NOT EXISTS forgot_rate_limits (
      key TEXT PRIMARY KEY,
      last_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      actor_member_id TEXT,
      action TEXT NOT NULL,
      detail TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
    CREATE TABLE IF NOT EXISTS feedback (
      id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS announcements (
      id TEXT PRIMARY KEY,
      body TEXT NOT NULL,
      created_by TEXT,
      created_at TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS playlists (
      id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      name TEXT NOT NULL,
      comment TEXT NOT NULL DEFAULT '',
      public INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_playlists_member ON playlists(member_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS playlist_items (
      id TEXT PRIMARY KEY,
      playlist_id TEXT NOT NULL REFERENCES playlists(id),
      track_id TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      added_at TEXT NOT NULL,
      UNIQUE(playlist_id, track_id)
    );
    CREATE INDEX IF NOT EXISTS idx_playlist_items_playlist ON playlist_items(playlist_id, added_at);
    CREATE TABLE IF NOT EXISTS playlist_covers (
      playlist_id TEXT PRIMARY KEY REFERENCES playlists(id),
      mime TEXT NOT NULL,
      data BLOB NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS friendships (
      requester_id TEXT NOT NULL REFERENCES members(id),
      addressee_id TEXT NOT NULL REFERENCES members(id),
      status TEXT NOT NULL CHECK (status IN ('pending','accepted')),
      created_at TEXT NOT NULL,
      accepted_at TEXT,
      PRIMARY KEY (requester_id, addressee_id),
      CHECK (requester_id <> addressee_id)
    );
    CREATE INDEX IF NOT EXISTS idx_friendships_addressee ON friendships(addressee_id, status);
    CREATE INDEX IF NOT EXISTS idx_login_tokens_expiry ON login_tokens(expires_at);
    CREATE INDEX IF NOT EXISTS idx_channel_previews_expiry ON channel_previews(expires_at);
    CREATE TABLE IF NOT EXISTS subsonic_stars (
      member_id TEXT NOT NULL REFERENCES members(id),
      item_id TEXT NOT NULL,
      starred_at TEXT NOT NULL,
      PRIMARY KEY (member_id, item_id)
    );
    CREATE TABLE IF NOT EXISTS subsonic_ratings (
      member_id TEXT NOT NULL REFERENCES members(id),
      item_id TEXT NOT NULL,
      rating INTEGER NOT NULL CHECK (rating >= 0 AND rating <= 5),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (member_id, item_id)
    );
    CREATE TABLE IF NOT EXISTS subsonic_play_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id TEXT NOT NULL REFERENCES members(id),
      track_id TEXT NOT NULL REFERENCES library_tracks(id),
      played_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_subsonic_play_history_member ON subsonic_play_history(member_id, track_id, played_at DESC);
    CREATE TABLE IF NOT EXISTS subsonic_bookmarks (
      member_id TEXT NOT NULL REFERENCES members(id),
      track_id TEXT NOT NULL REFERENCES library_tracks(id),
      position_ms INTEGER NOT NULL,
      comment TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (member_id, track_id)
    );
    CREATE TABLE IF NOT EXISTS subsonic_playback_positions (
      member_id TEXT NOT NULL REFERENCES members(id),
      track_id TEXT NOT NULL REFERENCES library_tracks(id),
      position_ms INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (member_id, track_id)
    );
    CREATE TABLE IF NOT EXISTS subsonic_play_queue (
      member_id TEXT PRIMARY KEY REFERENCES members(id),
      current_id TEXT NOT NULL DEFAULT '',
      position_ms INTEGER NOT NULL DEFAULT 0,
      entry_ids TEXT NOT NULL DEFAULT '[]',
      changed_at TEXT NOT NULL,
      changed_by TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS subsonic_radio_stations (
      id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      name TEXT NOT NULL,
      stream_url TEXT NOT NULL,
      homepage_url TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_subsonic_bookmarks_member ON subsonic_bookmarks(member_id);
    CREATE INDEX IF NOT EXISTS idx_subsonic_radio_member ON subsonic_radio_stations(member_id);
    CREATE TABLE IF NOT EXISTS subsonic_shares (
      id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      description TEXT NOT NULL DEFAULT '',
      item_ids TEXT NOT NULL DEFAULT '[]',
      expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_visited_at TEXT,
      visit_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_subsonic_shares_member ON subsonic_shares(member_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS subsonic_chat_messages (
      id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      username TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_subsonic_chat_messages_time ON subsonic_chat_messages(created_at_ms, id);
    CREATE TABLE IF NOT EXISTS podcast_channels (
      id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      url TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'completed',
      error_message TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(member_id, url)
    );
    CREATE TABLE IF NOT EXISTS podcast_episodes (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL REFERENCES podcast_channels(id),
      guid TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      enclosure_url TEXT NOT NULL,
      published_at TEXT,
      duration_sec REAL,
      status TEXT NOT NULL DEFAULT 'new',
      stream_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(channel_id, enclosure_url)
    );
    CREATE INDEX IF NOT EXISTS idx_podcast_channels_member ON podcast_channels(member_id);
    CREATE INDEX IF NOT EXISTS idx_podcast_episodes_channel ON podcast_episodes(channel_id);
    INSERT OR IGNORE INTO added_tracks (id, member_id, job_id, url, title, artist, album, has_art, has_lyrics, added_at)
      SELECT i.id, j.member_id, i.job_id, i.url, COALESCE(i.title, ''), COALESCE(i.artist, ''), COALESCE(i.album, ''),
        i.has_art, i.has_lyrics, COALESCE(i.added_at, j.finished_at, j.created_at)
      FROM download_items i JOIN download_jobs j ON j.id = i.job_id
      WHERE i.status = 'done';
  `);
  ensureColumn(db, "library_tracks", "bit_rate", "INTEGER");
  ensureColumn(db, "library_tracks", "sample_rate", "INTEGER");
  ensureColumn(db, "library_tracks", "channels", "INTEGER");
  ensureColumn(db, "library_tracks", "disc_no", "INTEGER");
  ensureColumn(db, "playlists", "comment", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "playlists", "public", "INTEGER NOT NULL DEFAULT 1");
  migratePlaylistItems(db);
  ensureColumn(db, "playlist_items", "position", "INTEGER NOT NULL DEFAULT 0");
}

function migratePlaylistItems(db: DatabaseSync): void {
  const fks = db.prepare("PRAGMA foreign_key_list(playlist_items)").all() as { table: string }[];
  if (!fks.some((fk) => fk.table === "added_tracks")) return;
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec(`
      BEGIN;
      CREATE TABLE playlist_items_new (
        id TEXT PRIMARY KEY,
        playlist_id TEXT NOT NULL REFERENCES playlists(id),
        track_id TEXT NOT NULL,
        added_at TEXT NOT NULL,
        UNIQUE(playlist_id, track_id)
      );
      INSERT OR IGNORE INTO playlist_items_new (id, playlist_id, track_id, added_at)
        SELECT id, playlist_id, track_id, added_at FROM playlist_items;
      DROP TABLE playlist_items;
      ALTER TABLE playlist_items_new RENAME TO playlist_items;
      CREATE INDEX IF NOT EXISTS idx_playlist_items_playlist ON playlist_items(playlist_id, added_at);
      COMMIT;
    `);
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch {}
    throw err;
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
