// Six-digit codes sent by email, for password reset ("reset") and email
// verification ("verify"). A code lives on the user as <purpose>Otp,
// <purpose>OtpExpiry and <purpose>OtpAttempts. <purpose>OtpSent and
// <purpose>OtpSince count the codes sent in the current 24 hours.
const crypto = require("node:crypto");
const nodemailer = require("nodemailer");
const { collections } = require("../config/db");

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_RESEND_MS = 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;
// With 5 guesses per code this allows 25 guesses a day: about 1 in 36,000 of
// hitting a 6-digit code, instead of 7,200 guesses a day with no daily cap.
const MAX_CODES_PER_DAY = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

const fieldsFor = (purpose) => ({
  otp: `${purpose}Otp`,
  expiry: `${purpose}OtpExpiry`,
  attempts: `${purpose}OtpAttempts`,
  sent: `${purpose}OtpSent`,
  since: `${purpose}OtpSince`,
});

// For $unset once a code has been used. The daily count stays.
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

// Emails the user a new code: at most one a minute and MAX_CODES_PER_DAY in
// 24 hours. Each code allows MAX_OTP_ATTEMPTS guesses, so guessing is capped
// per day, not just per code, and nobody's inbox can be flooded.
// Returns false if it's too soon or the day's codes are used up. If the email
// fails the code is cleared, so the user can ask again straight away, and the
// error is rethrown.
// ponytail: a user who uses up the day's codes is told a code is on its way
// and gets none until the 24 hours pass; add a message if anyone hits it.
async function sendCode(user, purpose) {
  const f = fieldsFor(purpose);
  const otp = String(crypto.randomInt(100000, 1000000));
  const now = new Date();
  const dayAgo = new Date(now - DAY_MS);
  const sameDay = { $gt: [`$${f.since}`, dayAgo] }; // a missing field sorts below any date
  const issued = await collections.users.updateOne(
    {
      _id: user._id,
      $and: [
        { $or: [{ [f.expiry]: { $exists: false } }, { [f.expiry]: { $lte: new Date(+now + OTP_TTL_MS - OTP_RESEND_MS) } }] },
        { $or: [{ [f.since]: { $not: { $gt: dayAgo } } }, { [f.sent]: { $lt: MAX_CODES_PER_DAY } }] },
      ],
    },
    // A pipeline, so the count and its window update in the same atomic step.
    [
      {
        $set: {
          [f.otp]: { $literal: otp },
          [f.expiry]: new Date(+now + OTP_TTL_MS),
          [f.attempts]: 0,
          [f.sent]: { $cond: [sameDay, { $add: [`$${f.sent}`, 1] }, 1] },
          [f.since]: { $cond: [sameDay, `$${f.since}`, now] },
          updatedAt: now,
        },
      },
    ],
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

// Spends one attempt on the code of the user matching `match` (an _id, or the
// email for a reset) and returns the user if the code matches, otherwise null.
// Attempts are counted atomically, so parallel guesses can't pass the limit;
// $not/$gte also matches older codes that have no counter yet.
async function checkCode(match, purpose, otp) {
  const f = fieldsFor(purpose);
  const user = await collections.users.findOneAndUpdate(
    {
      ...match,
      [f.otp]: { $exists: true },
      [f.expiry]: { $gt: new Date() },
      [f.attempts]: { $not: { $gte: MAX_OTP_ATTEMPTS } },
    },
    { $inc: { [f.attempts]: 1 } },
  );
  return user && user[f.otp] === otp ? user : null;
}

module.exports = { sendCode, checkCode, clearCode, MAX_OTP_ATTEMPTS };
