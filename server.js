const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { promisify } = require("node:util");
const {
  randomBytes,
  scrypt: scryptCallback,
  timingSafeEqual,
  createHash,
} = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const scrypt = promisify(scryptCallback);
const PUBLIC_DIR = path.join(__dirname, "public");
const DB_PATH = process.env.BASHIRO_DB_PATH || path.join(__dirname, "data", "bashiro.sqlite");
const COOKIE_NAME = "bashiro_session";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

function createDatabase(dbPath = DB_PATH) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      display_name TEXT NOT NULL,
      email TEXT NOT NULL COLLATE NOCASE UNIQUE,
      password_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      bio TEXT NOT NULL DEFAULT '',
      location TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS posts (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL DEFAULT '',
      image_data BLOB,
      image_type TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      CHECK(length(body) <= 2000)
    );
    CREATE TABLE IF NOT EXISTS likes (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY(user_id, post_id)
    );
    CREATE TABLE IF NOT EXISTS comments (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 1000),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY,
      sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 2000),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      CHECK(sender_id != recipient_id)
    );
    CREATE INDEX IF NOT EXISTS posts_created_at_idx ON posts(created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS comments_post_idx ON comments(post_id, created_at);
    CREATE INDEX IF NOT EXISTS messages_pair_idx ON messages(sender_id, recipient_id, id);
    CREATE INDEX IF NOT EXISTS messages_recipient_idx ON messages(recipient_id, id);
  `);
  return db;
}

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function parseCookies(header = "") {
  return Object.fromEntries(header.split(";").map((part) => {
    const separator = part.indexOf("=");
    if (separator < 0) return ["", ""];
    return [part.slice(0, separator).trim(), decodeURIComponent(part.slice(separator + 1).trim())];
  }).filter(([key]) => key));
}

function sendJson(res, status, value, headers = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  res.end(JSON.stringify(value));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let body = "";
    let tooLarge = false;
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      size += Buffer.byteLength(chunk);
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        return;
      }
      if (!tooLarge) body += chunk;
    });
    req.on("end", () => {
      if (tooLarge) {
        reject(Object.assign(new Error("Request body is too large"), { status: 413 }));
        return;
      }
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(Object.assign(new Error("Request body must be valid JSON"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    bio: user.bio,
    location: user.location,
    createdAt: user.created_at,
  };
}

function imageMatchesType(buffer, type) {
  if (type === "image/jpeg") return buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (type === "image/png") return buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (type === "image/gif") return buffer.subarray(0, 6).toString("ascii").match(/^GIF8[79]a$/) !== null;
  if (type === "image/webp") return buffer.length > 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP";
  return false;
}

function imageFromDataUrl(value) {
  if (typeof value !== "string" || value.length > 4_200_000) {
    throw Object.assign(new Error("Choose an image smaller than 3 MB"), { status: 400 });
  }
  const match = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(value);
  if (!match || !IMAGE_TYPES.has(match[1])) {
    throw Object.assign(new Error("Photo must be a JPEG, PNG, GIF, or WebP image"), { status: 400 });
  }
  const data = Buffer.from(match[2], "base64");
  if (data.length > 3 * 1024 * 1024 || !imageMatchesType(data, match[1])) {
    throw Object.assign(new Error("Photo is invalid or larger than 3 MB"), { status: 400 });
  }
  return { data, type: match[1] };
}

function createApp({ dbPath = DB_PATH } = {}) {
  const db = createDatabase(dbPath);
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      const method = req.method;
      const cookies = parseCookies(req.headers.cookie);
      let user = null;
      const sessionToken = cookies[COOKIE_NAME];
      if (sessionToken) {
        const session = db.prepare(`
          SELECT users.* FROM sessions
          JOIN users ON users.id = sessions.user_id
          WHERE sessions.token_hash = ? AND sessions.expires_at > ?
        `).get(hashToken(sessionToken), Math.floor(Date.now() / 1000));
        if (session) user = session;
      }

      const requireUser = () => {
        if (!user) throw Object.assign(new Error("Please sign in to continue"), { status: 401 });
        return user;
      };
      const body = async () => readJson(req);

      if (url.pathname.startsWith("/api/") && !["GET", "HEAD"].includes(method)) {
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) {
          throw Object.assign(new Error("Request origin is not allowed"), { status: 403 });
        }
      }

      if (method === "GET" && url.pathname === "/api/me") {
        return sendJson(res, 200, { user: user ? publicUser(user) : null });
      }

      if (method === "POST" && url.pathname === "/api/register") {
        const data = await body();
        const username = typeof data.username === "string" ? data.username.trim().toLowerCase() : "";
        const email = typeof data.email === "string" ? data.email.trim().toLowerCase() : "";
        const displayName = typeof data.displayName === "string" ? data.displayName.trim() : "";
        if (!/^[a-z0-9_]{3,24}$/.test(username)) throw Object.assign(new Error("Username must be 3–24 letters, numbers, or underscores"), { status: 400 });
        if (displayName.length < 1 || displayName.length > 60) throw Object.assign(new Error("Name must be 1–60 characters"), { status: 400 });
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw Object.assign(new Error("Enter a valid email address"), { status: 400 });
        if (typeof data.password !== "string" || data.password.length < 8 || data.password.length > 128) {
          throw Object.assign(new Error("Password must be 8–128 characters"), { status: 400 });
        }
        const salt = randomBytes(16).toString("hex");
        const passwordHash = (await scrypt(data.password, salt, 64)).toString("hex");
        let result;
        try {
          result = db.prepare(`
            INSERT INTO users (username, display_name, email, password_hash, salt)
            VALUES (?, ?, ?, ?, ?)
          `).run(username, displayName, email, passwordHash, salt);
        } catch (error) {
          if (error.errcode === 2067 || error.errcode === 1555) {
            throw Object.assign(new Error("That username or email is already in use"), { status: 409 });
          }
          throw error;
        }
        const token = randomBytes(32).toString("base64url");
        db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
          .run(hashToken(token), result.lastInsertRowid, Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS);
        const created = db.prepare("SELECT * FROM users WHERE id = ?").get(result.lastInsertRowid);
        return sendJson(res, 201, { user: publicUser(created) }, {
          "Set-Cookie": `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SECONDS}${process.env.NODE_ENV === "production" ? "; Secure" : ""}`,
        });
      }

      if (method === "POST" && url.pathname === "/api/login") {
        const data = await body();
        const identity = typeof data.identity === "string" ? data.identity.trim() : "";
        const account = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE").get(identity, identity);
        const supplied = typeof data.password === "string" ? data.password : "";
        const candidate = await scrypt(supplied, account?.salt || "bashiro-invalid-login-salt", 64);
        const correct = account && timingSafeEqual(candidate, Buffer.from(account.password_hash, "hex"));
        if (!correct) throw Object.assign(new Error("Username/email or password is incorrect"), { status: 401 });
        const token = randomBytes(32).toString("base64url");
        db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
          .run(hashToken(token), account.id, Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS);
        return sendJson(res, 200, { user: publicUser(account) }, {
          "Set-Cookie": `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SECONDS}${process.env.NODE_ENV === "production" ? "; Secure" : ""}`,
        });
      }

      if (method === "POST" && url.pathname === "/api/logout") {
        if (sessionToken) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(sessionToken));
        return sendJson(res, 200, { ok: true }, { "Set-Cookie": `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` });
      }

      if (method === "GET" && url.pathname === "/api/feed") {
        const viewerId = user?.id || 0;
        const posts = db.prepare(`
          SELECT posts.id, posts.user_id, posts.body, posts.image_type, posts.created_at,
            users.username, users.display_name,
            (SELECT COUNT(*) FROM likes WHERE likes.post_id = posts.id) AS like_count,
            EXISTS(SELECT 1 FROM likes WHERE likes.post_id = posts.id AND likes.user_id = ?) AS liked,
            (SELECT COUNT(*) FROM comments WHERE comments.post_id = posts.id) AS comment_count
          FROM posts JOIN users ON users.id = posts.user_id
          ORDER BY posts.created_at DESC, posts.id DESC LIMIT 50
        `).all(viewerId);
        return sendJson(res, 200, { posts: posts.map((post) => ({ ...post, imageUrl: post.image_type ? `/api/images/${post.id}` : null })) });
      }

      if (method === "POST" && url.pathname === "/api/posts") {
        const author = requireUser();
        const data = await body();
        const text = typeof data.body === "string" ? data.body.trim() : "";
        if (!text && !data.image) throw Object.assign(new Error("Write a message or add a photo"), { status: 400 });
        if (text.length > 2000) throw Object.assign(new Error("Posts can be up to 2,000 characters"), { status: 400 });
        const image = data.image ? imageFromDataUrl(data.image) : null;
        const result = db.prepare("INSERT INTO posts (user_id, body, image_data, image_type) VALUES (?, ?, ?, ?)")
          .run(author.id, text, image?.data || null, image?.type || null);
        return sendJson(res, 201, { id: result.lastInsertRowid });
      }

      const imageMatch = /^\/api\/images\/(\d+)$/.exec(url.pathname);
      if ((method === "GET" || method === "HEAD") && imageMatch) {
        const post = db.prepare("SELECT image_data, image_type FROM posts WHERE id = ?").get(imageMatch[1]);
        if (!post?.image_data) return sendJson(res, 404, { error: "Photo not found" });
        res.writeHead(200, {
          "Content-Type": post.image_type,
          "Content-Length": post.image_data.length,
          "Cache-Control": "public, max-age=86400",
          "X-Content-Type-Options": "nosniff",
        });
        return res.end(method === "HEAD" ? undefined : post.image_data);
      }

      const likeMatch = /^\/api\/posts\/(\d+)\/like$/.exec(url.pathname);
      if (method === "POST" && likeMatch) {
        const actor = requireUser();
        const post = db.prepare("SELECT id FROM posts WHERE id = ?").get(likeMatch[1]);
        if (!post) throw Object.assign(new Error("Post not found"), { status: 404 });
        const existing = db.prepare("SELECT 1 FROM likes WHERE user_id = ? AND post_id = ?").get(actor.id, post.id);
        if (existing) db.prepare("DELETE FROM likes WHERE user_id = ? AND post_id = ?").run(actor.id, post.id);
        else db.prepare("INSERT INTO likes (user_id, post_id) VALUES (?, ?)").run(actor.id, post.id);
        const count = db.prepare("SELECT COUNT(*) AS count FROM likes WHERE post_id = ?").get(post.id).count;
        return sendJson(res, 200, { liked: !existing, count });
      }

      const commentsMatch = /^\/api\/posts\/(\d+)\/comments$/.exec(url.pathname);
      if (method === "GET" && commentsMatch) {
        const comments = db.prepare(`
          SELECT comments.id, comments.body, comments.created_at, users.id AS user_id,
            users.username, users.display_name
          FROM comments JOIN users ON users.id = comments.user_id
          WHERE comments.post_id = ? ORDER BY comments.created_at, comments.id
        `).all(commentsMatch[1]);
        return sendJson(res, 200, { comments });
      }
      if (method === "POST" && commentsMatch) {
        const author = requireUser();
        const data = await body();
        const text = typeof data.body === "string" ? data.body.trim() : "";
        if (!text || text.length > 1000) throw Object.assign(new Error("Comments must be 1–1,000 characters"), { status: 400 });
        const post = db.prepare("SELECT id FROM posts WHERE id = ?").get(commentsMatch[1]);
        if (!post) throw Object.assign(new Error("Post not found"), { status: 404 });
        const result = db.prepare("INSERT INTO comments (user_id, post_id, body) VALUES (?, ?, ?)")
          .run(author.id, post.id, text);
        return sendJson(res, 201, { id: result.lastInsertRowid });
      }

      if (method === "PUT" && url.pathname === "/api/profile") {
        const account = requireUser();
        const data = await body();
        const displayName = typeof data.displayName === "string" ? data.displayName.trim() : "";
        const bio = typeof data.bio === "string" ? data.bio.trim() : "";
        const location = typeof data.location === "string" ? data.location.trim() : "";
        if (!displayName || displayName.length > 60) throw Object.assign(new Error("Name must be 1–60 characters"), { status: 400 });
        if (bio.length > 300 || location.length > 80) throw Object.assign(new Error("Bio or location is too long"), { status: 400 });
        db.prepare("UPDATE users SET display_name = ?, bio = ?, location = ? WHERE id = ?")
          .run(displayName, bio, location, account.id);
        return sendJson(res, 200, { user: publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(account.id)) });
      }

      if (method === "GET" && url.pathname === "/api/users") {
        const query = typeof url.searchParams.get("q") === "string" ? url.searchParams.get("q").trim() : "";
        const pattern = `%${query.slice(0, 40)}%`;
        const users = db.prepare(`
          SELECT id, username, display_name, bio, location, created_at FROM users
          WHERE (? = '' OR username LIKE ? OR display_name LIKE ?)
          AND (? = 0 OR id != ?)
          ORDER BY display_name COLLATE NOCASE LIMIT 20
        `).all(query, pattern, pattern, user?.id || 0, user?.id || 0);
        return sendJson(res, 200, { users: users.map(publicUser) });
      }

      const profileMatch = /^\/api\/users\/([a-zA-Z0-9_]{3,24})$/.exec(url.pathname);
      if (method === "GET" && profileMatch) {
        const profile = db.prepare("SELECT id, username, display_name, bio, location, created_at FROM users WHERE username = ?").get(profileMatch[1]);
        if (!profile) throw Object.assign(new Error("Profile not found"), { status: 404 });
        const posts = db.prepare(`
          SELECT posts.id, posts.body, posts.image_type, posts.created_at,
            (SELECT COUNT(*) FROM likes WHERE likes.post_id = posts.id) AS like_count,
            (SELECT COUNT(*) FROM comments WHERE comments.post_id = posts.id) AS comment_count
          FROM posts WHERE posts.user_id = ? ORDER BY posts.created_at DESC, posts.id DESC LIMIT 20
        `).all(profile.id).map((post) => ({ ...post, imageUrl: post.image_type ? `/api/images/${post.id}` : null }));
        return sendJson(res, 200, { user: publicUser(profile), posts });
      }

      if (method === "GET" && url.pathname === "/api/conversations") {
        const account = requireUser();
        const conversations = db.prepare(`
          SELECT users.id, users.username, users.display_name, users.bio, users.location, users.created_at,
            (SELECT body FROM messages WHERE
              (sender_id = users.id AND recipient_id = ?) OR (sender_id = ? AND recipient_id = users.id)
              ORDER BY id DESC LIMIT 1) AS last_message,
            (SELECT id FROM messages WHERE
              (sender_id = users.id AND recipient_id = ?) OR (sender_id = ? AND recipient_id = users.id)
              ORDER BY id DESC LIMIT 1) AS last_message_id
          FROM users
          WHERE users.id IN (
            SELECT sender_id FROM messages WHERE recipient_id = ?
            UNION SELECT recipient_id FROM messages WHERE sender_id = ?
          )
          ORDER BY last_message_id DESC
        `).all(account.id, account.id, account.id, account.id, account.id, account.id);
        return sendJson(res, 200, { conversations: conversations.map((item) => ({ ...publicUser(item), lastMessage: item.last_message })) });
      }

      const messagesMatch = /^\/api\/messages\/([a-zA-Z0-9_]{3,24})$/.exec(url.pathname);
      if (messagesMatch && (method === "GET" || method === "POST")) {
        const account = requireUser();
        const recipient = db.prepare("SELECT id FROM users WHERE username = ?").get(messagesMatch[1]);
        if (!recipient) throw Object.assign(new Error("User not found"), { status: 404 });
        if (recipient.id === account.id) throw Object.assign(new Error("You cannot message yourself"), { status: 400 });
        if (method === "GET") {
          const messages = db.prepare(`
            SELECT id, sender_id, recipient_id, body, created_at FROM messages
            WHERE (sender_id = ? AND recipient_id = ?) OR (sender_id = ? AND recipient_id = ?)
            ORDER BY id DESC LIMIT 100
          `).all(account.id, recipient.id, recipient.id, account.id).reverse();
          return sendJson(res, 200, { messages });
        }
        const data = await body();
        const text = typeof data.body === "string" ? data.body.trim() : "";
        if (!text || text.length > 2000) throw Object.assign(new Error("Messages must be 1–2,000 characters"), { status: 400 });
        const result = db.prepare("INSERT INTO messages (sender_id, recipient_id, body) VALUES (?, ?, ?)")
          .run(account.id, recipient.id, text);
        return sendJson(res, 201, { id: result.lastInsertRowid });
      }

      if ((method === "GET" || method === "HEAD") && url.pathname === "/") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
          "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
          "X-Content-Type-Options": "nosniff",
        });
        return res.end(method === "HEAD" ? undefined : fs.readFileSync(path.join(PUBLIC_DIR, "index.html")));
      }
      const assetMatch = /^\/(app\.js|styles\.css|favicon\.svg)$/.exec(url.pathname);
      if ((method === "GET" || method === "HEAD") && assetMatch) {
        res.writeHead(200, {
          "Content-Type": assetMatch[1].endsWith(".js")
            ? "text/javascript; charset=utf-8"
            : assetMatch[1].endsWith(".css") ? "text/css; charset=utf-8" : "image/svg+xml",
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
        });
        return res.end(method === "HEAD" ? undefined : fs.readFileSync(path.join(PUBLIC_DIR, assetMatch[1])));
      }
      return sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      if (res.headersSent || res.destroyed) return;
      const status = Number.isInteger(error.status) ? error.status : 500;
      if (status >= 500) console.error(error);
      return sendJson(res, status, { error: status >= 500 ? "Something went wrong" : error.message });
    }
  });
  return { server, db };
}

if (require.main === module) {
  const { server } = createApp();
  const port = Number(process.env.PORT) || 3000;
  server.listen(port, "0.0.0.0", () => console.log(`Bashiro is listening on http://localhost:${port}`));
}

module.exports = { createApp };
