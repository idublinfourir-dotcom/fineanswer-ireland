// Account takeover paths: reading the reset OTP from open user lookups, and
// query objects in place of emails or OTPs. Real routes, throwaway mongod,
// fake mailer (nothing is sent).
const { test, before, after, beforeEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const nodemailer = require("nodemailer");
const { startTestServer } = require("./testServer");

let srv, collections, call;

before(async () => {
  Object.assign(process.env, { SMTP_USER: "test@example.com", SMTP_PASS: "test" });
  mock.method(nodemailer, "createTransport", () => ({ sendMail: async () => ({}) }));
  srv = await startTestServer(mock);
  ({ collections, call } = srv);
});

after(() => srv?.stop());

beforeEach(async () => {
  await collections.users.deleteMany({});
});

const EMAIL = "victim@example.com";
const signUp = async () => {
  const res = await call("POST", "/api/users", { name: "V", email: EMAIL, password: "original1" });
  assert.equal(res.status, 201);
  return res.body.data._id;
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
