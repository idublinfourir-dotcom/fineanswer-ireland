// Roles: admin is a per-user flag, granted only by an admin through
// PUT /api/users/:id/role. Real routes, throwaway local mongod.
const { test, before, after, beforeEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { signToken } = require("./fakeFirebase");
const { ADMIN_EMAIL, startTestServer } = require("./testServer");

let srv, collections, call, signUp;

before(async () => {
  srv = await startTestServer(mock);
  ({ collections, call, signUp } = srv);
});

after(() => srv?.stop());

beforeEach(async () => {
  await collections.users.deleteMany({});
});

const login = (email) => call("POST", "/api/auth/login", { email, password: "secret123" });
const makeAdmin = async (email) => {
  const u = await signUp(email);
  await collections.users.updateOne({ _id: new ObjectId(u.id) }, { $set: { isAdmin: true } });
  return u;
};
const setRole = (id, isAdmin, token) => call("PUT", `/api/users/${id}/role`, { isAdmin }, token);
const canUseAdminRoute = async (token) => (await call("GET", "/api/users", undefined, token)).status;

// ── Nobody becomes admin by email or by asking ──────────────────────────────

test("ADMIN_EMAIL grants nothing: sign-up, password login and Google login stay student", async () => {
  const u = await signUp(ADMIN_EMAIL);
  assert.equal(u.isAdmin, false);
  assert.equal((await login(ADMIN_EMAIL)).body.isAdmin, false);
  const g = await call("POST", "/api/auth/google", {
    idToken: signToken({ sub: "uid-x", email: ADMIN_EMAIL }),
  });
  assert.equal(g.status, 200);
  assert.equal(g.body.isAdmin, false);
  assert.equal(await canUseAdminRoute(g.body.token), 403);
});

test("isAdmin sent in sign-up or profile update is ignored", async () => {
  const u = await signUp("a@example.com", { isAdmin: true });
  assert.equal(u.isAdmin, false);
  const res = await call("PUT", "/api/users/me/profile", { name: "y", isAdmin: true }, u.token);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.isAdmin, false);
  assert.equal(await canUseAdminRoute(u.token), 403);
});

test("a stored admin stays admin through password and Google logins", async () => {
  await makeAdmin("boss@example.com");
  const pw = await login("boss@example.com");
  assert.equal(pw.body.isAdmin, true);
  const g = await call("POST", "/api/auth/google", {
    idToken: signToken({ sub: "uid-boss", email: "boss@example.com" }),
  });
  assert.equal(g.body.isAdmin, true);
  assert.equal((await login("boss@example.com")).body.isAdmin, true);
});

// ── Changing roles ──────────────────────────────────────────────────────────

test("an admin promotes and demotes; it takes effect on the user's existing session", async () => {
  const admin = await makeAdmin("boss@example.com");
  const student = await signUp("s@example.com");
  assert.equal(await canUseAdminRoute(student.token), 403);

  const up = await setRole(student.id, true, admin.token);
  assert.equal(up.status, 200);
  assert.equal(up.body.data.isAdmin, true);
  assert.equal(up.body.data.password, undefined);
  assert.equal(await canUseAdminRoute(student.token), 200);
  assert.equal((await login("s@example.com")).body.isAdmin, true);

  const down = await setRole(student.id, false, admin.token);
  assert.equal(down.status, 200);
  assert.equal(await canUseAdminRoute(student.token), 403);
});

test("only admins can change roles", async () => {
  const student = await signUp("s@example.com");
  const other = await signUp("o@example.com");
  assert.equal((await setRole(student.id, true)).status, 401);
  assert.equal((await setRole(student.id, true, "not-a-jwt")).status, 401);
  assert.equal((await setRole(student.id, true, student.token)).status, 403);
  assert.equal((await setRole(other.id, true, student.token)).status, 403);
  assert.equal(await collections.users.countDocuments({ isAdmin: true }), 0);
});

test("an admin cannot change their own role, so the last admin cannot lock everyone out", async () => {
  const admin = await makeAdmin("boss@example.com");
  const res = await setRole(admin.id, false, admin.token);
  assert.equal(res.status, 400);
  assert.equal(await canUseAdminRoute(admin.token), 200);
});

test("rejects hostile input and changes nothing else on the user", async () => {
  const admin = await makeAdmin("boss@example.com");
  const student = await signUp("s@example.com");

  for (const isAdmin of ["true", 1, null, { $ne: null }, undefined]) {
    const res = await call("PUT", `/api/users/${student.id}/role`, { isAdmin }, admin.token);
    assert.equal(res.status, 400, JSON.stringify(isAdmin));
  }
  for (const id of ["not-an-id", "{\"$ne\":null}"]) {
    assert.equal((await setRole(encodeURIComponent(id), true, admin.token)).status, 400, id);
  }
  assert.equal((await setRole(new ObjectId().toString(), true, admin.token)).status, 404);

  const res = await call(
    "PUT",
    `/api/users/${student.id}/role`,
    { isAdmin: true, email: "hijack@example.com", password: "x", name: "z" },
    admin.token,
  );
  assert.equal(res.status, 200);
  const stored = await collections.users.findOne({ _id: new ObjectId(student.id) });
  assert.equal(stored.email, "s@example.com");
  assert.equal(stored.name, "x");
  assert.equal((await login("s@example.com")).status, 200);
});

// ── Performance ─────────────────────────────────────────────────────────────

test("sign-up and profile fields must be text, so the admin pages can't be broken", async () => {
  for (const phone of [{ $gt: "" }, 123, ["x"]]) {
    const res = await call("POST", "/api/users", { name: "x", email: "p@example.com", password: "secret123", phone });
    assert.equal(res.status, 400, JSON.stringify(phone));
  }
  assert.equal(await collections.users.countDocuments({ email: "p@example.com" }), 0);

  const student = await signUp("s@example.com");
  const profile = (body) => call("PUT", "/api/users/me/profile", body, student.token);
  for (const body of [
    { name: { a: 1 } },
    { phone: ["x"] },
    { gpa: 3.5 },
    { languageTest: "IELTS" },
    { languageTest: null },
    { languageTest: [] },
    { languageTest: { testType: "IELTS", overallScore: { $gt: 1 } } },
  ]) {
    assert.equal((await profile(body)).status, 400, JSON.stringify(body));
  }
  const unchanged = await collections.users.findOne({ email: "s@example.com" });
  assert.equal(unchanged.name, "x", "nothing was changed");

  // What the profile page actually sends still works.
  const ok = await profile({
    name: "Student", phone: "0871234567", gpa: "3.5", graduationYear: "2024",
    languageTest: { testType: "IELTS", overallScore: "7.5" },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.gpa, "3.5");
});

test("budget: 50 role changes take under 1.5s with at most 2 DB calls each", async (t) => {
  const admin = await makeAdmin("boss@example.com");
  const student = await signUp("s@example.com");
  let dbCalls = 0;
  for (const m of ["findOne", "findOneAndUpdate", "updateOne"]) {
    const original = collections.users[m].bind(collections.users);
    t.mock.method(collections.users, m, (...args) => (dbCalls++, original(...args)));
  }

  const runs = 50;
  const start = performance.now();
  for (let i = 0; i < runs; i++) {
    assert.equal((await setRole(student.id, i % 2 === 0, admin.token)).status, 200);
  }
  const ms = performance.now() - start;

  assert.ok(ms < 1500, `took ${ms.toFixed(0)}ms`);
  assert.ok(dbCalls / runs <= 2, `${dbCalls / runs} DB calls per role change`);
});
