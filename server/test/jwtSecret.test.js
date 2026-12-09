// The server must refuse to start without a real JWT secret, since a known
// secret lets anyone forge a login. Child processes only: the DB client is
// created on load but never connects, and nothing touches the network.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const load = (JWT_SECRET) =>
  spawnSync(process.execPath, ["-e", 'require("./middleware/auth")'], {
    cwd: path.join(__dirname, ".."),
    env: {
      PATH: process.env.PATH,
      MONGODB_URI: "mongodb://127.0.0.1:1",
      ...(JWT_SECRET === undefined ? {} : { JWT_SECRET }),
    },
    encoding: "utf8",
  });

test("refuses to load with no JWT_SECRET or a known placeholder", () => {
  for (const secret of [undefined, "", "your-secret-key-change-this-in-production", "your_jwt_secret"]) {
    const r = load(secret);
    assert.notEqual(r.status, 0, `loaded with ${JSON.stringify(secret)}`);
    assert.match(r.stderr, /JWT_SECRET must be set/);
  }
});

test("loads with a real secret", () => {
  const r = load("a-long-random-test-secret");
  assert.equal(r.status, 0, r.stderr);
});
