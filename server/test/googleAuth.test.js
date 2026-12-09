// Integration, security and performance tests for Google sign-in, against the
// real Express routes and a throwaway local mongod. Firebase certs are faked.
const { test, before, after, beforeEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { PROJECT_ID, newKeyPair, signToken, stubFetch } = require("./fakeFirebase");

const ADMIN = "admin@example.com";
let mongod, dbDir, server, base, collections, client, certCalls;

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const startMongod = async () => {
  const port = await freePort();
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "fa-test-mongo-"));
  mongod = spawn("mongod", ["--dbpath", dbDir, "--port", String(port), "--bind_ip", "127.0.0.1"]);
  await new Promise((resolve, reject) => {
    mongod.on("error", reject);
    mongod.on("exit", (code) => reject(new Error(`mongod exited with ${code}`)));
    mongod.stdout.on("data", (d) => String(d).includes("Waiting for connections") && resolve());
  });
  return `mongodb://127.0.0.1:${port}`;
};

before(async () => {
  process.env.MONGODB_URI = await startMongod();
  // Guard: never run these tests against a real database.
  assert.match(process.env.MONGODB_URI, /^mongodb:\/\/127\.0\.0\.1:\d+$/);
  Object.assign(process.env, {
    NODE_ENV: "test",
    JWT_SECRET: "test-secret",
    ADMIN_EMAIL: ADMIN,
    FIREBASE_PROJECT_ID: PROJECT_ID,
  });

  const db = require("../config/db");
  ({ collections, client } = db);
  const log = console.log;
  console.log = () => {};
  await db.connectDB();
  console.log = log;

  const express = require("express");
  const app = express();
  app.use(express.json());
  app.use("/api/auth", require("../routes/auth"));
  app.use("/api/users", require("../routes/users"));
  app.use((err, _req, res, _next) => res.status(500).json({ success: false, message: "Server error" }));
  await new Promise((r) => (server = app.listen(0, "127.0.0.1", r)));
  base = `http://127.0.0.1:${server.address().port}`;
  certCalls = stubFetch({ mock }, { allowedOrigin: base });
});

after(async () => {
  mock.restoreAll();
  server?.close();
  await client?.close();
  mongod?.kill();
  await new Promise((r) => (mongod ? mongod.once("exit", r) : r()));
  fs.rmSync(dbDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await collections.users.deleteMany({});
});

const call = async (method, url, body, token) => {
  const res = await fetch(base + url, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};
const googleLogin = (idToken, extra = {}) => call("POST", "/api/auth/google", { idToken, ...extra });

// ── Integration ─────────────────────────────────────────────────────────────

test("verified Google sign-in creates the user and issues a working session", async () => {
  const res = await googleLogin(signToken());
  assert.equal(res.status, 200);
  assert.equal(res.body.isAdmin, false);
  assert.equal(res.body.data.email, "alice@example.com");
  assert.equal(res.body.data.googleId, "uid-alice");

  const me = await call("GET", "/api/auth/me", undefined, res.body.token);
  assert.equal(me.status, 200);
  assert.equal(me.body.data.email, "alice@example.com");
});

test("signing in again finds the same user", async () => {
  const first = await googleLogin(signToken());
  const second = await googleLogin(signToken());
  assert.equal(second.body.data._id, first.body.data._id);
  assert.equal(await collections.users.countDocuments(), 1);
});

test("links Google to an existing email/password account with the same verified email", async () => {
  const signup = await call("POST", "/api/users", {
    name: "Alice",
    email: "alice@example.com",
    password: "secret123",
  });
  assert.equal(signup.status, 201);
  const res = await googleLogin(signToken());
  assert.equal(res.status, 200);
  assert.equal(res.body.data._id, signup.body.data._id);
  assert.equal(res.body.data.googleId, "uid-alice");
});

// ── Security ────────────────────────────────────────────────────────────────

test("rejects requests without a usable idToken", async () => {
  for (const body of [undefined, {}, { idToken: "" }, { idToken: { $ne: null } }, { idToken: 42 }]) {
    const res = await call("POST", "/api/auth/google", body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.token, undefined);
  }
});

test("the old body-only request no longer logs anyone in", async () => {
  await collections.users.insertOne({ email: ADMIN, googleId: "uid-admin", isAdmin: true });
  for (const googleId of ["made-up", { $ne: null }]) {
    const res = await call("POST", "/api/auth/google", { email: ADMIN, googleId });
    assert.equal(res.status, 400);
    assert.equal(res.body.token, undefined);
  }
});

test("rejects forged, expired and wrong-project tokens", async () => {
  const forged = {
    "other key": signToken({ email: ADMIN, sub: "x" }, { privateKey: newKeyPair().privateKey }),
    expired: signToken({ email: ADMIN, iat: Math.floor(Date.now() / 1000) - 7200 }, { expiresIn: "1s" }),
    "other project": signToken({ email: ADMIN, aud: "other-project" }),
    garbage: "a.b.c",
  };
  for (const [name, token] of Object.entries(forged)) {
    const res = await googleLogin(token);
    assert.equal(res.status, 401, name);
    assert.equal(res.body.token, undefined, name);
  }
  assert.equal(await collections.users.countDocuments(), 0);
});

test("rejects genuine tokens without a Google-verified email", async () => {
  const cases = {
    "password provider": signToken({ email: ADMIN, firebase: { sign_in_provider: "password" } }),
    "email not verified": signToken({ email: ADMIN, email_verified: false }),
    "no email": signToken({ email: undefined }),
  };
  for (const [name, token] of Object.entries(cases)) {
    const res = await googleLogin(token);
    assert.equal(res.status, 401, name);
    assert.equal(res.body.token, undefined, name);
  }
  assert.equal(await collections.users.countDocuments(), 0);
});

test("ignores identity fields sent in the body", async () => {
  const res = await googleLogin(signToken(), { email: ADMIN, googleId: { $ne: null }, isAdmin: true });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.email, "alice@example.com");
  assert.equal(res.body.isAdmin, false);
});

test("refuses a Google account linked to a different email by the old endpoint", async () => {
  await collections.users.insertOne({ email: ADMIN, googleId: "uid-attacker", isAdmin: true });
  const res = await googleLogin(signToken({ sub: "uid-attacker", email: "attacker@example.com" }));
  assert.equal(res.status, 403);
  assert.equal(res.body.token, undefined);
});

test("fails closed when FIREBASE_PROJECT_ID is missing", async () => {
  delete process.env.FIREBASE_PROJECT_ID;
  try {
    const res = await googleLogin(signToken());
    assert.equal(res.status, 500);
    assert.equal(res.body.token, undefined);
  } finally {
    process.env.FIREBASE_PROJECT_ID = PROJECT_ID;
  }
});

test("POST /api/users refuses Google sign-up, so no session without proof", async () => {
  for (const email of [ADMIN, "victim@example.com"]) {
    const res = await call("POST", "/api/users", {
      name: "x",
      email,
      authProvider: "google",
      googleId: "uid-attacker",
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.token, undefined);
  }
  assert.equal(await collections.users.countDocuments(), 0);
});

test("roles: anonymous, student and admin on an admin-only route", async () => {
  const student = await googleLogin(signToken());
  const admin = await googleLogin(signToken({ sub: "uid-admin", email: ADMIN }));
  assert.equal(student.body.isAdmin, false);
  assert.equal(admin.body.isAdmin, true);

  assert.equal((await call("GET", "/api/users")).status, 401);
  assert.equal((await call("GET", "/api/users", undefined, student.body.token)).status, 403);
  assert.equal((await call("GET", "/api/users", undefined, admin.body.token)).status, 200);
});

// ── Performance ─────────────────────────────────────────────────────────────

test("budget: 50 repeat sign-ins take under 1.5s, at most 3 DB calls each and no extra cert downloads", async (t) => {
  await googleLogin(signToken({ picture: "https://example.com/a.png" }));
  const certsBefore = certCalls.certs;
  let dbCalls = 0;
  for (const m of ["findOne", "updateOne", "insertOne"]) {
    const original = collections.users[m].bind(collections.users);
    t.mock.method(collections.users, m, (...args) => (dbCalls++, original(...args)));
  }

  const runs = 50;
  const start = performance.now();
  for (let i = 0; i < runs; i++) {
    const res = await googleLogin(signToken({ picture: "https://example.com/a.png" }));
    assert.equal(res.status, 200);
  }
  const ms = performance.now() - start;

  assert.ok(ms < 1500, `took ${ms.toFixed(0)}ms`);
  assert.ok(dbCalls / runs <= 3, `${dbCalls / runs} DB calls per sign-in`);
  assert.equal(certCalls.certs, certsBefore);
});
