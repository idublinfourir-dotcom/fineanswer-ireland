// Unit tests: token verification logic only. No database, no network.
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const { PROJECT_ID, KID, keys, newKeyPair, signToken, stubFetch } = require("./fakeFirebase");

// Fresh module per test so the cert cache starts empty.
const loadVerifier = () => {
  delete require.cache[require.resolve("../services/firebaseToken")];
  return require("../services/firebaseToken").verifyFirebaseIdToken;
};

beforeEach(() => {
  process.env.FIREBASE_PROJECT_ID = PROJECT_ID;
});

const rejectsAsInvalid = (promise) =>
  assert.rejects(promise, (err) => err instanceof jwt.JsonWebTokenError);

test("accepts a valid token and returns its claims", async (t) => {
  stubFetch(t);
  const claims = await loadVerifier()(signToken());
  assert.equal(claims.sub, "uid-alice");
  assert.equal(claims.email, "alice@example.com");
});

test("rejects tokens that are not genuine or not for this project", async (t) => {
  stubFetch(t);
  const verify = loadVerifier();
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const cases = {
    garbage: "not-a-token",
    "signed by another key": signToken({}, { privateKey: newKeyPair().privateKey }),
    "unknown kid": signToken({}, { kid: "other-kid" }),
    "wrong audience": signToken({ aud: "other-project" }),
    "wrong issuer": signToken({ iss: "https://securetoken.google.com/other-project" }),
    expired: signToken({ iat: now - 7200 }, { expiresIn: "1s" }),
    "future auth_time": signToken({ auth_time: now + 600 }),
    "empty subject": signToken({ sub: "" }),
    "alg none": `${b64({ alg: "none", kid: KID })}.${b64({ sub: "x", aud: PROJECT_ID })}.`,
    "HS256 with the public key as secret": jwt.sign(
      { sub: "x", aud: PROJECT_ID, iss: `https://securetoken.google.com/${PROJECT_ID}` },
      keys.publicKey,
      { algorithm: "HS256", keyid: KID },
    ),
  };
  for (const [name, token] of Object.entries(cases)) {
    await t.test(name, () => rejectsAsInvalid(verify(token)));
  }
});

test("allows up to 60s of clock drift on iat and auth_time", async (t) => {
  stubFetch(t);
  const verify = loadVerifier();
  const now = Math.floor(Date.now() / 1000);
  await verify(signToken({ iat: now + 5, auth_time: now + 5 }));
  await rejectsAsInvalid(verify(signToken({ iat: now + 120 })));
  await rejectsAsInvalid(verify(signToken({ auth_time: now + 120 })));
});

test("fails closed as a server error when FIREBASE_PROJECT_ID is missing", async (t) => {
  stubFetch(t);
  delete process.env.FIREBASE_PROJECT_ID;
  await assert.rejects(loadVerifier()(signToken()), (err) =>
    !(err instanceof jwt.JsonWebTokenError) && /FIREBASE_PROJECT_ID/.test(err.message),
  );
});

test("treats a failed cert download as a server error, not a bad token", async (t) => {
  stubFetch(t, { status: 500 });
  await assert.rejects(loadVerifier()(signToken()), (err) => !(err instanceof jwt.JsonWebTokenError));
});

test("caches certs for their max-age", async (t) => {
  const calls = stubFetch(t, { maxAge: 3600 });
  const verify = loadVerifier();
  for (let i = 0; i < 20; i++) await verify(signToken());
  assert.equal(calls.certs, 1);
});

test("refetches certs when max-age is 0", async (t) => {
  const calls = stubFetch(t, { maxAge: 0 });
  const verify = loadVerifier();
  await verify(signToken());
  await verify(signToken());
  assert.equal(calls.certs, 2);
});
