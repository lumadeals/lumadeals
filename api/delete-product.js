import crypto from "crypto";

/* Permanent product deletion — secure server-side.
   - Verifies the caller's Firebase ID token and admin identity.
   - Deletes the Firestore product document using the admin's own token
     (Firestore rules allow admin delete; no service account needed).
   - Deletes Cloudinary images server-side with API secret from env vars:
     CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET.
   - Only images on this Cloudinary account are touched; other hosts
     (e.g. Markaz URLs) are reported as skipped, never deleted.
   - Writes a deletionLogs record (best effort) and returns any failed
     image cleanups so the panel can offer retry. */

const PROJECT_ID = "luma-deals";
const FIREBASE_API_KEY = process.env.FIREBASE_API_KEY || "";
const ADMIN_UIDS = (process.env.ADMIN_UIDS || "8mopWApjcFh89SqokPoHXuOxkio2")
  .split(",").map((s) => s.trim()).filter(Boolean);
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || "info.lumadeals@gmail.com")
  .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

const ALLOWED_ORIGINS = [
  "https://www.lumadeals.shop",
  "https://lumadeals.shop",
];

function fsUrl(path) {
  return `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/${path}`;
}

async function verifyAdmin(idToken) {
  if (!idToken) return null;
  const key = FIREBASE_API_KEY;
  const url = key
    ? `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${key}`
    : null;
  if (!url) return null;
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ idToken }),
  });
  if (!r.ok) return null;
  const data = await r.json();
  const user = data.users && data.users[0];
  if (!user) return null;
  const isAdmin =
    ADMIN_UIDS.includes(user.localId) ||
    (user.email && ADMIN_EMAILS.includes(String(user.email).toLowerCase()));
  return isAdmin ? user : null;
}

function cloudinaryPublicId(url, cloudName) {
  try {
    const u = new URL(url);
    if (u.hostname !== "res.cloudinary.com") return null;
    const parts = u.pathname.split("/").filter(Boolean);
    // /<cloud>/image/upload/[transformations/]v123/<public_id>.<ext>
    if (parts[0] !== cloudName || parts[1] !== "image" || parts[2] !== "upload") return null;
    let rest = parts.slice(3);
    const vIdx = rest.findIndex((p) => /^v\d+$/.test(p));
    if (vIdx >= 0) rest = rest.slice(vIdx + 1);
    if (!rest.length) return null;
    const joined = rest.join("/");
    return decodeURIComponent(joined.replace(/\.[a-zA-Z0-9]+$/, ""));
  } catch {
    return null;
  }
}

async function destroyCloudinary(publicId) {
  const cloud = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;
  if (!cloud || !apiKey || !apiSecret) {
    return { ok: false, error: "Cloudinary env vars not configured on server" };
  }
  const timestamp = Math.floor(Date.now() / 1000);
  const toSign = `public_id=${publicId}&timestamp=${timestamp}${apiSecret}`;
  const signature = crypto.createHash("sha1").update(toSign).digest("hex");
  const body = new URLSearchParams({
    public_id: publicId,
    timestamp: String(timestamp),
    api_key: apiKey,
    signature,
  });
  const r = await fetch(`https://api.cloudinary.com/v1_1/${cloud}/image/destroy`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const data = await r.json().catch(() => ({}));
  if (r.ok && (data.result === "ok" || data.result === "not found")) {
    return { ok: true, result: data.result };
  }
  return { ok: false, error: data.error?.message || `Cloudinary HTTP ${r.status}` };
}

function collectImageUrls(doc) {
  const urls = new Set();
  const fields = doc?.fields || {};
  const str = (f) => (f && f.stringValue) || "";
  ["img", "image", "thumbnail"].forEach((k) => { if (str(fields[k])) urls.add(str(fields[k])); });
  const arr = fields.images?.arrayValue?.values || [];
  arr.forEach((v) => { if (v.stringValue) urls.add(v.stringValue); });
  return [...urls];
}

export default async function handler(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  const idToken = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const admin = await verifyAdmin(idToken);
  if (!admin) return res.status(403).json({ error: "Admin authorization required" });

  const { productId, retryImages } = req.body || {};
  const cloud = process.env.CLOUDINARY_CLOUD_NAME || "";

  /* Retry mode: only image cleanup for previously failed deletions */
  if (Array.isArray(retryImages) && retryImages.length) {
    const failed = [];
    let deleted = 0;
    for (const url of retryImages) {
      const pid = cloudinaryPublicId(url, cloud);
      if (!pid) continue;
      const out = await destroyCloudinary(pid);
      if (out.ok) deleted++; else failed.push({ url, publicId: pid, error: out.error });
    }
    return res.status(200).json({ ok: failed.length === 0, imagesDeleted: deleted, failedImages: failed });
  }

  if (!productId) return res.status(400).json({ error: "productId required" });
  const docPath = `products/${encodeURIComponent(String(productId))}`;
  const authHeaders = { Authorization: `Bearer ${idToken}` };

  /* Read product first (name + images) */
  const getRes = await fetch(fsUrl(docPath), { headers: authHeaders });
  if (getRes.status === 404) return res.status(404).json({ error: "Product not found" });
  if (!getRes.ok) return res.status(502).json({ error: getRes.status === 429
    ? "Firestore daily quota finished (free plan). Wait for quota reset (next day) or upgrade Firebase to Blaze, then delete again. Product NOT deleted."
    : `Firestore read failed (${getRes.status})` });
  const doc = await getRes.json();
  const name = doc.fields?.name?.stringValue || doc.fields?.title?.stringValue || "";
  const imageUrls = collectImageUrls(doc);

  /* Delete Firestore document permanently */
  const delRes = await fetch(fsUrl(docPath), { method: "DELETE", headers: authHeaders });
  if (!delRes.ok) {
    return res.status(502).json({ error: `Firestore delete failed (${delRes.status}) — product NOT deleted` });
  }

  /* Delete Cloudinary images (only this account's) */
  const failedImages = [];
  const skippedImages = [];
  let imagesDeleted = 0;
  for (const url of imageUrls) {
    const pid = cloudinaryPublicId(url, cloud);
    if (!pid) { skippedImages.push(url); continue; }
    const out = await destroyCloudinary(pid);
    if (out.ok) imagesDeleted++;
    else failedImages.push({ url, publicId: pid, error: out.error });
  }

  /* Deletion log (best effort; needs deletionLogs rule) */
  let logSaved = false;
  try {
    const logRes = await fetch(fsUrl("deletionLogs"), {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        fields: {
          productId: { stringValue: String(productId) },
          productName: { stringValue: name },
          adminUid: { stringValue: admin.localId || "" },
          adminEmail: { stringValue: admin.email || "" },
          deletedAt: { timestampValue: new Date().toISOString() },
          imagesDeleted: { integerValue: String(imagesDeleted) },
          imagesFailed: { integerValue: String(failedImages.length) },
          imagesSkipped: { integerValue: String(skippedImages.length) },
        },
      }),
    });
    logSaved = logRes.ok;
  } catch { /* log is best effort */ }

  return res.status(200).json({
    ok: true,
    productId: String(productId),
    productName: name,
    firestoreDeleted: true,
    imagesDeleted,
    failedImages,
    skippedImages,
    logSaved,
  });
}
