// File routes: who may get an upload link, read a stored file, or use the
// document proxy. Real routes, throwaway mongod; S3 and outside fetches faked.
const { test, before, after, beforeEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { startTestServer } = require("./testServer");

let srv;

before(async () => {
  srv = await startTestServer(mock);
});

after(() => srv?.stop());

beforeEach(async () => {
  await srv.collections.users.deleteMany({});
  srv.s3Send.mock.resetCalls();
  srv.axiosGet.mock.resetCalls();
});

const signUp = async (email, isAdmin = false) => {
  const res = await srv.call("POST", "/api/users", { name: "x", email, password: "secret123" });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  if (isAdmin) {
    await srv.collections.users.updateOne({ _id: new ObjectId(res.body.data._id) }, { $set: { isAdmin: true } });
  }
  return { id: res.body.data._id, token: res.body.token };
};
const get = (url, token) =>
  fetch(srv.base + url, { headers: token ? { authorization: `Bearer ${token}` } : {} });
const presign = (query, token) =>
  srv.call("GET", `/api/upload/presigned-url?${new URLSearchParams(query)}`, undefined, token);
const serve = (key, token) => get(`/api/upload/serve?key=${encodeURIComponent(key)}`, token);
const proxy = (url, token) => get(`/api/documents/proxy?url=${encodeURIComponent(url)}`, token);

const PDF = { contentType: "application/pdf", filename: "passport.pdf", folder: "documents", fileSize: "1000" };
const PNG = { contentType: "image/png", filename: "hero.png", folder: "images", fileSize: "1000" };
// S3 says the stored file is HTML: the server must never pass that type on.
const s3Returns = (ContentType) =>
  srv.s3Send.mock.mockImplementation(async () => ({
    ContentType,
    Body: { transformToByteArray: async () => new Uint8Array([37, 80, 68, 70]) },
  }));

// ── Upload links ─────────────────────────────────────────────────────────────

test("upload links need a login, and only admins may upload site images", async () => {
  const student = await signUp("s@example.com");
  const admin = await signUp("boss@example.com", true);

  assert.equal((await presign(PDF)).status, 401);
  assert.equal((await presign(PDF, "garbage")).status, 401);
  assert.equal((await presign(PNG, student.token)).status, 403);

  const img = await presign(PNG, admin.token);
  assert.equal(img.status, 200);
  assert.match(img.body.key, /^images\/\d+_hero\.png$/);

  const doc = await presign(PDF, student.token);
  assert.equal(doc.status, 200);
  assert.match(doc.body.key, new RegExp(`^documents/${student.id}/\\d+_passport\\.pdf$`));
});

test("upload links lock the file's size and type", async () => {
  const student = await signUp("s@example.com");
  const { body } = await presign(PDF, student.token);
  const signed = new URL(body.uploadUrl).searchParams.get("X-Amz-SignedHeaders").split(";");
  assert.ok(signed.includes("content-length"), signed.join(";"));
  assert.ok(signed.includes("content-type"), signed.join(";"));
});

test("upload links reject hostile or bad input", async () => {
  const student = await signUp("s@example.com");
  const admin = await signUp("boss@example.com", true);
  const bad = [
    [{ ...PDF, fileSize: undefined }, student],
    [{ ...PDF, fileSize: "abc" }, student],
    [{ ...PDF, fileSize: "0" }, student],
    [{ ...PDF, fileSize: "1.5" }, student],
    [{ ...PDF, fileSize: String(20 * 1024 * 1024 + 1) }, student],
    [{ ...PNG, fileSize: String(5 * 1024 * 1024 + 1) }, admin],
    [{ ...PDF, contentType: "image/png" }, student],
    [{ ...PDF, contentType: "text/html" }, student],
    [{ ...PNG, contentType: "application/pdf" }, admin],
    [{ ...PNG, contentType: "image/svg+xml" }, admin],
    [{ ...PDF, folder: "../images" }, student],
    [{ ...PDF, folder: "documents/someone-else" }, student],
    [{ ...PDF, filename: "" }, student],
  ];
  for (const [query, user] of bad) {
    const clean = Object.fromEntries(Object.entries(query).filter(([, v]) => v !== undefined));
    const res = await presign(clean, user.token);
    assert.equal(res.status, 400, JSON.stringify(clean));
  }
  // Repeated params arrive as arrays.
  const twice = await srv.call(
    "GET",
    "/api/upload/presigned-url?contentType=application/pdf&filename=a.pdf&fileSize=10&folder=documents&folder=images",
    undefined,
    student.token,
  );
  assert.equal(twice.status, 400);

  // A path in the filename can't leave the user's folder or change the type.
  const res = await presign({ ...PDF, filename: "../../x/..//evil.html" }, student.token);
  assert.equal(res.status, 200);
  assert.match(res.body.key, new RegExp(`^documents/${student.id}/\\d+_[\\w-]+\\.pdf$`));
});

// ── Serving stored files ─────────────────────────────────────────────────────

test("a student document is readable by its owner and admins only", async () => {
  const owner = await signUp("owner@example.com");
  const other = await signUp("other@example.com");
  const admin = await signUp("boss@example.com", true);
  s3Returns("text/html");
  const key = `documents/${owner.id}/1_passport.pdf`;

  assert.equal((await serve(key)).status, 401);
  assert.equal((await serve(key, "garbage")).status, 401);
  assert.equal((await serve(key, other.token)).status, 403);
  // Encoded so it only becomes documents/ after decoding: still needs a login.
  assert.equal((await serve(encodeURIComponent(key))).status, 401);
  assert.equal(srv.s3Send.mock.callCount(), 0, "S3 must not be read for refused requests");

  for (const user of [owner, admin]) {
    const res = await serve(key, user.token);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/pdf");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("cache-control"), "private, no-store");
  }
});

test("documents uploaded before per-user folders are admin-only", async () => {
  const student = await signUp("s@example.com");
  const admin = await signUp("boss@example.com", true);
  s3Returns("application/pdf");
  assert.equal((await serve("documents/1_old.pdf", student.token)).status, 403);
  assert.equal((await serve("documents/1_old.pdf", admin.token)).status, 200);
});

test("site images stay public but are never served as HTML", async () => {
  s3Returns("text/html");
  const res = await serve("images/1_hero.png");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/octet-stream");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("cache-control"), "public, max-age=86400");

  s3Returns("image/png");
  assert.equal((await serve("images/1_hero.png")).headers.get("content-type"), "image/png");
  for (const key of ["images/../documents/x.pdf", "other/x", "%E0%A4%A"]) {
    assert.equal((await serve(key)).status, key.startsWith("images/") ? 400 : 401, key);
  }
});

// ── Document proxy ───────────────────────────────────────────────────────────

test("the document proxy needs a login and fetches only our own hosts", async () => {
  const student = await signUp("s@example.com");
  srv.axiosGet.mock.mockImplementation(async () => ({ data: Buffer.from("%PDF") }));

  const ours = "https://test-bucket.s3.eu-west-1.amazonaws.com/documents/1_old.pdf";
  assert.equal((await proxy(ours)).status, 401);

  const hostile = [
    "https://evil.com/.s3.eu-west-1.amazonaws.com/x.pdf",
    "https://evil.com/?.s3.amazonaws.com/",
    "https://test-bucket.s3.eu-west-1.amazonaws.com@evil.com/x.pdf",
    "https://user:pw@test-bucket.s3.eu-west-1.amazonaws.com/x.pdf",
    "https://test-bucket.s3.eu-west-1.amazonaws.com.evil.com/x.pdf",
    "https://test-bucket.s3.eu-west-1.amazonaws.com:8443/x.pdf",
    "http://test-bucket.s3.eu-west-1.amazonaws.com/x.pdf",
    "https://other-bucket.s3.eu-west-1.amazonaws.com/x.pdf",
    "https://res.cloudinary.com.evil.com/x.pdf",
    "http://169.254.169.254/latest/meta-data/",
    "file:///etc/passwd",
    "not a url",
  ];
  for (const url of hostile) {
    assert.equal((await proxy(url, student.token)).status, 400, url);
  }
  assert.equal(srv.axiosGet.mock.callCount(), 0, "nothing may be fetched for a refused URL");

  for (const url of [ours, "https://test-bucket.s3.amazonaws.com/documents/1_old.pdf", "https://res.cloudinary.com/demo/x.pdf"]) {
    const res = await proxy(url, student.token);
    assert.equal(res.status, 200, url);
    assert.equal(res.headers.get("content-type"), "application/pdf");
  }
  for (const c of srv.axiosGet.mock.calls) {
    assert.equal(c.arguments[1].maxRedirects, 0, "a redirect could lead anywhere");
  }
});

// ── Budget ───────────────────────────────────────────────────────────────────

test("budget: 50 upload links and 50 document reads take under 1.5s, 1 DB call each", async (t) => {
  const student = await signUp("s@example.com");
  s3Returns("application/pdf");
  let dbCalls = 0;
  for (const name of ["users", "documents"]) {
    const coll = srv.collections[name];
    // Not "find": the driver's findOne calls it, which would count twice.
    for (const m of ["findOne", "updateOne", "findOneAndUpdate"]) {
      const original = coll[m].bind(coll);
      t.mock.method(coll, m, (...args) => (dbCalls++, original(...args)));
    }
  }

  const runs = 50;
  const start = performance.now();
  for (let i = 0; i < runs; i++) {
    assert.equal((await presign(PDF, student.token)).status, 200);
    assert.equal((await serve(`documents/${student.id}/1_x.pdf`, student.token)).status, 200);
  }
  const ms = performance.now() - start;

  assert.ok(ms < 1500, `took ${ms.toFixed(0)}ms`);
  assert.ok(dbCalls / (runs * 2) <= 1, `${dbCalls / (runs * 2)} DB calls per request`);
});
