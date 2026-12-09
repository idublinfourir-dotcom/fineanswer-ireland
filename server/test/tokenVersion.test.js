// Logins end when the password changes: every token carries the user's
// tokenVersion, and a password reset bumps it. Real routes, throwaway mongod,
// fake mailer.
const { test, before, after, beforeEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const { ObjectId } = require("mongodb");
const { startTestServer } = require("./testServer");

let srv;

before(async () => {
  srv = await startTestServer(mock);
});

after(() => srv?.stop());

beforeEach(async () => {
  await srv.collections.users.deleteMany({});
  srv.mail.mock.resetCalls();
});

const EMAIL = "s@example.com";
const signUpAndLogin = async () => {
  // Inserted directly so these tests don't depend on how sign-up works.
  await srv.collections.users.insertOne({
    name: "S",
    email: EMAIL,
    password: await require("bcryptjs").hash("original1", 4),
    authProvider: "email",
    emailVerified: true,
    isAdmin: false,
  });
  const res = await srv.call("POST", "/api/auth/login", { email: EMAIL, password: "original1" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.token;
};
const me = (token) => srv.call("GET", "/api/auth/me", undefined, token);
const resetPassword = async (newPassword) => {
  assert.equal((await srv.call("POST", "/api/auth/forgot-password", { email: EMAIL })).status, 200);
  const res = await srv.call("POST", "/api/auth/reset-password", {
    email: EMAIL,
    otp: srv.lastCode(EMAIL),
    newPassword,
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
};

test("a password reset ends every existing login", async () => {
  const laptop = await signUpAndLogin();
  const phone = (await srv.call("POST", "/api/auth/login", { email: EMAIL, password: "original1" })).body.token;
  assert.equal((await me(laptop)).status, 200);

  await resetPassword("new-pass1");

  assert.equal((await me(laptop)).status, 401);
  assert.equal((await me(phone)).status, 401);
  const fresh = await srv.call("POST", "/api/auth/login", { email: EMAIL, password: "new-pass1" });
  assert.equal((await me(fresh.body.token)).status, 200);
});

test("the shared token check (also used by payments) refuses an old login", async () => {
  const { userFromToken } = require("../middleware/auth");
  const token = await signUpAndLogin();
  assert.ok(await userFromToken(token));
  await resetPassword("new-pass1");
  assert.equal(await userFromToken(token), null);
});

test("logins issued before versions existed are refused, even on an untouched account", async () => {
  // The old Google sign-in could hand these out for any email, so none is trusted.
  const current = await signUpAndLogin();
  const { _id } = await srv.collections.users.findOne({ email: EMAIL });
  const old = jwt.sign({ userId: _id.toString() }, process.env.JWT_SECRET, { expiresIn: "30d" });
  assert.equal((await me(old)).status, 401);
  assert.equal((await me(current)).status, 200, "a login from the current code still works");
});

test("forged or malformed tokens are refused, never a server error", async () => {
  await signUpAndLogin();
  const { _id } = await srv.collections.users.findOne({ email: EMAIL });
  const sign = (claims, secret = process.env.JWT_SECRET) => jwt.sign(claims, secret);
  for (const token of [
    sign({ userId: _id.toString(), v: 1 }), // version from the future
    sign({ userId: _id.toString(), v: "0" }), // version that isn't a number
    sign({ userId: _id.toString(), v: 0 }, "some-other-secret"),
    sign({ userId: "not-an-id", v: 0 }),
    sign({ userId: { $ne: null }, v: 0 }),
    sign({ v: 0 }),
    sign({ userId: new ObjectId().toString(), v: 0 }), // no such user
    "garbage",
  ]) {
    assert.equal((await me(token)).status, 401, token);
  }
});

test("budget: checking a login is still 1 DB call", async (t) => {
  const token = await signUpAndLogin();
  let dbCalls = 0;
  for (const m of ["findOne", "findOneAndUpdate", "updateOne"]) {
    const original = srv.collections.users[m].bind(srv.collections.users);
    t.mock.method(srv.collections.users, m, (...args) => (dbCalls++, original(...args)));
  }
  const runs = 50;
  const start = performance.now();
  for (let i = 0; i < runs; i++) assert.equal((await me(token)).status, 200);
  const ms = performance.now() - start;
  assert.equal(dbCalls / runs, 1, `${dbCalls / runs} DB calls per check`);
  assert.ok(ms < 1000, `took ${ms.toFixed(0)}ms`);
});
