// Account takeover paths: reading the reset OTP from open user lookups, query
// objects in place of emails or OTPs, and guessing the OTP. Real routes,
// throwaway mongod, fake mailer (nothing is sent).
const { test, before, after, beforeEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");
const { startTestServer } = require("./testServer");

let srv, collections, call, sendMail;

before(async () => {
  srv = await startTestServer(mock);
  ({ collections, call, mail: sendMail } = srv);
});

after(() => srv?.stop());

beforeEach(async () => {
  await collections.users.deleteMany({});
  sendMail.mock.resetCalls();
});

const EMAIL = "victim@example.com";
const signUp = async () => {
  const { id } = await srv.signUp(EMAIL, { name: "V" }, "original1");
  srv.mail.mock.resetCalls();
  return id;
};
const login = (password) => call("POST", "/api/auth/login", { email: EMAIL, password });
const requestReset = async () =>
  assert.equal((await call("POST", "/api/auth/forgot-password", { email: EMAIL })).status, 200);

test("user records can no longer be read without signing in", async () => {
  const id = await signUp();
  await requestReset();
  for (const url of [`/api/users/email/${EMAIL}`, `/api/users/${id}`, "/api/users/google/x"]) {
    const res = await call("GET", url);
    assert.ok(res.status === 404 || res.status === 401, `${url} -> ${res.status}`);
    assert.equal(JSON.stringify(res.body ?? {}).includes("resetOtp"), false, url);
  }
});

test("a query object cannot stand in for the reset OTP", async () => {
  await signUp();
  await requestReset();
  for (const otp of [{ $ne: null }, { $exists: true }, { $gt: "" }]) {
    const res = await call("POST", "/api/auth/reset-password", { email: EMAIL, otp, newPassword: "hacked1" });
    assert.equal(res.status, 400, JSON.stringify(otp));
  }
  assert.equal((await login("original1")).status, 200);
  assert.equal((await login("hacked1")).status, 401);
});

test("a query object cannot stand in for the email on login, forgot or reset", async () => {
  await signUp();
  await requestReset();
  const any = { $ne: null };
  assert.equal((await call("POST", "/api/auth/login", { email: any, password: "original1" })).status, 400);
  assert.equal((await call("POST", "/api/auth/forgot-password", { email: any })).status, 400);
  const { resetOtp } = await collections.users.findOne({ email: EMAIL });
  const res = await call("POST", "/api/auth/reset-password", { email: any, otp: resetOtp, newPassword: "hacked1" });
  assert.equal(res.status, 400);
  assert.equal((await login("original1")).status, 200);
});

test("the real reset flow still works with the emailed OTP", async () => {
  await signUp();
  await requestReset();
  const { resetOtp } = await collections.users.findOne({ email: EMAIL });
  assert.equal(
    (await call("POST", "/api/auth/reset-password", { email: EMAIL, otp: "000000", newPassword: "new-pass1" })).status,
    400,
  );
  const ok = await call("POST", "/api/auth/reset-password", { email: EMAIL, otp: resetOtp, newPassword: "new-pass1" });
  assert.equal(ok.status, 200);
  assert.equal((await login("new-pass1")).status, 200);
  assert.equal((await login("original1")).status, 401);
  // The OTP is single use.
  const again = await call("POST", "/api/auth/reset-password", { email: EMAIL, otp: resetOtp, newPassword: "x-pass12" });
  assert.equal(again.status, 400);
});

// ── Guessing the OTP ─────────────────────────────────────────────────────────

const reset = (otp, newPassword = "hacked1") =>
  call("POST", "/api/auth/reset-password", { email: EMAIL, otp, newPassword });
const storedUser = () => collections.users.findOne({ email: EMAIL });
const wrongFor = (otp) => (otp === "111111" ? "222222" : "111111");

test("an OTP allows 5 wrong guesses, then is dead even with the right code", async () => {
  await signUp();
  await requestReset();
  const { resetOtp } = await storedUser();
  for (let i = 0; i < 5; i++) assert.equal((await reset(wrongFor(resetOtp))).status, 400);
  assert.equal((await reset(resetOtp)).status, 400);
  assert.equal((await login("original1")).status, 200);
  assert.equal((await login("hacked1")).status, 401);
});

test("parallel guesses can't go past the limit", async () => {
  await signUp();
  await requestReset();
  const { resetOtp } = await storedUser();
  await Promise.all(Array.from({ length: 30 }, () => reset(wrongFor(resetOtp))));
  assert.equal((await storedUser()).resetOtpAttempts, 5);
  assert.equal((await reset(resetOtp)).status, 400);
});

test("one new OTP per minute, and a new OTP restores the guesses", async () => {
  await signUp();
  await requestReset();
  const first = (await storedUser()).resetOtp;
  for (let i = 0; i < 5; i++) await reset(wrongFor(first));

  // Within the minute: same reply, but no new code and no second email.
  await requestReset();
  assert.equal((await storedUser()).resetOtp, first);
  assert.equal(sendMail.mock.callCount(), 1);

  // A minute later a fresh code is issued with a fresh count.
  await collections.users.updateOne(
    { email: EMAIL },
    { $set: { resetOtpExpiry: new Date(Date.now() + 9 * 60 * 1000 - 1000) } },
  );
  await requestReset();
  const user = await storedUser();
  assert.equal(sendMail.mock.callCount(), 2);
  assert.equal(user.resetOtpAttempts, 0);
  assert.equal((await reset(user.resetOtp, "new-pass1")).status, 200);
  assert.equal((await login("new-pass1")).status, 200);
  assert.equal((await storedUser()).resetOtpAttempts, undefined, "cleared after use");
});

// Lets the once-a-minute limit pass, as if a minute went by.
const aMinuteLater = () =>
  collections.users.updateOne({ email: EMAIL }, { $set: { resetOtpExpiry: new Date(Date.now() + 9 * 60 * 1000 - 1000) } });

test("at most 5 reset codes a day, so at most 25 guesses a day", async () => {
  await signUp();
  for (let i = 0; i < 5; i++) {
    await requestReset();
    const { resetOtp } = await storedUser();
    for (let g = 0; g < 5; g++) assert.equal((await reset(wrongFor(resetOtp))).status, 400);
    await aMinuteLater();
  }
  assert.equal(sendMail.mock.callCount(), 5);

  // The 6th request looks the same to the caller, but no code is issued.
  await requestReset();
  assert.equal(sendMail.mock.callCount(), 5);
  const spent = await storedUser();
  assert.equal(spent.resetOtpSent, 5);
  assert.equal((await reset(spent.resetOtp, "new-pass1")).status, 400, "the last code is used up");

  // A day later codes flow again and the count starts over.
  await collections.users.updateOne(
    { email: EMAIL },
    { $set: { resetOtpSince: new Date(Date.now() - 24 * 60 * 60 * 1000 - 1000) } },
  );
  await requestReset();
  const fresh = await storedUser();
  assert.equal(sendMail.mock.callCount(), 6);
  assert.equal(fresh.resetOtpSent, 1);
  assert.equal((await reset(fresh.resetOtp, "new-pass1")).status, 200);
  assert.equal((await login("new-pass1")).status, 200);
});

test("parallel requests can't go past the daily cap", async () => {
  await signUp();
  await collections.users.updateOne(
    { email: EMAIL },
    { $set: { resetOtpSent: 4, resetOtpSince: new Date(), resetOtpExpiry: new Date(Date.now() - 1) } },
  );
  await Promise.all(Array.from({ length: 10 }, () => call("POST", "/api/auth/forgot-password", { email: EMAIL })));
  assert.equal(sendMail.mock.callCount(), 1);
  assert.equal((await storedUser()).resetOtpSent, 5);
});

test("an account with a code from before the daily cap gets a new code", async () => {
  await signUp();
  // Like a live record: an expired code from months ago, no counters.
  await collections.users.updateOne(
    { email: EMAIL },
    { $set: { resetOtp: "123456", resetOtpExpiry: new Date("2026-08-24") } },
  );
  await requestReset();
  const user = await storedUser();
  assert.equal(sendMail.mock.callCount(), 1);
  assert.equal(user.resetOtpSent, 1);
  assert.notEqual(user.resetOtp, "123456");
});

test("an OTP issued before the guess counter existed still works", async () => {
  await signUp();
  await collections.users.updateOne(
    { email: EMAIL },
    { $set: { resetOtp: "123456", resetOtpExpiry: new Date(Date.now() + 60_000) } },
  );
  assert.equal((await reset("123456", "new-pass1")).status, 200);
});

test("an expired OTP is refused", async () => {
  await signUp();
  await requestReset();
  const { resetOtp } = await storedUser();
  await collections.users.updateOne({ email: EMAIL }, { $set: { resetOtpExpiry: new Date(Date.now() - 1) } });
  assert.equal((await reset(resetOtp)).status, 400);
});

test("budget: a wrong guess is 1 DB call, no password hashing, under 20ms", async (t) => {
  await signUp();
  await requestReset();
  const { resetOtp } = await storedUser();
  let dbCalls = 0;
  for (const m of ["findOne", "findOneAndUpdate", "updateOne"]) {
    const original = collections.users[m].bind(collections.users);
    t.mock.method(collections.users, m, (...args) => (dbCalls++, original(...args)));
  }
  const hash = t.mock.method(bcrypt, "hash");

  const start = performance.now();
  for (let i = 0; i < 5; i++) assert.equal((await reset(wrongFor(resetOtp))).status, 400);
  const ms = (performance.now() - start) / 5;

  assert.equal(dbCalls / 5, 1, `${dbCalls / 5} DB calls per guess`);
  assert.equal(hash.mock.callCount(), 0);
  assert.ok(ms < 20, `${ms.toFixed(1)}ms per guess`);
});
