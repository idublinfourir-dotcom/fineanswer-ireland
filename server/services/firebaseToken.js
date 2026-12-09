const jwt = require("jsonwebtoken");

// Verifies Firebase Auth ID tokens without the Admin SDK, following
// https://firebase.google.com/docs/auth/admin/verify-id-tokens#verify_id_tokens_using_a_third-party_jwt_library
const CERTS_URL =
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";

let cache = { certs: null, expiresAt: 0 };

async function getCerts() {
  if (cache.certs && Date.now() < cache.expiresAt) return cache.certs;
  const res = await fetch(CERTS_URL);
  if (!res.ok) throw new Error(`Fetching Firebase certs failed: ${res.status}`);
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get("cache-control") || "")?.[1] || 0);
  cache = { certs: await res.json(), expiresAt: Date.now() + maxAge * 1000 };
  return cache.certs;
}

// Resolves to the token's claims. Rejects with jwt.JsonWebTokenError (or a subclass)
// when the token is not valid; any other error is a server problem.
async function verifyFirebaseIdToken(idToken) {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  if (!projectId) throw new Error("FIREBASE_PROJECT_ID is not set");

  const kid = jwt.decode(idToken, { complete: true })?.header?.kid;
  const cert = kid && (await getCerts())[kid];
  if (!cert) throw new jwt.JsonWebTokenError("unknown signing key");

  const claims = jwt.verify(idToken, cert, {
    algorithms: ["RS256"],
    audience: projectId,
    issuer: `https://securetoken.google.com/${projectId}`,
  });

  // Tokens are minted on Google's clock; allow a little drift from ours.
  const latest = Math.floor(Date.now() / 1000) + 60;
  if (typeof claims.sub !== "string" || !claims.sub) {
    throw new jwt.JsonWebTokenError("missing subject");
  }
  if (!(claims.iat <= latest) || !(claims.auth_time <= latest)) {
    throw new jwt.JsonWebTokenError("issued in the future");
  }
  return claims;
}

module.exports = { CERTS_URL, verifyFirebaseIdToken };
