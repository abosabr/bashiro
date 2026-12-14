# Bashiro

Bashiro is a full-stack social network for sharing moments and staying close to your people. It includes account registration and sign-in, editable profiles, a photo-enabled feed, likes, comments, people search, and private one-to-one messaging.

## Run locally

Requires Node.js 22.5 or newer (uses Node's built-in SQLite module; no third-party packages are needed).

```sh
npm start
```

Open [http://localhost:3000](http://localhost:3000). Create an account to start using the app. SQLite data is stored in `data/bashiro.sqlite`; set `BASHIRO_DB_PATH` to use another file and `PORT` to change the server port.

For production, run behind HTTPS, set `NODE_ENV=production` so session cookies are marked secure, and back up the SQLite database. This MVP stores uploaded photos in SQLite (JPEG, PNG, GIF, or WebP, up to 3 MB each) and refreshes open chats every three seconds.

## Tests

```sh
npm test
```
