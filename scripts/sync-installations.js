#!/usr/bin/env node
/**
 * sync-installations.js
 * Reads the "Installations" tab (by gid) and syncs it into
 * public/images/installations/ + public/data/installations.json.
 *
 * Sheet columns: Photo Link | Caption | Order | Show
 *   - Show = TRUE and the photo isn't downloaded yet: fetch it, resize/strip
 *     metadata, save it, add it to installations.json.
 *   - Show = TRUE and already downloaded: left alone (no re-fetch).
 *   - Show = FALSE and a local file exists for it: delete the file and drop
 *     it from installations.json. The Sheet row itself is never touched —
 *     only Muriel's "Show" column controls visibility.
 *   - Show = FALSE and nothing downloaded yet: nothing to do.
 *
 * A row whose Photo Link can't be fetched is always reported by row number —
 * never silently skipped.
 *
 * Usage:
 *   node scripts/sync-installations.js
 *   node scripts/sync-installations.js --dry-run   # preview only, writes nothing
 *
 * Requirements:
 *   - Google Sheet must be "Anyone with the link can view"
 *   - Each Drive photo must be reachable via its link without sign-in
 *     (uploading into a folder already shared "Anyone with the link" is enough —
 *     new files inherit that, confirmed 2026-12-14)
 */

import sharp from "sharp";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname  = path.dirname(fileURLToPath(import.meta.url));
const ROOT        = path.resolve(__dirname, "..");
const JSON_PATH    = path.join(ROOT, "public", "data", "installations.json");
const IMAGES_DIR  = path.join(ROOT, "public", "images", "installations");

const DRY_RUN = process.argv.includes("--dry-run");

// ── CONFIG ────────────────────────────────────────────────────────────────────
const SHEET_ID  = "1Z_IwDv162OO4hQCvn37b7pmFbwvCqt8GSPVVlm0jStY";
const SHEET_GID = "316142492"; // "Installations" tab

const REQUIRED_HEADERS = ["Photo Link", "Show"];

const MAX_WIDTH = 1600;
const JPEG_QUALITY = 82;

// ── CSV HELPERS (same quote-aware parser used by sync-inventory.js) ──────────
function splitCSVRow(row) {
  const out = [];
  let cur = "", inQ = false;
  for (let i = 0; i < row.length; i++) {
    const c = row[i];
    if (c === '"' && !inQ)                   { inQ = true; continue; }
    if (c === '"' && inQ && row[i+1] === '"') { cur += '"'; i++; continue; }
    if (c === '"' && inQ)                     { inQ = false; continue; }
    if (c === ',' && !inQ)                    { out.push(cur); cur = ""; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}

function splitCSVLines(text) {
  const lines = [];
  let cur = "", inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') inQ = !inQ;
    if (c === "\n" && !inQ) { lines.push(cur); cur = ""; continue; }
    if (c === "\r") continue;
    cur += c;
  }
  if (cur.trim()) lines.push(cur);
  return lines.filter(l => l.trim());
}

function parseCSV(text) {
  const lines = splitCSVLines(text.trim());
  if (lines.length < 2) return { headers: [], rows: [] };
  const headers = splitCSVRow(lines[0]).map(h => h.trim());
  const rows = lines.slice(1).map(line => {
    const vals = splitCSVRow(line);
    return Object.fromEntries(headers.map((h, i) => [h, (vals[i] ?? "").trim()]));
  });
  return { headers, rows };
}

// ── FIELD HELPERS ─────────────────────────────────────────────────────────────
function extractDriveId(link) {
  if (!link) return null;
  const m = link.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) || link.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  return m ? m[1] : null;
}

function parseShow(raw) {
  return ["true", "1", "yes", "y"].includes((raw || "").trim().toLowerCase());
}

// Tries Drive's direct-download URL first; falls back to the thumbnail URL
// (capped to MAX_WIDTH) if the first doesn't come back as an image — e.g. a
// large/unusual file can return an HTML "can't scan this file" page instead.
async function fetchDriveImage(driveId) {
  const direct = `https://drive.google.com/uc?export=download&id=${driveId}`;
  const thumb  = `https://drive.google.com/thumbnail?id=${driveId}&sz=w${MAX_WIDTH}`;

  for (const [url, source] of [[direct, "direct"], [thumb, "thumbnail"]]) {
    try {
      const res = await fetch(url);
      const contentType = res.headers.get("content-type") || "";
      if (res.ok && contentType.startsWith("image/")) {
        return { buffer: Buffer.from(await res.arrayBuffer()), source };
      }
    } catch {
      // fall through to the next source
    }
  }
  return null;
}

// ── MAIN ──────────────────────────────────────────────────────────────────────
async function main() {
  if (DRY_RUN) console.log("=== DRY RUN — no files will be written ===\n");

  const url = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&gid=${SHEET_GID}`;
  console.log(`Fetching: ${url}`);
  const res = await fetch(url);
  if (!res.ok) {
    console.error(`Fetch failed (${res.status}). Check:\n  1. SHEET_ID / SHEET_GID are correct\n  2. Sheet sharing is set to "Anyone with the link can view"`);
    process.exit(1);
  }
  const { headers: sheetHeaders, rows: sheetRows } = parseCSV(await res.text());
  console.log(`${sheetRows.length} row(s) in the Installations tab.`);

  const missingRequired = REQUIRED_HEADERS.filter(h => !sheetHeaders.includes(h));
  if (missingRequired.length > 0) {
    console.error(`Fetched sheet is missing required header(s): ${missingRequired.join(", ")}`);
    console.error(`Headers actually found: ${sheetHeaders.join(", ")}`);
    console.error("Aborting — nothing written.");
    process.exit(1);
  }

  fs.mkdirSync(IMAGES_DIR, { recursive: true });
  const existingJson = fs.existsSync(JSON_PATH) ? JSON.parse(fs.readFileSync(JSON_PATH, "utf8")) : [];

  const downloaded = [];
  const kept = [];
  const hidden = [];
  const deleted = [];
  const failed = []; // { row, link, reason }

  const liveEntries = [];
  const seenIds = new Set();

  for (let i = 0; i < sheetRows.length; i++) {
    const rowNum = i + 2; // +1 for 1-indexing, +1 for the header row
    const row = sheetRows[i];
    const link = (row["Photo Link"] || "").trim();
    const show = parseShow(row["Show"]);
    const caption = (row["Caption"] || "").trim();
    const order = Number.isFinite(parseFloat(row["Order"])) ? parseFloat(row["Order"]) : i;

    const driveId = extractDriveId(link);
    if (!driveId) {
      failed.push({ row: rowNum, link: link || "(blank)", reason: "could not parse a Drive file ID from Photo Link" });
      continue;
    }
    seenIds.add(driveId);

    const localPath = path.join(IMAGES_DIR, `${driveId}.jpg`);
    const existsLocally = fs.existsSync(localPath);

    if (show && !existsLocally) {
      // Would download. Actually attempt the fetch (read-only, no disk write
      // here) even under --dry-run, so a broken link is caught before a real
      // run, not after.
      const fetched = await fetchDriveImage(driveId);
      if (!fetched) {
        failed.push({ row: rowNum, link, reason: "could not fetch image via direct-download or thumbnail URL" });
        continue;
      }
      downloaded.push({ row: rowNum, id: driveId, caption, order, source: fetched.source });
      if (!DRY_RUN) {
        await sharp(fetched.buffer)
          .resize({ width: MAX_WIDTH, withoutEnlargement: true })
          .jpeg({ quality: JPEG_QUALITY })
          .toFile(localPath); // no .withMetadata() — strips EXIF/GPS/ICC/XMP on output
      }
      liveEntries.push({ id: driveId, src: `images/installations/${driveId}.jpg`, alt: caption || "Mobile Art Services installation photo", caption, order });
    } else if (show && existsLocally) {
      kept.push({ row: rowNum, id: driveId, caption, order });
      liveEntries.push({ id: driveId, src: `images/installations/${driveId}.jpg`, alt: caption || "Mobile Art Services installation photo", caption, order });
    } else if (!show && existsLocally) {
      deleted.push({ row: rowNum, id: driveId, caption });
      if (!DRY_RUN && fs.existsSync(localPath)) fs.unlinkSync(localPath);
    } else {
      hidden.push({ row: rowNum, id: driveId });
    }
  }

  // Anything on disk / in the JSON whose row disappeared from the Sheet entirely
  // (not just hidden) is treated the same as an explicit Show=FALSE removal.
  for (const entry of existingJson) {
    if (!seenIds.has(entry.id)) {
      const localPath = path.join(IMAGES_DIR, `${entry.id}.jpg`);
      deleted.push({ row: "(row removed)", id: entry.id, caption: entry.caption });
      if (!DRY_RUN && fs.existsSync(localPath)) fs.unlinkSync(localPath);
    }
  }

  liveEntries.sort((a, b) => a.order - b.order);
  if (!DRY_RUN) {
    fs.writeFileSync(JSON_PATH, JSON.stringify(liveEntries, null, 2) + "\n");
  }

  // ── Report ───────────────────────────────────────────────────────────────
  console.log(`\nEXIF/GPS/ICC/XMP metadata ${DRY_RUN ? "will be" : "was"} stripped from every downloaded image (sharp default — withMetadata() is never called).`);
  console.log(`\n${downloaded.length} downloaded, ${kept.length} kept, ${hidden.length} hidden, ${deleted.length} deleted.\n`);

  if (downloaded.length) {
    console.log("Downloaded:");
    downloaded.forEach(d => console.log(`  row ${d.row}: [${d.id}] order ${d.order}, via ${d.source} URL — "${d.caption || "(no caption)"}"`));
  }
  if (kept.length) {
    console.log("Kept (already downloaded):");
    kept.forEach(k => console.log(`  row ${k.row}: [${k.id}] order ${k.order} — "${k.caption || "(no caption)"}"`));
  }
  if (hidden.length) {
    console.log("Hidden (Show=FALSE, nothing downloaded — no action):");
    hidden.forEach(h => console.log(`  row ${h.row}: [${h.id}]`));
  }
  if (deleted.length) {
    console.log(`${DRY_RUN ? "Would delete" : "Deleted"}:`);
    deleted.forEach(d => console.log(`  row ${d.row}: [${d.id}] — "${d.caption || "(no caption)"}"`));
  }
  if (failed.length) {
    console.log("\nFAILED — reported, not silently skipped:");
    failed.forEach(f => console.log(`  row ${f.row}: ${f.reason} (link: ${f.link})`));
  }

  if (DRY_RUN) console.log("\n=== DRY RUN complete — no files were written ===");
}

main().catch(err => { console.error(err.message); process.exit(1); });
