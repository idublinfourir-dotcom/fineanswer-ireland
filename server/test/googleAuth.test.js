// Integration, security and performance tests for Google sign-in, against the
// real Express routes and a throwaway local mongod. Firebase certs are faked.
const { test, before, after, beforeEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { PROJECT_ID, newKeyPair, signToken } = require("./fakeFirebase");
const { ADMIN_EMAIL: ADMIN, startTestServer } = require("./testServer");

let srv, collections, call, certCalls;

before(async () => {
  srv = await startTestServer(mock);
  ({ collections, call, certCalls } = srv);
});

after(() => srv?.stop());

beforeEach(async () => {
  await collections.users.deleteMany({});
});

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

test("links Google to an existing verified email/password account, keeping its password", async () => {
  const signup = await srv.signUp("alice@example.com", { name: "Alice" });
  const res = await googleLogin(signToken());
  assert.equal(res.status, 200);
  assert.equal(res.body.data._id, signup.id);
  assert.equal(res.body.data.googleId, "uid-alice");
  const pw = await call("POST", "/api/auth/login", { email: "alice@example.com", password: "secret123" });
  assert.equal(pw.status, 200);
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
  // Admin comes from the stored record; ADMIN_EMAIL is set in the harness and grants nothing.
  await collections.users.insertOne({ email: "boss@example.com", googleId: "uid-boss", isAdmin: true });
  const student = await googleLogin(signToken({ sub: "uid-admin-email", email: ADMIN }));
  const admin = await googleLogin(signToken({ sub: "uid-boss", email: "boss@example.com" }));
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
