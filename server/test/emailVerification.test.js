// Email sign-ups must prove they own the address before they can sign in,
// and someone who signed up first with another person's email can't keep the
// account. Real routes, throwaway mongod, fake mailer and Firebase certs.
const { test, before, after, beforeEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");
const { ObjectId } = require("mongodb");
const { signToken: signFirebaseToken } = require("./fakeFirebase");
const { startTestServer } = require("./testServer");

let srv, call, users;

before(async () => {
  srv = await startTestServer(mock);
  ({ call } = srv);
  users = srv.collections.users;
});

after(() => srv?.stop());

beforeEach(async () => {
  await users.deleteMany({});
  srv.mail.mock.resetCalls();
  srv.mail.mock.mockImplementation(async () => ({}));
});

const EMAIL = "owner@example.com";
const mailsTo = (to) => srv.mail.mock.calls.filter((c) => c.arguments[0].to === to).length;
const signUpOnly = (password = "secret123", email = EMAIL) =>
  call("POST", "/api/users", { name: "x", email, password });
const login = (password = "secret123", email = EMAIL) => call("POST", "/api/auth/login", { email, password });
const verify = (otp, password = "secret123", email = EMAIL) =>
  call("POST", "/api/auth/verify-email", { email, password, otp });
const me = (token) => call("GET", "/api/auth/me", undefined, token);
const googleLogin = (email, sub) =>
  call("POST", "/api/auth/google", { idToken: signFirebaseToken({ email, sub }) });
// Lets the once-a-minute limit pass, as if a minute went by.
const aMinuteLater = (field) =>
  users.updateOne({ email: EMAIL }, { $set: { [field]: new Date(Date.now() + 9 * 60 * 1000 - 1000) } });
const insertAdmin = () =>
  users.insertOne({ email: "boss@example.com", authProvider: "google", googleId: "uid-boss", isAdmin: true });
const SECRETS = /password|Otp|tokenVersion/;

// ── Sign-up ──────────────────────────────────────────────────────────────────

test("sign-up emails a code and returns no login, no account data and no code", async () => {
  const res = await signUpOnly();
  assert.equal(res.status, 201);
  assert.equal(res.body.needsVerification, true);
  assert.equal(res.body.token, undefined);
  assert.equal(res.body.data, undefined);
  const code = srv.lastCode(EMAIL);
  assert.match(code, /^\d{6}$/);
  assert.equal(JSON.stringify(res.body).includes(code), false);
  assert.match(srv.mail.mock.calls[0].arguments[0].subject, /Verify your email/);
  assert.equal((await users.findOne({ email: EMAIL })).emailVerified, false);
});

test("sign-up input must be plain text, and an email can only be used once", async () => {
  for (const body of [
    { name: "x", email: { $ne: null }, password: "secret123" },
    { name: { $ne: null }, email: EMAIL, password: "secret123" },
    { name: "x", email: EMAIL, password: { $ne: null } },
    { name: "x", email: EMAIL, password: "short" },
    { name: "x", email: EMAIL, password: "secret123", authProvider: "google" },
  ]) {
    assert.equal((await call("POST", "/api/users", body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await signUpOnly()).status, 201);
  assert.equal((await signUpOnly("other123")).status, 400);
  assert.equal(await users.countDocuments(), 1);
});

test("if the email can't be sent, sign-up says so and the next login sends a new code", async () => {
  srv.mail.mock.mockImplementationOnce(async () => {
    throw new Error("SMTP down");
  });
  const res = await signUpOnly();
  assert.equal(res.status, 500);
  assert.equal((await users.findOne({ email: EMAIL })).verifyOtp, undefined, "no code left behind");
  assert.equal((await login()).status, 403);
  assert.equal(mailsTo(EMAIL), 2);
  assert.equal((await verify(srv.lastCode(EMAIL))).status, 200);
});

// ── Signing in before and after verifying ────────────────────────────────────

test("an unverified account can't sign in; the right password gets a new code at most once a minute", async () => {
  await signUpOnly();
  const res = await login();
  assert.equal(res.status, 403);
  assert.equal(res.body.needsVerification, true);
  assert.equal(res.body.token, undefined);
  assert.equal(mailsTo(EMAIL), 1, "no second code within the minute");

  await aMinuteLater("verifyOtpExpiry");
  assert.equal((await login()).status, 403);
  assert.equal(mailsTo(EMAIL), 2);

  const wrong = await login("wrong-pass");
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.needsVerification, undefined, "a wrong password learns nothing");
});

test("the code and password give a working login, and the code is then gone", async () => {
  await signUpOnly();
  const res = await verify(srv.lastCode(EMAIL));
  assert.equal(res.status, 200);
  assert.equal((await me(res.body.token)).status, 200);
  const user = await users.findOne({ email: EMAIL });
  assert.equal(user.emailVerified, true);
  assert.equal(user.verifyOtp, undefined);
  assert.equal((await login()).status, 200);
});

test("the code alone verifies nothing: the account's own password is needed", async () => {
  await signUpOnly("squatter1"); // someone else signs up with the owner's email
  const code = srv.lastCode(EMAIL); // the owner reads it in their inbox
  for (const password of ["owner-pass1", "secret123"]) {
    const res = await verify(code, password);
    assert.equal(res.status, 401);
    assert.equal(res.body.token, undefined);
  }
  const user = await users.findOne({ email: EMAIL });
  assert.equal(user.emailVerified, false);
  assert.equal(user.verifyOtpAttempts, 0, "a wrong password spends no code attempt");
});

test("5 wrong codes end the code, even for the right password", async () => {
  await signUpOnly();
  const code = srv.lastCode(EMAIL);
  const wrongCode = code === "111111" ? "222222" : "111111";
  for (let i = 0; i < 5; i++) assert.equal((await verify(wrongCode)).status, 400);
  assert.equal((await verify(code)).status, 400);
  await Promise.all(Array.from({ length: 10 }, () => verify(wrongCode)));
  assert.equal((await users.findOne({ email: EMAIL })).verifyOtpAttempts, 5);

  await aMinuteLater("verifyOtpExpiry");
  await login();
  assert.equal((await verify(srv.lastCode(EMAIL))).status, 200);
});

test("at most 5 verification codes a day", async () => {
  await signUpOnly(); // code 1
  for (let i = 2; i <= 5; i++) {
    await aMinuteLater("verifyOtpExpiry");
    assert.equal((await login()).status, 403);
  }
  assert.equal(mailsTo(EMAIL), 5);
  await aMinuteLater("verifyOtpExpiry");
  assert.equal((await login()).status, 403);
  assert.equal(mailsTo(EMAIL), 5, "no 6th code in the same day");
  assert.equal((await verify(srv.lastCode(EMAIL))).status, 200, "the last code sent still works");
});

test("a code only counts for the account whose password matched", async () => {
  // Two records with one email (possible before a unique index): the
  // attacker knows the first one's password, the second one has a code.
  const hash = await bcrypt.hash("secret123", 4);
  const { insertedId: mine } = await users.insertOne({ email: EMAIL, password: hash, emailVerified: false });
  const other = {
    email: EMAIL, password: await bcrypt.hash("theirs99", 4), emailVerified: false,
    verifyOtp: "123456", verifyOtpExpiry: new Date(Date.now() + 60_000), verifyOtpAttempts: 0,
  };
  const { insertedId: theirs } = await users.insertOne(other);

  assert.equal((await verify("123456")).status, 400);
  assert.equal((await users.findOne({ _id: mine })).emailVerified, false);
  assert.equal((await users.findOne({ _id: theirs })).verifyOtpAttempts, 0, "their code wasn't touched");
});

test("hostile input on verify-email is refused", async () => {
  await signUpOnly();
  for (const body of [
    {},
    { email: EMAIL, password: "secret123", otp: { $ne: null } },
    { email: { $ne: null }, password: "secret123", otp: "123456" },
    { email: EMAIL, password: { $ne: null }, otp: "123456" },
  ]) {
    assert.equal((await call("POST", "/api/auth/verify-email", body)).status, 400, JSON.stringify(body));
  }
});

// ── Someone signed up first with your email ──────────────────────────────────

test("Google sign-in takes over an unverified account: the old password and logins stop working", async () => {
  // A squat from before verification existed: password, no flag, a live login.
  const { insertedId } = await users.insertOne({
    name: "squatter", email: EMAIL, authProvider: "email",
    password: await bcrypt.hash("squatter1", 4), isAdmin: false,
  });
  const squatterToken = require("../middleware/auth").signToken({ _id: insertedId });
  assert.equal((await me(squatterToken)).status, 200);

  const owner = await googleLogin(EMAIL, "uid-owner");
  assert.equal(owner.status, 200);
  assert.equal(owner.body.data._id, String(insertedId));

  assert.equal((await me(squatterToken)).status, 401);
  assert.notEqual((await login("squatter1")).status, 200);
  assert.equal((await me(owner.body.token)).status, 200);
  const user = await users.findOne({ _id: insertedId });
  assert.equal(user.emailVerified, true);
  assert.equal(user.password, undefined);
});

test("same for an account linked to Google under the old code without verifying", async () => {
  const { insertedId } = await users.insertOne({
    name: "squatter", email: EMAIL, authProvider: "google", googleId: "uid-owner",
    password: await bcrypt.hash("squatter1", 4), isAdmin: false,
  });
  const squatterToken = require("../middleware/auth").signToken({ _id: insertedId });

  const owner = await googleLogin(EMAIL, "uid-owner");
  assert.equal(owner.status, 200);
  assert.equal((await me(squatterToken)).status, 401);
  assert.notEqual((await login("squatter1")).status, 200);
  assert.equal((await users.findOne({ _id: insertedId })).password, undefined);
});

test("a verified account keeps its password when Google signs in", async () => {
  await srv.signUp(EMAIL);
  const before = (await login()).body.token;
  assert.equal((await googleLogin(EMAIL, "uid-owner")).status, 200);
  assert.equal((await googleLogin(EMAIL, "uid-owner")).status, 200, "found by Google ID the second time");
  assert.equal((await login()).status, 200);
  assert.equal((await me(before)).status, 200, "existing logins carry on");
});

test("a password reset claims an unverified account and verifies it", async () => {
  await signUpOnly("squatter1");
  srv.mail.mock.resetCalls();
  assert.equal((await call("POST", "/api/auth/forgot-password", { email: EMAIL })).status, 200);
  const reset = await call("POST", "/api/auth/reset-password", {
    email: EMAIL, otp: srv.lastCode(EMAIL), newPassword: "owner-pass1",
  });
  assert.equal(reset.status, 200);
  assert.equal((await login("owner-pass1")).status, 200);
  assert.equal((await login("squatter1")).status, 401);
});

test("accounts from before verification verify at their next password login", async () => {
  await users.insertOne({
    name: "old", email: EMAIL, authProvider: "email",
    password: await bcrypt.hash("secret123", 4), isAdmin: false,
  });
  assert.equal((await login()).status, 403);
  assert.equal((await verify(srv.lastCode(EMAIL))).status, 200);
  assert.equal((await login()).status, 200);
});

// ── Admins ───────────────────────────────────────────────────────────────────

test("the live admin's record shape keeps working: Google sign-in, admin pages, promoting", async () => {
  await insertAdmin(); // Google account, no emailVerified flag, no password
  const boss = await googleLogin("boss@example.com", "uid-boss");
  assert.equal(boss.status, 200);
  assert.equal(boss.body.isAdmin, true);
  assert.equal((await call("GET", "/api/users", undefined, boss.body.token)).status, 200);
  const student = await srv.signUp("s@example.com");
  assert.equal((await call("PUT", `/api/users/${student.id}/role`, { isAdmin: true }, boss.body.token)).status, 200);
});

test("the live admin as it is now (Google, a reset password, never verified) gets back in with Google", async () => {
  const { insertedId } = await users.insertOne({
    email: "boss@example.com", authProvider: "google", googleId: "uid-boss", isAdmin: true,
    password: await bcrypt.hash("reset-today1", 4), tokenVersion: 2,
  });
  const oldLogin = require("../middleware/auth").signToken({ _id: insertedId, tokenVersion: 2 });

  // The password alone no longer signs in: it asks for a code first.
  assert.equal((await login("reset-today1", "boss@example.com")).status, 403);

  const boss = await googleLogin("boss@example.com", "uid-boss");
  assert.equal(boss.status, 200);
  assert.equal(boss.body.isAdmin, true);
  assert.equal((await call("GET", "/api/users", undefined, boss.body.token)).status, 200);
  const stored = await users.findOne({ _id: insertedId });
  assert.equal(stored.isAdmin, true);
  assert.equal(stored.emailVerified, true);
  assert.equal(stored.password, undefined, "the unverified password is removed");
  assert.equal((await me(oldLogin)).status, 401, "logins from before are ended");
});

test("only verified accounts can be made admin", async () => {
  await insertAdmin();
  const boss = (await googleLogin("boss@example.com", "uid-boss")).body.token;
  const setRole = (id, isAdmin) => call("PUT", `/api/users/${id}/role`, { isAdmin }, boss);

  await signUpOnly();
  const unverified = await users.findOne({ email: EMAIL });
  const res = await setRole(unverified._id, true);
  assert.equal(res.status, 400);
  assert.match(res.body.message, /verified/);
  assert.equal((await users.findOne({ email: EMAIL })).isAdmin, false);
  assert.equal((await setRole(unverified._id, false)).status, 200, "demoting is always allowed");

  const google = await googleLogin("g@example.com", "uid-g");
  assert.equal((await setRole(google.body.data._id, true)).status, 200);
  assert.equal((await setRole(new ObjectId(), true)).status, 404);
});

test("a Google account from the old sign-in can be made admin only after signing in again", async () => {
  await insertAdmin();
  const boss = (await googleLogin("boss@example.com", "uid-boss")).body.token;
  // Created by the old, unchecked Google endpoint: no password, never verified.
  const { insertedId } = await users.insertOne({ email: "old@example.com", authProvider: "google", googleId: "uid-old", isAdmin: false });
  const promote = () => call("PUT", `/api/users/${insertedId}/role`, { isAdmin: true }, boss);

  const refused = await promote();
  assert.equal(refused.status, 400);
  assert.match(refused.body.message, /sign in again/);
  assert.equal((await users.findOne({ _id: insertedId })).isAdmin, false);

  assert.equal((await googleLogin("old@example.com", "uid-old")).status, 200);
  assert.equal((await promote()).status, 200);
});

test("no response carries a password, a code or the token version", async () => {
  await insertAdmin();
  const boss = (await googleLogin("boss@example.com", "uid-boss")).body.token;
  const student = await srv.signUp("s@example.com");
  // Pending codes on both accounts.
  await call("POST", "/api/auth/forgot-password", { email: "s@example.com" });
  await signUpOnly();

  const responses = [
    await verify(srv.lastCode(EMAIL)),
    await login("secret123", "s@example.com"),
    await me(student.token),
    await call("PUT", "/api/users/me/profile", { name: "y" }, student.token),
    await call("GET", "/api/users", undefined, boss),
    await call("PUT", `/api/users/${student.id}/role`, { isAdmin: true }, boss),
    await googleLogin("boss@example.com", "uid-boss"),
  ];
  for (const r of responses) {
    assert.equal(r.status, 200);
    assert.doesNotMatch(JSON.stringify(r.body), SECRETS);
  }
});

// ── Budget ───────────────────────────────────────────────────────────────────

test("budget: sign-up is 3 DB calls and verifying 3, both under 300ms", async (t) => {
  let dbCalls = 0;
  for (const m of ["findOne", "insertOne", "updateOne", "findOneAndUpdate"]) {
    const original = users[m].bind(users);
    t.mock.method(users, m, (...args) => (dbCalls++, original(...args)));
  }
  let start = performance.now();
  assert.equal((await signUpOnly()).status, 201);
  const signUpMs = performance.now() - start;
  assert.equal(dbCalls, 3, `${dbCalls} DB calls to sign up`);

  dbCalls = 0;
  start = performance.now();
  assert.equal((await verify(srv.lastCode(EMAIL))).status, 200);
  const verifyMs = performance.now() - start;
  assert.equal(dbCalls, 3, `${dbCalls} DB calls to verify`);
  assert.ok(signUpMs < 300 && verifyMs < 300, `sign-up ${signUpMs.toFixed(0)}ms, verify ${verifyMs.toFixed(0)}ms`);
});
