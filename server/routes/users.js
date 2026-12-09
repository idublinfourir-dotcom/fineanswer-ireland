const express = require("express");
const bcrypt = require("bcryptjs");
const { ObjectId } = require("mongodb");
const { collections } = require("../config/db");
const {
  asyncHandler,
  authenticateToken,
  requireAdmin,
  publicUser,
} = require("../middleware/auth");
const { sendCode } = require("../services/emailCodes");

const router = express.Router();

// POST /api/users - Register a new user
router.post(
  "/",
  asyncHandler(async (req, res) => {
    const {
      name,
      email,
      phone,
      password,
      authProvider = "email",
    } = req.body ?? {};

    if (typeof name !== "string" || typeof email !== "string" || !name || !email) {
      return res.status(400).json({
        success: false,
        message: "Name and email are required fields",
      });
    }
    if (phone !== undefined && typeof phone !== "string") {
      return res.status(400).json({ success: false, message: "Phone must be text" });
    }

    // Google accounts are created by POST /api/auth/google, which verifies the
    // Google sign-in. Accepting them here would skip that check.
    if (authProvider !== "email") {
      return res.status(400).json({
        success: false,
        message: "authProvider must be 'email'. Use Google sign-in for Google accounts.",
      });
    }

    if (typeof password !== "string" || !password) {
      return res.status(400).json({
        success: false,
        message: "Password is required for email authentication",
      });
    }
    if (password.length < 6) {
      return res.status(400).json({
        success: false,
        message: "Password must be at least 6 characters long",
      });
    }

    const existingUser = await collections.users.findOne({ email });
    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: "An account with this email already exists. If it's yours, log in or reset your password.",
      });
    }

    const newUser = {
      name,
      email,
      authProvider,
      emailVerified: false, // set by POST /api/auth/verify-email
      isAdmin: false, // admin is granted per user via PUT /api/users/:id/role
      progressTracker: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    if (phone) newUser.phone = phone;
    const salt = await bcrypt.genSalt(10);
    newUser.password = await bcrypt.hash(password, salt);

    const result = await collections.users.insertOne(newUser);

    // No login yet: the account works once the emailed code is entered.
    try {
      await sendCode({ _id: result.insertedId, email }, "verify");
    } catch {
      return res.status(500).json({
        success: false,
        message: "Your account was created, but we couldn't send the verification code. Log in to get a new one.",
      });
    }
    res.status(201).json({
      success: true,
      needsVerification: true,
      message: `We emailed a 6-digit code to ${email}. Enter it to finish creating your account.`,
    });
  }),
);

// GET /api/users - Get all users (ADMIN ONLY)
router.get(
  "/",
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const users = await collections.users.find({}).toArray();
    res.status(200).json({
      success: true,
      users: users.map(publicUser),
    });
  }),
);

// GET /api/users/me/progress-tracker - Get own tracker (any authenticated user)
// IMPORTANT: must be defined BEFORE /api/users/:id and /api/users/:userId/progress-tracker
router.get(
  "/me/progress-tracker",
  authenticateToken,
  asyncHandler(async (req, res) => {
    const user = await collections.users.findOne({ _id: req.user._id });
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }
    res.status(200).json({ timeline: user.progressTracker || [] });
  }),
);

// GET /api/users/:userId/progress-tracker - Get a user's tracker (ADMIN ONLY)
router.get(
  "/:userId/progress-tracker",
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { userId } = req.params;
    if (!ObjectId.isValid(userId)) {
      return res.status(400).json({ message: "Invalid user ID format" });
    }
    const user = await collections.users.findOne({ _id: new ObjectId(userId) });
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }
    res.status(200).json({ timeline: user.progressTracker || [] });
  }),
);

// PUT /api/users/:userId/progress-tracker - Update a user's tracker (ADMIN ONLY)
router.put(
  "/:userId/progress-tracker",
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { userId } = req.params;
    const { timeline } = req.body;
    if (!ObjectId.isValid(userId)) {
      return res.status(400).json({ message: "Invalid user ID format" });
    }
    if (!Array.isArray(timeline)) {
      return res.status(400).json({ message: "Timeline must be an array" });
    }
    const result = await collections.users.findOneAndUpdate(
      { _id: new ObjectId(userId) },
      { $set: { progressTracker: timeline, updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    if (!result) {
      return res.status(404).json({ message: "User not found" });
    }
    res.status(200).json({
      message: "Progress tracker updated successfully",
      user: { _id: result._id, progressTracker: result.progressTracker },
    });
  }),
);

// PUT /api/users/:id/role - Make a user an admin or a student (ADMIN ONLY)
// The only place isAdmin changes after an account is created.
router.put(
  "/:id/role",
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { isAdmin } = req.body ?? {};
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid user ID format" });
    }
    if (typeof isAdmin !== "boolean") {
      return res.status(400).json({ success: false, message: "isAdmin must be true or false" });
    }
    // Admins can't change their own role, so the last admin can't remove themselves.
    // ponytail: two admins demoting each other at the same instant could still leave
    // none; fix that one in the database if it ever happens.
    if (req.user._id.equals(new ObjectId(id))) {
      return res.status(400).json({ success: false, message: "You can't change your own role." });
    }

    // Promotion trusts the account's email, so it must be verified: by the
    // emailed code, a password reset, or a Google sign-in on the current code.
    const filter = { _id: new ObjectId(id) };
    if (isAdmin) filter.emailVerified = true;
    const user = await collections.users.findOneAndUpdate(
      filter,
      { $set: { isAdmin, updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    if (!user) {
      const exists = await collections.users.countDocuments({ _id: filter._id }, { limit: 1 });
      return exists
        ? res.status(400).json({ success: false, message: "This user hasn't verified their email yet, so they can't be made an admin. Ask them to sign in again: that verifies it." })
        : res.status(404).json({ success: false, message: "User not found" });
    }
    res.status(200).json({
      success: true,
      message: isAdmin ? "User is now an admin" : "User is now a student",
      data: publicUser(user),
    });
  }),
);

// PUT /api/users/me/profile - Update current user's profile
router.put(
  "/me/profile",
  authenticateToken,
  asyncHandler(async (req, res) => {
    const userId = req.user._id;
    const {
      name,
      dateOfBirth,
      phone,
      country,
      city,
      address,
      postalCode,
      highestEducation,
      university,
      graduationYear,
      gpa,
      workExperience,
      yearsOfExperience,
      languageTest,
      picture,
    } = req.body ?? {};

    // Everything here is shown as text on the admin pages, where any other
    // type would break the page.
    const text = { name, dateOfBirth, phone, country, city, address, postalCode, highestEducation,
      university, graduationYear, gpa, workExperience, yearsOfExperience, picture };
    const isText = (v) => v === undefined || typeof v === "string";
    const scoresOk = languageTest === undefined ||
      (languageTest !== null && typeof languageTest === "object" && !Array.isArray(languageTest) &&
        Object.values(languageTest).every(isText));
    if (!Object.values(text).every(isText) || !scoresOk) {
      return res.status(400).json({ success: false, message: "Profile fields must be text" });
    }

    const updateFields = { updatedAt: new Date() };
    if (name !== undefined) updateFields.name = name;
    if (dateOfBirth !== undefined) updateFields.dateOfBirth = dateOfBirth;
    if (phone !== undefined) updateFields.phone = phone;
    if (country !== undefined) updateFields.country = country;
    if (city !== undefined) updateFields.city = city;
    if (address !== undefined) updateFields.address = address;
    if (postalCode !== undefined) updateFields.postalCode = postalCode;
    if (highestEducation !== undefined)
      updateFields.highestEducation = highestEducation;
    if (university !== undefined) updateFields.university = university;
    if (graduationYear !== undefined)
      updateFields.graduationYear = graduationYear;
    if (gpa !== undefined) updateFields.gpa = gpa;
    if (workExperience !== undefined)
      updateFields.workExperience = workExperience;
    if (yearsOfExperience !== undefined)
      updateFields.yearsOfExperience = yearsOfExperience;
    if (languageTest !== undefined) updateFields.languageTest = languageTest;
    if (picture !== undefined) updateFields.picture = picture;

    const result = await collections.users.findOneAndUpdate(
      { _id: userId },
      { $set: updateFields },
      { returnDocument: "after" },
    );

    if (!result) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    res.status(200).json({
      success: true,
      message: "Profile updated successfully",
      data: publicUser(result),
    });
  }),
);

module.exports = router;
