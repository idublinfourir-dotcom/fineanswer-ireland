const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { collections } = require("../config/db");
const {
  asyncHandler,
  authenticateToken,
  signToken,
  publicUser,
} = require("../middleware/auth");
const { verifyFirebaseIdToken } = require("../services/firebaseToken");
const { sendCode, checkCode, clearCode } = require("../services/emailCodes");

// Password accounts must prove they own their email before they can sign in.
// Accounts from before verification existed have no flag and count as
// unverified: their owner gets a code at their next password login.
const isVerified = (user) => user.emailVerified === true;

const loginResponse = (user, message) => ({
  success: true,
  message,
  token: signToken(user),
  data: publicUser(user),
  isAdmin: user.isAdmin || false,
});

// Answer for a correct password on an unverified account: email a code
// (at most one a minute) and ask for it.
const askForCode = async (res, user) => {
  try {
    await sendCode(user, "verify");
  } catch {
    return res.status(500).json({
      success: false,
      message: "We couldn't send your verification code. Please try again in a moment.",
    });
  }
  return res.status(403).json({
    success: false,
    needsVerification: true,
    message: `Enter the 6-digit code we emailed to ${user.email}. It can take a minute to arrive.`,
  });
};

const router = express.Router();

// POST /api/auth/login
router.post(
  "/login",
  asyncHandler(async (req, res) => {
    const { email, password } = req.body ?? {};

    if (typeof email !== "string" || typeof password !== "string" || !email || !password) {
      return res
        .status(400)
        .json({ success: false, message: "Please provide email and password" });
    }

    const user = await collections.users.findOne({ email });
    if (!user) {
      return res
        .status(401)
        .json({ success: false, message: "Invalid email or password" });
    }

    if (!user.password) {
      return res.status(400).json({
        success: false,
        message: "This email is registered with Google. Please use Google login.",
      });
    }

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) {
      return res
        .status(401)
        .json({ success: false, message: "Invalid email or password" });
    }

    if (!isVerified(user)) return askForCode(res, user);

    res.status(200).json(loginResponse(user, "Login successful"));
  }),
);

// POST /api/auth/verify-email
// Activates a password account. Needs the password as well as the emailed
// code, so whoever reads the inbox can't activate an account with somebody
// else's password on it.
router.post(
  "/verify-email",
  asyncHandler(async (req, res) => {
    const { email, password, otp } = req.body ?? {};
    if ([email, password, otp].some((v) => typeof v !== "string" || !v)) {
      return res.status(400).json({ success: false, message: "Email, password and code are required" });
    }

    const user = await collections.users.findOne({ email });
    if (!user?.password || !(await bcrypt.compare(password, user.password))) {
      return res.status(401).json({ success: false, message: "Invalid email or password" });
    }
    if (isVerified(user)) return res.status(200).json(loginResponse(user, "Login successful"));

    if (!(await checkCode({ _id: user._id }, "verify", otp))) {
      return res.status(400).json({
        success: false,
        message: "That code is wrong or has expired. Try again, or ask for a new code.",
      });
    }
    const verified = await collections.users.findOneAndUpdate(
      { _id: user._id },
      { $set: { emailVerified: true, updatedAt: new Date() }, $unset: clearCode("verify") },
      { returnDocument: "after" },
    );
    res.status(200).json(loginResponse(verified, "Email verified"));
  }),
);

// POST /api/auth/forgot-password
router.post(
  "/forgot-password",
  asyncHandler(async (req, res) => {
    const { email } = req.body ?? {};
    if (typeof email !== "string" || !email) {
      return res
        .status(400)
        .json({ success: false, message: "Email is required" });
    }

    const successResponse = {
      success: true,
      message:
        "If an account exists with this email, you will receive an OTP shortly.",
      redirectTo: `/reset-password?email=${encodeURIComponent(email)}`,
    };

    const user = await collections.users.findOne({ email });
    if (!user) return res.status(200).json(successResponse);

    try {
      await sendCode(user, "reset");
    } catch {
      return res.status(500).json({
        success: false,
        message:
          "Failed to send email. Please try again or contact support.",
      });
    }

    res.status(200).json(successResponse);
  }),
);

// POST /api/auth/reset-password
router.post(
  "/reset-password",
  asyncHandler(async (req, res) => {
    const { email, otp, newPassword } = req.body ?? {};

    if (
      [email, otp, newPassword].some((v) => typeof v !== "string" || !v)
    ) {
      return res.status(400).json({
        success: false,
        message: "Email, OTP, and new password are required",
      });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({
        success: false,
        message: "Password must be at least 6 characters long",
      });
    }

    const user = await checkCode({ email }, "reset", otp);
    if (!user) {
      return res.status(400).json({
        success: false,
        message: "Invalid or expired OTP. Please request a new one.",
      });
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(newPassword, salt);

    await collections.users.updateOne(
      { _id: user._id },
      {
        // The code came from their inbox, so the email is theirs.
        $set: { password: hashedPassword, emailVerified: true, updatedAt: new Date() },
        $unset: clearCode("reset"),
        $inc: { tokenVersion: 1 }, // ends every existing login
      },
    );

    res.status(200).json({
      success: true,
      message:
        "Password reset successful. You can now log in with your new password.",
    });
  }),
);

// POST /api/auth/google
router.post(
  "/google",
  asyncHandler(async (req, res) => {
    if (!collections.users) {
      return res.status(503).json({
        success: false,
        message: "Database is not connected. Please check server configuration.",
      });
    }

    // Identity comes only from a verified Firebase ID token, never from the body.
    const { idToken } = req.body ?? {};
    if (typeof idToken !== "string" || !idToken) {
      return res.status(400).json({
        success: false,
        message: "idToken is required",
      });
    }

    let claims;
    try {
      claims = await verifyFirebaseIdToken(idToken);
    } catch (err) {
      if (!(err instanceof jwt.JsonWebTokenError)) throw err;
      return res.status(401).json({
        success: false,
        message: "Invalid or expired Google sign-in. Please try again.",
      });
    }

    // Firebase also issues tokens for email/password accounts with unverified
    // emails, so only trust the email when Google itself vouched for it.
    if (
      claims.firebase?.sign_in_provider !== "google.com" ||
      claims.email_verified !== true ||
      typeof claims.email !== "string"
    ) {
      return res.status(401).json({
        success: false,
        message: "Google sign-in with a verified email is required.",
      });
    }

    const { email, name, picture } = claims;
    const googleId = claims.sub;

    let user = await collections.users.findOne({ googleId });

    // A record linking this Google account to another email can only come from
    // the old unverified endpoint; refuse it rather than grant that email's rights.
    if (user && user.email?.toLowerCase() !== email.toLowerCase()) {
      return res.status(403).json({
        success: false,
        message: "This Google account is linked to a different email. Please contact support.",
      });
    }

    // Otherwise an existing account with this email gets linked.
    user ??= await collections.users.findOne({ email });

    if (user) {
      // Google has just proved this person owns the email. A password on an
      // unverified account was set by whoever signed up first, or linked under
      // the old unchecked endpoint, and that may be someone else: remove it and
      // end its logins.
      const takeOver = user.password && !isVerified(user);
      user = await collections.users.findOneAndUpdate(
        { _id: user._id },
        {
          $set: {
            googleId,
            authProvider: "google",
            picture: picture || user.picture || null,
            emailVerified: true,
            updatedAt: new Date(),
          },
          ...(takeOver && { $unset: { password: "" }, $inc: { tokenVersion: 1 } }),
        },
        { returnDocument: "after" },
      );
    } else {
      const newUser = {
        name: name || email.split("@")[0],
        email,
        googleId,
        authProvider: "google",
        picture: picture || null,
        emailVerified: true,
        isAdmin: false, // admin is granted per user via PUT /api/users/:id/role
        progressTracker: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const result = await collections.users.insertOne(newUser);
      user = await collections.users.findOne({ _id: result.insertedId });
    }

    res.status(200).json(loginResponse(user, "Login successful"));
  }),
);

// GET /api/auth/me
router.get("/me", authenticateToken, (req, res) => {
  res.status(200).json({
    success: true,
    data: publicUser(req.user),
    isAdmin: req.user.isAdmin || false,
  });
});

module.exports = router;
