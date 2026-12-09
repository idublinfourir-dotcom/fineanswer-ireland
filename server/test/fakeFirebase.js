// Test double for Firebase Auth: a local RSA key stands in for Google's signing
// key, and fetch is stubbed so the cert URL never reaches the network.
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const { CERTS_URL } = require("../services/firebaseToken");

const PROJECT_ID = "test-project";
const KID = "test-kid";

const newKeyPair = () =>
  crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

const keys = newKeyPair();

// A token as Firebase would issue it after Google sign-in; override any claim.
function signToken(claims = {}, { privateKey = keys.privateKey, kid = KID, ...opts } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    aud: PROJECT_ID,
    sub: "uid-alice",
    auth_time: now,
    email: "alice@example.com",
    email_verified: true,
    name: "Alice",
    firebase: { sign_in_provider: "google.com" },
    ...claims,
  };
  return jwt.sign(payload, privateKey, { algorithm: "RS256", keyid: kid, expiresIn: "1h", ...opts });
}

// Replaces global fetch: serves fake certs for CERTS_URL, passes requests to
// allowedOrigin (the local test server) through, and fails anything else.
function stubFetch(t, { allowedOrigin, status = 200, maxAge = 3600 } = {}) {
  const realFetch = globalThis.fetch;
  const calls = { certs: 0 };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const href = String(url);
    if (href === CERTS_URL) {
      calls.certs++;
      return new Response(JSON.stringify({ [KID]: keys.publicKey }), {
        status,
        headers: { "content-type": "application/json", "cache-control": `public, max-age=${maxAge}` },
      });
    }
    if (allowedOrigin && href.startsWith(allowedOrigin)) return realFetch(url, init);
    throw new Error(`Test tried to reach the network: ${href}`);
  });
  return calls;
}

module.exports = { PROJECT_ID, KID, keys, newKeyPair, signToken, stubFetch };
