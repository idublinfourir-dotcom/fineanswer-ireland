// Starts a throwaway local mongod and the real auth/users/upload/documents
// routes on a random port. Firebase certs, S3, the document proxy's fetches and
// the mailer are faked; any other outside request fails the test.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { PROJECT_ID, stubFetch } = require("./fakeFirebase");

// Kept set on purpose: admin must come from the user record, never this env var.
const ADMIN_EMAIL = "admin@example.com";

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

async function startTestServer(mock) {
  const port = await freePort();
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "fa-test-mongo-"));
  const mongod = spawn("mongod", ["--dbpath", dbDir, "--port", String(port), "--bind_ip", "127.0.0.1"]);
  await new Promise((resolve, reject) => {
    mongod.on("error", reject);
    mongod.on("exit", (code) => reject(new Error(`mongod exited with ${code}`)));
    mongod.stdout.on("data", (d) => String(d).includes("Waiting for connections") && resolve());
  });

  Object.assign(process.env, {
    MONGODB_URI: `mongodb://127.0.0.1:${port}`,
    NODE_ENV: "test",
    JWT_SECRET: "test-secret",
    ADMIN_EMAIL,
    FIREBASE_PROJECT_ID: PROJECT_ID,
    AWS_REGION: "eu-west-1",
    AWS_ACCESS_KEY_ID: "AKIDTESTONLY",
    AWS_SECRET_ACCESS_KEY: "test-only",
    AWS_BUCKET_NAME: "test-bucket",
    SMTP_USER: "test@example.com",
    SMTP_PASS: "test",
  });
  // Mail is captured, never sent: mail.mock.calls[i].arguments[0] is the message.
  const mail = mock.fn(async () => ({}));
  mock.method(require("nodemailer"), "createTransport", () => ({ sendMail: mail }));
  // Guard: never run these tests against a real database.
  assert.match(process.env.MONGODB_URI, /^mongodb:\/\/127\.0\.0\.1:\d+$/);

  const db = require("../config/db");
  const log = console.log;
  console.log = () => {};
  await db.connectDB();
  console.log = log;

  const express = require("express");
  const app = express();
  app.use(express.json());
  app.use("/api/auth", require("../routes/auth"));
  app.use("/api/users", require("../routes/users"));
  app.use("/api/upload", require("../routes/upload"));
  app.use("/api/documents", require("../routes/documents"));
  app.use((err, _req, res, _next) => res.status(500).json({ success: false, message: "Server error" }));
  const server = await new Promise((r) => {
    const s = app.listen(0, "127.0.0.1", () => r(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const certCalls = stubFetch({ mock }, { allowedOrigin: base });
  // S3 and axios don't use fetch, so block them too; tests swap in replies.
  const offline = async () => { throw new Error("outside request in a test"); };
  const s3Send = mock.method(require("../config/s3").s3Client, "send", offline);
  const axiosGet = mock.method(require("axios"), "get", offline);

  const call = async (method, url, body, token) => {
    const res = await fetch(base + url, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  const stop = async () => {
    mock.restoreAll();
    server.close();
    await db.client.close();
    const exited = new Promise((r) => mongod.once("exit", r));
    mongod.kill();
    await exited;
    fs.rmSync(dbDir, { recursive: true, force: true });
  };

  // The 6-digit code in the last email sent to this address.
  const lastCode = (to) => {
    const sent = mail.mock.calls.map((c) => c.arguments[0]).filter((m) => m.to === to);
    return sent.at(-1)?.text.match(/\b\d{6}\b/)?.[0];
  };

  // Signs up with email/password and enters the emailed code, as a person
  // would. Returns { id, token, isAdmin }.
  const signUp = async (email, extra = {}, password = "secret123") => {
    const res = await call("POST", "/api/users", { name: "x", email, password, ...extra });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const v = await call("POST", "/api/auth/verify-email", { email, password, otp: lastCode(email) });
    assert.equal(v.status, 200, JSON.stringify(v.body));
    return { id: v.body.data._id, token: v.body.token, isAdmin: v.body.isAdmin };
  };

  return { base, collections: db.collections, call, certCalls, s3Send, axiosGet, mail, lastCode, signUp, stop };
}

module.exports = { ADMIN_EMAIL, startTestServer };
