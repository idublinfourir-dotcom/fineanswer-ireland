// Unit tests for the small access helpers: no database, no network.
// The modules read env on load, so it is set before any require. The DB URI
// points at a closed local port: the client is created but never connects.
Object.assign(process.env, {
  JWT_SECRET: "unit-test-secret",
  MONGODB_URI: "mongodb://127.0.0.1:1",
  AWS_REGION: "eu-west-1",
  AWS_ACCESS_KEY_ID: "AKIDTESTONLY",
  AWS_SECRET_ACCESS_KEY: "test-only",
  AWS_BUCKET_NAME: "test-bucket",
});

const { test } = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const { ObjectId } = require("mongodb");
const { canReadDocument } = require("../routes/upload");
const { isAllowedDocumentUrl } = require("../routes/documents");
const { signToken, userFromToken, publicUser } = require("../middleware/auth");
const { clearCode } = require("../services/emailCodes");

const student = { _id: new ObjectId(), isAdmin: false };
const other = new ObjectId();
const admin = { _id: new ObjectId(), isAdmin: true };

test("canReadDocument: a student reads only their own folder", () => {
  assert.equal(canReadDocument(student, `documents/${student._id}/1_cv.pdf`), true);
  for (const key of [
    `documents/${other}/1_cv.pdf`, // someone else's
    "documents/1700000000_cv.pdf", // from before per-user folders
    `documents/${student._id}x/1_cv.pdf`, // folder name that only starts with their id
    `documents/${student._id}`, // the folder itself, not a file in it
    `images/${student._id}/1.png`, // not a document path at all
  ]) {
    assert.equal(canReadDocument(student, key), false, key);
  }
});

test("canReadDocument: an admin reads every document, old or new", () => {
  assert.equal(canReadDocument(admin, `documents/${other}/1_cv.pdf`), true);
  assert.equal(canReadDocument(admin, "documents/1700000000_cv.pdf"), true);
});

test("isAllowedDocumentUrl: only our bucket and Cloudinary, over https", () => {
  for (const url of [
    "https://test-bucket.s3.amazonaws.com/documents/a.pdf",
    "https://test-bucket.s3.eu-west-1.amazonaws.com/documents/a.pdf",
    "https://res.cloudinary.com/demo/raw/upload/a.pdf",
  ]) {
    assert.equal(isAllowedDocumentUrl(url), true, url);
  }
});

test("isAllowedDocumentUrl: refuses other hosts and URL tricks", () => {
  for (const url of [
    "http://test-bucket.s3.amazonaws.com/a.pdf", // not https
    "https://other-bucket.s3.amazonaws.com/a.pdf", // someone else's bucket
    "https://test-bucket.s3.amazonaws.com.evil.example/a.pdf", // lookalike host
    "https://res.cloudinary.com@evil.example/a.pdf", // real host is evil.example
    "https://user:pass@res.cloudinary.com/a.pdf", // credentials in the URL
    "https://res.cloudinary.com:8443/a.pdf", // other port
    "https://169.254.169.254/latest/meta-data/", // cloud metadata
    "https://localhost/a.pdf",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "not a url",
    "",
    undefined,
  ]) {
    assert.equal(isAllowedDocumentUrl(url), false, String(url));
  }
});

test("signToken: carries the user id and token version, valid for 30 days", () => {
  const id = new ObjectId();
  const now = Math.floor(Date.now() / 1000);
  const fresh = jwt.verify(signToken({ _id: id }), "unit-test-secret");
  assert.equal(fresh.userId, id.toString());
  assert.equal(fresh.v, 0, "no tokenVersion counts as 0");
  assert.ok(Math.abs(fresh.exp - (now + 30 * 24 * 3600)) <= 5);
  assert.equal(jwt.verify(signToken({ _id: id, tokenVersion: 3 }), "unit-test-secret").v, 3);
});

test("userFromToken: refuses bad tokens before any database lookup", async () => {
  // A lookup would throw here: the database was never connected.
  const id = new ObjectId().toString();
  for (const token of [
    "garbage",
    "",
    jwt.sign({ userId: id, v: 0 }, "some-other-secret"),
    jwt.sign({ userId: id }, "unit-test-secret"), // from before versions existed
    jwt.sign({ userId: id, v: "0" }, "unit-test-secret"),
    jwt.sign({ userId: id, v: null }, "unit-test-secret"),
    jwt.sign({ userId: id, v: 0 }, "unit-test-secret", { expiresIn: -10 }),
    jwt.sign({ userId: id, v: 0 }, "unit-test-secret", { algorithm: "HS512" }).replace(/^[^.]+/, "eyJhbGciOiJub25lIn0"),
    jwt.sign({ userId: { $ne: null }, v: 0 }, "unit-test-secret"),
    jwt.sign({ userId: 12345, v: 0 }, "unit-test-secret"),
    jwt.sign({ userId: "not-an-object-id", v: 0 }, "unit-test-secret"),
  ]) {
    assert.equal(await userFromToken(token), null, token);
  }
});

test("publicUser: strips every secret field and keeps the rest", () => {
  const user = {
    _id: new ObjectId(),
    name: "Student",
    email: "s@example.com",
    isAdmin: false,
    emailVerified: true,
    password: "$2b$10$hash",
    tokenVersion: 2,
    ...Object.fromEntries(Object.keys({ ...clearCode("reset"), ...clearCode("verify") }).map((k) => [k, "x"])),
    resetOtpSent: 3,
    resetOtpSince: new Date(),
    verifyOtpSent: 1,
    verifyOtpSince: new Date(),
  };
  const before = { ...user };
  assert.deepEqual(publicUser(user), {
    _id: user._id,
    name: "Student",
    email: "s@example.com",
    isAdmin: false,
    emailVerified: true,
  });
  assert.deepEqual(user, before, "the stored user is not changed");
});

test("clearCode: names exactly the three fields of each kind of code", () => {
  assert.deepEqual(clearCode("reset"), { resetOtp: "", resetOtpExpiry: "", resetOtpAttempts: "" });
  assert.deepEqual(clearCode("verify"), { verifyOtp: "", verifyOtpExpiry: "", verifyOtpAttempts: "" });
});
