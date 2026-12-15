const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createApp } = require("../server");

async function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bashiro-test-"));
  const { server, db } = createApp({ dbPath: path.join(directory, "test.sqlite") });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { baseUrl };
}

async function request(baseUrl, route, { cookie, method = "GET", data } = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(data ? { "Content-Type": "application/json" } : {}),
    },
    body: data ? JSON.stringify(data) : undefined,
  });
  const json = response.headers.get("content-type")?.includes("application/json") ? await response.json() : null;
  return { response, json, cookie: response.headers.get("set-cookie")?.split(";")[0] };
}

async function register(baseUrl, username, email = `${username}@example.com`) {
  return request(baseUrl, "/api/register", {
    method: "POST",
    data: { username, email, displayName: username[0].toUpperCase() + username.slice(1), password: "correct-horse-battery" },
  });
}

test("registration creates a persistent authenticated account and rejects duplicate identities", async (t) => {
  const { baseUrl } = await setup(t);
  const registered = await register(baseUrl, "mira");
  assert.equal(registered.response.status, 201);
  assert.equal(registered.json.user.username, "mira");
  assert.ok(registered.cookie);

  const current = await request(baseUrl, "/api/me", { cookie: registered.cookie });
  assert.equal(current.json.user.email, undefined);
  assert.equal(current.json.user.username, "mira");

  const duplicate = await register(baseUrl, "MIRA", "different@example.com");
  assert.equal(duplicate.response.status, 409);
});

test("profile edits, posts, photo-free likes, and comments are persisted behind authentication", async (t) => {
  const { baseUrl } = await setup(t);
  const registered = await register(baseUrl, "mira");
  const cookie = registered.cookie;

  const unauthorized = await request(baseUrl, "/api/posts", { method: "POST", data: { body: "No session" } });
  assert.equal(unauthorized.response.status, 401);

  const profile = await request(baseUrl, "/api/profile", {
    cookie, method: "PUT", data: { displayName: "Mira K", bio: "Loves small adventures", location: "Brighton" },
  });
  assert.equal(profile.json.user.displayName, "Mira K");
  assert.equal(profile.json.user.location, "Brighton");

  const created = await request(baseUrl, "/api/posts", { cookie, method: "POST", data: { body: "A sunny afternoon by the sea." } });
  assert.equal(created.response.status, 201);

  const liked = await request(baseUrl, `/api/posts/${created.json.id}/like`, { cookie, method: "POST", data: {} });
  assert.deepEqual(liked.json, { liked: true, count: 1 });
  const unliked = await request(baseUrl, `/api/posts/${created.json.id}/like`, { cookie, method: "POST", data: {} });
  assert.deepEqual(unliked.json, { liked: false, count: 0 });

  const comment = await request(baseUrl, `/api/posts/${created.json.id}/comments`, {
    cookie, method: "POST", data: { body: "This looks lovely!" },
  });
  assert.equal(comment.response.status, 201);
  const feed = await request(baseUrl, "/api/feed");
  assert.equal(feed.json.posts[0].body, "A sunny afternoon by the sea.");
  assert.equal(feed.json.posts[0].comment_count, 1);
  const comments = await request(baseUrl, `/api/posts/${created.json.id}/comments`);
  assert.equal(comments.json.comments[0].body, "This looks lovely!");

  const publicProfile = await request(baseUrl, "/api/users/mira");
  assert.equal(publicProfile.json.user.bio, "Loves small adventures");
  assert.equal(publicProfile.json.posts.length, 1);
});

test("login works with username or email and private messages require an account", async (t) => {
  const { baseUrl } = await setup(t);
  const first = await register(baseUrl, "mira");
  await register(baseUrl, "jonah");

  const login = await request(baseUrl, "/api/login", {
    method: "POST", data: { identity: "mira@example.com", password: "correct-horse-battery" },
  });
  assert.equal(login.response.status, 200);
  assert.equal(login.json.user.username, "mira");

  const unauthorized = await request(baseUrl, "/api/messages/jonah", { method: "POST", data: { body: "hello" } });
  assert.equal(unauthorized.response.status, 401);
  const sent = await request(baseUrl, "/api/messages/jonah", { cookie: first.cookie, method: "POST", data: { body: "Hey Jonah!" } });
  assert.equal(sent.response.status, 201);
  const conversation = await request(baseUrl, "/api/conversations", { cookie: first.cookie });
  assert.equal(conversation.json.conversations[0].username, "jonah");

  const rejected = await request(baseUrl, "/api/messages/mira", { cookie: first.cookie, method: "POST", data: { body: "Talking to myself" } });
  assert.equal(rejected.response.status, 400);
});

test("image uploads reject mismatched content and unsupported formats", async (t) => {
  const { baseUrl } = await setup(t);
  const { cookie } = await register(baseUrl, "mira");
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rS8AAAAASUVORK5CYII=";
  const created = await request(baseUrl, "/api/posts", {
    cookie,
    method: "POST",
    data: { body: "A tiny photo", image: `data:image/png;base64,${png}` },
  });
  assert.equal(created.response.status, 201);
  const photo = await fetch(`${baseUrl}/api/images/${created.json.id}`);
  assert.equal(photo.status, 200);
  assert.equal(photo.headers.get("content-type"), "image/png");
  assert.ok((await photo.arrayBuffer()).byteLength > 8);

  const invalid = await request(baseUrl, "/api/posts", {
    cookie,
    method: "POST",
    data: { body: "Not actually a photo", image: `data:image/png;base64,${Buffer.from("not a PNG").toString("base64")}` },
  });
  assert.equal(invalid.response.status, 400);
});

test("oversized JSON requests receive a clear 413 response", async (t) => {
  const { baseUrl } = await setup(t);
  const response = await fetch(`${baseUrl}/api/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "oversized", body: "x".repeat(5 * 1024 * 1024) }),
  });
  assert.equal(response.status, 413);
  assert.equal((await response.json()).error, "Request body is too large");
});
