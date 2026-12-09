const crypto = require("node:crypto");
const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const nodemailer = require("nodemailer");
const { ObjectId } = require("mongodb");
const { collections } = require("../config/db");
const {
  asyncHandler,
  authenticateToken,
  JWT_SECRET,
} = require("../middleware/auth");
const { verifyFirebaseIdToken } = require("../services/firebaseToken");

const router = express.Router();

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_RESEND_MS = 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;

const generateToken = (userId) =>
  jwt.sign({ userId }, JWT_SECRET, { expiresIn: "30d" });

// Helper: send OTP email
const sendOTPemail = async (email, otp) => {
  const emailUser = (
    process.env.SMTP_USER ||
    process.env.EMAIL_USER ||
    ""
  ).trim();
  const emailPass = (
    process.env.SMTP_PASS ||
    process.env.EMAIL_PASS ||
    ""
  ).replace(/\s/g, "");
  if (!emailUser || !emailPass) {
    throw new Error(
      "Email credentials not configured. Add SMTP_USER and SMTP_PASS to .env",
    );
  }
  const transporter = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 587,
    secure: false,
    requireTLS: true,
    auth: { user: emailUser, pass: emailPass },
  });
  return transporter.sendMail({
    from: process.env.SMTP_FROM || `FineAnswer <${emailUser}>`,
    to: email,
    subject: "FineAnswer - Your OTP for password reset",
    text: `Your OTP for password reset is ${otp}. It expires in 10 minutes.`,
    html: `
      <h1 style="color: #2c3e50;">Hello</h1>
      <h2>Your OTP for password reset: <strong>${otp}</strong></h2>
      <p>Please use this OTP to reset your password.</p>
      <p>This OTP will expire in 10 minutes.</p>
      <p>If you did not request a password reset, please ignore this email.</p>
      <p>Team FineAnswer</p>
    `,
  });
};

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

    const token = generateToken(user._id.toString());
    const { password: _, ...userWithoutPassword } = user;

    res.status(200).json({
      success: true,
      message: "Login successful",
      token,
      data: userWithoutPassword,
      isAdmin: user.isAdmin || false,
    });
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

    const otp = String(crypto.randomInt(100000, 1000000));
    const now = Date.now();
    const resetOtpExpiry = new Date(now + OTP_TTL_MS);

    // One new code per minute at most: caps guessing (MAX_OTP_ATTEMPTS per
    // code) and stops the endpoint being used to flood someone's inbox.
    const issued = await collections.users.updateOne(
      {
        _id: user._id,
        $or: [
          { resetOtpExpiry: { $exists: false } },
          { resetOtpExpiry: { $lte: new Date(now + OTP_TTL_MS - OTP_RESEND_MS) } },
        ],
      },
      { $set: { resetOtp: otp, resetOtpExpiry, resetOtpAttempts: 0, updatedAt: new Date() } },
    );
    if (!issued.modifiedCount) return res.status(200).json(successResponse);

    try {
      await sendOTPemail(email, otp);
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

    // Each guess spends an attempt atomically, so parallel guesses can't go
    // past the limit. $not/$gte also matches codes issued before this field.
    const user = await collections.users.findOneAndUpdate(
      {
        email,
        resetOtp: { $exists: true },
        resetOtpExpiry: { $gt: new Date() },
        resetOtpAttempts: { $not: { $gte: MAX_OTP_ATTEMPTS } },
      },
      { $inc: { resetOtpAttempts: 1 } },
    );

    if (!user || user.resetOtp !== otp) {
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
        $set: { password: hashedPassword, updatedAt: new Date() },
        $unset: { resetOtp: "", resetOtpExpiry: "", resetOtpAttempts: "" },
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

    if (user && picture) {
      await collections.users.updateOne(
        { _id: user._id },
        { $set: { picture, updatedAt: new Date() } },
      );
      user = await collections.users.findOne({ _id: user._id });
    }

    if (!user) {
      user = await collections.users.findOne({ email });

      if (user) {
        await collections.users.updateOne(
          { _id: user._id },
          {
            $set: {
              googleId,
              authProvider: "google",
              picture: picture || user.picture,
              updatedAt: new Date(),
            },
          },
        );
        user = await collections.users.findOne({ _id: user._id });
      } else {
        const newUser = {
          name: name || email.split("@")[0],
          email,
          googleId,
          authProvider: "google",
          picture: picture || null,
          isAdmin: false, // admin is granted per user via PUT /api/users/:id/role
          progressTracker: [],
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        const result = await collections.users.insertOne(newUser);
        user = await collections.users.findOne({ _id: result.insertedId });
      }
    }

    const token = generateToken(user._id.toString());
    const { password: _, ...userWithoutPassword } = user;

    res.status(200).json({
      success: true,
      message: "Login successful",
      token,
      data: userWithoutPassword,
      isAdmin: user.isAdmin || false,
    });
  }),
);

// GET /api/auth/me
router.get("/me", authenticateToken, (req, res) => {
  const { password, ...userWithoutPassword } = req.user;
  res.status(200).json({
    success: true,
    data: userWithoutPassword,
    isAdmin: userWithoutPassword.isAdmin || false,
  });
});

module.exports = router;
