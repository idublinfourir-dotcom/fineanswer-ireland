const { ObjectId } = require("mongodb");
const jwt = require("jsonwebtoken");
const { collections } = require("../config/db");

// Refuse to start without a real secret: with a known one anyone can forge a login.
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || ["your-secret-key-change-this-in-production", "your_jwt_secret"].includes(JWT_SECRET)) {
  throw new Error("JWT_SECRET must be set to a long random value");
}

// The one place login tokens are made and checked. "v" is the user's
// tokenVersion: bumping it (password reset, Google taking over an unverified
// account) ends every older login. A user with no tokenVersion counts as 0.
const signToken = (user) =>
  jwt.sign({ userId: user._id.toString(), v: user.tokenVersion || 0 }, JWT_SECRET, {
    expiresIn: "30d",
  });

// Returns the user for a valid, current token, otherwise null.
const userFromToken = async (token) => {
  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET);
  } catch {
    return null;
  }
  if (typeof decoded.userId !== "string" || !ObjectId.isValid(decoded.userId)) return null;
  // Tokens without "v" were issued before 9 December 2026, by code whose
  // Google sign-in handed out logins for any email. None of them is trusted.
  if (!Number.isInteger(decoded.v)) return null;
  const user = await collections.users.findOne({ _id: new ObjectId(decoded.userId) });
  return user && decoded.v === (user.tokenVersion || 0) ? user : null;
};

// A user record as it may be sent to a browser: no password, token version or
// anything about email codes (every code field has "Otp" in its name).
const publicUser = (user) =>
  Object.fromEntries(
    Object.entries(user).filter(([k]) => k !== "password" && k !== "tokenVersion" && !k.includes("Otp")),
  );

// Wraps async route handlers so rejected promises pass to Express error handler
const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

// Verifies JWT and attaches req.user
const authenticateToken = async (req, res, next) => {
  try {
    if (!collections.users) {
      return res.status(503).json({
        success: false,
        message: "Database connection not established. Please try again.",
      });
    }

    const authHeader = req.headers["authorization"];
    const token = authHeader && authHeader.split(" ")[1];

    if (!token) {
      return res.status(401).json({
        success: false,
        message: "Access denied. No token provided.",
      });
    }

    const user = await userFromToken(token);
    if (!user) {
      return res.status(401).json({
        success: false,
        message: "Invalid or expired token.",
      });
    }

    req.user = user;
    next();
  } catch {
    return res.status(401).json({
      success: false,
      message: "Invalid or expired token.",
    });
  }
};

// Must be used after authenticateToken
const requireAdmin = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({
      success: false,
      message: "Authentication required.",
    });
  }
  if (!req.user.isAdmin) {
    return res.status(403).json({
      success: false,
      message: "Access denied. Admin privileges required.",
    });
  }
  next();
};

module.exports = { asyncHandler, authenticateToken, requireAdmin, signToken, userFromToken, publicUser };
