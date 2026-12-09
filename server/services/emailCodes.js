// Six-digit codes sent by email, for password reset ("reset") and email
// verification ("verify"). A code lives on the user as <purpose>Otp,
// <purpose>OtpExpiry and <purpose>OtpAttempts.
const crypto = require("node:crypto");
const nodemailer = require("nodemailer");
const { collections } = require("../config/db");

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_RESEND_MS = 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;

const fieldsFor = (purpose) => ({
  otp: `${purpose}Otp`,
  expiry: `${purpose}OtpExpiry`,
  attempts: `${purpose}OtpAttempts`,
});

// For $unset once a code has been used.
const clearCode = (purpose) => {
  const f = fieldsFor(purpose);
  return { [f.otp]: "", [f.expiry]: "", [f.attempts]: "" };
};

const MESSAGES = {
  reset: {
    subject: "FineAnswer - Your OTP for password reset",
    intro: "Your OTP for password reset is",
    ignore: "If you did not request a password reset, please ignore this email.",
  },
  verify: {
    subject: "FineAnswer - Verify your email",
    intro: "Your FineAnswer verification code is",
    ignore: "If you did not create a FineAnswer account, please ignore this email.",
  },
};

const sendCodeEmail = async (email, otp, purpose) => {
  const emailUser = (process.env.SMTP_USER || process.env.EMAIL_USER || "").trim();
  const emailPass = (process.env.SMTP_PASS || process.env.EMAIL_PASS || "").replace(/\s/g, "");
  if (!emailUser || !emailPass) {
    throw new Error("Email credentials not configured. Add SMTP_USER and SMTP_PASS to .env");
  }
  const transporter = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 587,
    secure: false,
    requireTLS: true,
    auth: { user: emailUser, pass: emailPass },
  });
  const m = MESSAGES[purpose];
  return transporter.sendMail({
    from: process.env.SMTP_FROM || `FineAnswer <${emailUser}>`,
    to: email,
    subject: m.subject,
    text: `${m.intro} ${otp}. It expires in 10 minutes.`,
    html: `
      <h1 style="color: #2c3e50;">Hello</h1>
      <h2>${m.intro}: <strong>${otp}</strong></h2>
      <p>This code will expire in 10 minutes.</p>
      <p>${m.ignore}</p>
      <p>Team FineAnswer</p>
    `,
  });
};

// Emails the user a new code. At most one per minute: that caps guessing at
// MAX_OTP_ATTEMPTS per code and stops the endpoint flooding someone's inbox.
// Returns false if it's too soon. If the email fails the code is cleared, so
// the user can ask again straight away, and the error is rethrown.
async function sendCode(user, purpose) {
  const f = fieldsFor(purpose);
  const otp = String(crypto.randomInt(100000, 1000000));
  const now = Date.now();
  const issued = await collections.users.updateOne(
    {
      _id: user._id,
      $or: [
        { [f.expiry]: { $exists: false } },
        { [f.expiry]: { $lte: new Date(now + OTP_TTL_MS - OTP_RESEND_MS) } },
      ],
    },
    { $set: { [f.otp]: otp, [f.expiry]: new Date(now + OTP_TTL_MS), [f.attempts]: 0, updatedAt: new Date() } },
  );
  if (!issued.modifiedCount) return false;
  try {
    await sendCodeEmail(user.email, otp, purpose);
  } catch (err) {
    await collections.users.updateOne({ _id: user._id }, { $unset: clearCode(purpose) });
    throw err;
  }
  return true;
}

// Spends one attempt on the code for this email and returns the user if the
// code matches, otherwise null. Attempts are counted atomically, so parallel
// guesses can't pass the limit; $not/$gte also matches older codes that have
// no counter yet.
async function checkCode(email, purpose, otp) {
  const f = fieldsFor(purpose);
  const user = await collections.users.findOneAndUpdate(
    {
      email,
      [f.otp]: { $exists: true },
      [f.expiry]: { $gt: new Date() },
      [f.attempts]: { $not: { $gte: MAX_OTP_ATTEMPTS } },
    },
    { $inc: { [f.attempts]: 1 } },
  );
  return user && user[f.otp] === otp ? user : null;
}

module.exports = { sendCode, checkCode, clearCode, MAX_OTP_ATTEMPTS };
