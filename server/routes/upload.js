const express = require("express");
const { PutObjectCommand, GetObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const { s3Client, S3_BUCKET } = require("../config/s3");
const { asyncHandler, authenticateToken } = require("../middleware/auth");

const router = express.Router();

// Allowed MIME types: prevent arbitrary file uploads
const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
const ALLOWED_DOC_TYPES   = ["application/pdf"];
const EXTENSIONS = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "application/pdf": "pdf" };

// Max sizes
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;  // 5 MB
const MAX_DOC_BYTES   = 20 * 1024 * 1024; // 20 MB

// Images are public site content. Documents are student files: new ones live
// under documents/<userId>/, older ones (no user folder) are admin-only because
// nothing proves who uploaded them.
const canReadDocument = (user, key) =>
  user.isAdmin || key.startsWith(`documents/${user._id}/`);

// Anything that isn't plainly an image key needs a login (this also covers
// encoded keys that only become documents/ after decoding).
const requireLoginUnlessImage = (req, res, next) =>
  typeof req.query.key === "string" && req.query.key.startsWith("images/")
    ? next()
    : authenticateToken(req, res, next);

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/upload/serve?key=images/...  or  documents/...
// Streams the object from S3 using server credentials (works when objects are
// private — browser <img> cannot use presigned GET without expiring URLs).
// ─────────────────────────────────────────────────────────────────────────────
router.get(
  "/serve",
  requireLoginUnlessImage,
  asyncHandler(async (req, res) => {
    const rawKey = req.query.key;
    if (!rawKey || typeof rawKey !== "string") {
      return res.status(400).send("key is required");
    }
    let key;
    try {
      key = decodeURIComponent(rawKey.trim());
    } catch {
      return res.status(400).send("Invalid key");
    }
    if (!key.startsWith("images/") && !key.startsWith("documents/")) {
      return res.status(400).send("Invalid key");
    }
    if (key.includes("..") || key.includes("//")) {
      return res.status(400).send("Invalid key");
    }
    const isDoc = key.startsWith("documents/");
    if (isDoc && !canReadDocument(req.user, key)) {
      return res.status(403).send("Not your document");
    }
    if (!S3_BUCKET) {
      return res.status(500).send("S3 not configured");
    }

    const out = await s3Client.send(
      new GetObjectCommand({ Bucket: S3_BUCKET, Key: key }),
    );

    // Never trust the stored type: a file served as HTML would run as script.
    const allowed = isDoc ? ALLOWED_DOC_TYPES : ALLOWED_IMAGE_TYPES;
    res.setHeader("Content-Type", allowed.includes(out.ContentType) ? out.ContentType : (isDoc ? "application/pdf" : "application/octet-stream"));
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", isDoc ? "private, no-store" : "public, max-age=86400");

    const body = out.Body;
    if (body && typeof body.pipe === "function") {
      body.pipe(res);
      return;
    }
    if (body?.transformToByteArray) {
      const arr = await body.transformToByteArray();
      return res.send(Buffer.from(arr));
    }
    return res.status(502).send("Unable to read object body");
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/upload/presigned-url
// Query params:
//   contentType  — MIME type  (required)
//   filename     — original filename (required, used to derive extension)
//   folder       — "images" | "documents" (default: "images")
//   fileSize     : bytes (required; S3 rejects an upload of any other size)
// Images are admin-only (they appear on the public site); any signed-in user
// may upload documents, which land in their own folder.
// Returns: { uploadUrl, key }
// ─────────────────────────────────────────────────────────────────────────────
router.get(
  "/presigned-url",
  authenticateToken,
  asyncHandler(async (req, res) => {
    const { contentType, filename, folder = "images", fileSize } = req.query;

    // ── Validate ──────────────────────────────────────────────────────────────
    if (typeof contentType !== "string" || typeof filename !== "string" || !filename) {
      return res.status(400).json({
        success: false,
        message: "contentType and filename are required",
      });
    }

    if (folder !== "images" && folder !== "documents") {
      return res.status(400).json({ success: false, message: "folder must be images or documents" });
    }
    const isDoc = folder === "documents";
    if (!isDoc && !req.user.isAdmin) {
      return res.status(403).json({ success: false, message: "Only admins can upload images." });
    }

    const allowedTypes = isDoc ? ALLOWED_DOC_TYPES : ALLOWED_IMAGE_TYPES;
    if (!allowedTypes.includes(contentType)) {
      return res.status(400).json({
        success: false,
        message: `File type not allowed. Allowed: ${allowedTypes.join(", ")}`,
      });
    }

    const maxBytes = isDoc ? MAX_DOC_BYTES : MAX_IMAGE_BYTES;
    const size = Number(fileSize);
    if (!Number.isInteger(size) || size < 1 || size > maxBytes) {
      return res.status(400).json({
        success: false,
        message: `fileSize is required. Max ${maxBytes / (1024 * 1024)} MB for this file type.`,
      });
    }

    if (!S3_BUCKET) {
      return res.status(500).json({
        success: false,
        message: "S3 bucket is not configured on the server (AWS_BUCKET_NAME missing in server/.env).",
      });
    }

    // ── Build S3 key ──────────────────────────────────────────────────────────
    const ext = EXTENSIONS[contentType];
    const safeName = filename
      .replace(/\.[^.]+$/, "")                 // strip extension
      .replace(/[^a-zA-Z0-9_-]/g, "_")        // sanitise
      .slice(0, 60);
    const timestamp = Date.now();
    const dir = isDoc ? `documents/${req.user._id}` : "images";
    const key = `${dir}/${timestamp}_${safeName}.${ext}`;

    // ── Generate presigned PUT URL (valid for 5 minutes) ──────────────────────
    // Size and type are signed, so the upload must match what was checked here.
    const command = new PutObjectCommand({
      Bucket: S3_BUCKET,
      Key: key,
      ContentType: contentType,
      ContentLength: size,
    });

    const uploadUrl = await getSignedUrl(s3Client, command, {
      expiresIn: 300,
      signableHeaders: new Set(["content-type", "content-length"]),
    });

    // Client builds display URL: `${API_BASE_URL}/upload/serve?key=...` so it always
    // matches the API host (local vs prod). Direct S3 URLs often 403 for private objects.
    return res.json({ success: true, uploadUrl, key });
  }),
);

module.exports = router;
module.exports.canReadDocument = canReadDocument; // for unit tests
