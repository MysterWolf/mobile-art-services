#!/usr/bin/env node
/**
 * sync-inventory.js
 * Reads the Mobile Art Services — Inventory Intake master tab (by gid, so the
 * tab's display name doesn't matter) and syncs it into public/data/inventory.csv:
 *   - rows whose Tracking ID already exists in inventory.csv: for each mapped
 *     field (status, title, artist, medium, dimensions, price, category), a
 *     non-blank valid Sheet value OVERWRITES the CSV value; a blank Sheet value
 *     leaves the CSV value alone. Fields the Sheet has no column for (filename,
 *     caption, qr_url) are never touched.
 *   - rows whose Tracking ID is new get appended in full, with a QR code
 *     generated for them.
 *
 * Usage:
 *   ANTHROPIC_API_KEY=sk-... node scripts/sync-inventory.js
 *   node scripts/sync-inventory.js --dry-run   # preview only, writes nothing
 *
 * Requirements:
 *   - Google Sheet must be "Anyone with the link can view"
 */

import Anthropic from "@anthropic-ai/sdk";
import QRCode from "qrcode";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT      = path.resolve(__dirname, "..");
const CSV_PATH  = path.join(ROOT, "public", "data", "inventory.csv");
const QR_DIR    = path.join(ROOT, "public", "qr");
const SITE_BASE = "https://mysterwolf.github.io/mobile-art-services/";

const DRY_RUN = process.argv.includes("--dry-run");

// ── CONFIG ────────────────────────────────────────────────────────────────────
const SHEET_ID = "1Z_IwDv162OO4hQCvn37b7pmFbwvCqt8GSPVVlm0jStY";
const SHEET_GID = "1104461462"; // "Mobile Art Services — Inventory Intake (Responses)" master tab

// Inventory CSV column order
const SCHEMA = [
  "id", "filename", "title", "artist", "medium", "dimensions",
  "price", "status", "category", "caption", "condition", "source", "notes", "qr_url"
];

// Fields the Sheet maps to on an EXISTING row — a non-blank valid Sheet value
// overwrites; a blank one leaves the CSV value alone. Fields the Sheet has no
// column for (filename, caption, qr_url) are deliberately absent from this
// list and are never touched on an existing row.
const UPDATABLE_ON_EXISTING = ["status", "title", "artist", "medium", "dimensions", "price", "category"];

const VALID_STATUSES = ["staged", "available", "auction", "sold", "reserved", "hidden"];

// Headers that MUST be present in the fetched sheet or the sync aborts
// without writing anything. (Other mapped headers below are read best-effort —
// if one of those is absent every row just reads blank for that field.)
const REQUIRED_HEADERS = ["Tracking ID", "Title/Name of piece", "Current status"];

// Sheet header name -> inventory.csv column name. Fetching by gid means the
// tab's display name is irrelevant, but the header ROW itself still has to
// have these names for a field to be read.
const HEADER_MAP = {
  "Tracking ID":        "id",
  "Title/Name of piece": "title",
  "Artist name":        "artist",
  "Medium":             "medium",
  "Dimensions":         "dimensions",
  "Condition":          "condition",
  "Description":        "caption",
  "Estimated value":    "price",
  "Source":             "__source",
  "Source details":     "__source_details",
  "Current status":     "status",
  "Category":           "category",
};

// ── CSV HELPERS ───────────────────────────────────────────────────────────────
function splitCSVRow(row) {
  const out = [];
  let cur = "", inQ = false;
  for (let i = 0; i < row.length; i++) {
    const c = row[i];
    if (c === '"' && !inQ)                         { inQ = true; continue; }
    if (c === '"' && inQ && row[i+1] === '"')       { cur += '"'; i++; continue; }
    if (c === '"' && inQ)                          { inQ = false; continue; }
    if (c === ',' && !inQ)                         { out.push(cur); cur = ""; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}

// Quote-aware line splitter — a plain text.split("\n") breaks on a literal
// newline embedded inside a quoted field, so we track quote state across
// characters instead of splitting blindly first.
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

function toCSVRow(obj) {
  return SCHEMA.map(col => {
    const v = String(obj[col] ?? "").replace(/"/g, '""');
    return v.includes(',') || v.includes('"') || v.includes('\n') ? `"${v}"` : v;
  }).join(",");
}

// ── FIELD CLEANING ────────────────────────────────────────────────────────────
function cleanPrice(raw) {
  const trimmed = (raw || "").trim();
  if (!trimmed) return { value: "", flagged: false };
  const stripped = trimmed.replace(/[^0-9.]/g, "");
  const valid = /^\d+(\.\d+)?$/.test(stripped) && stripped !== "";
  if (!valid) return { value: null, flagged: true, raw: trimmed };
  return { value: stripped, flagged: false };
}

function cleanStatus(raw) {
  const trimmed = (raw || "").trim().toLowerCase();
  if (!trimmed) return { value: "", flagged: false };
  if (!VALID_STATUSES.includes(trimmed)) return { value: null, flagged: true, raw: trimmed };
  return { value: trimmed, flagged: false };
}

// ── TRANSLATION ───────────────────────────────────────────────────────────────
async function translateIfFrench(client, text) {
  if (!text || !text.trim()) return text;
  const res = await client.messages.create({
    model: "claude-haiku-4-5-20251001",
    max_tokens: 512,
    messages: [{
      role: "user",
      content: `Detect the language of the text below. If it is French or mixed French/English, translate it fully to English. If it is already English, return it unchanged. Reply with ONLY the final English text.\n\nText: ${text}`
    }]
  });
  return res.content[0].text.trim();
}

// ── SHEET ROW MAPPING ─────────────────────────────────────────────────────────
function mapSheetRow(r) {
  const id = (r["Tracking ID"] || "").trim();
  const title = (r["Title/Name of piece"] || "").trim();
  const price = cleanPrice(r["Estimated value"]);
  const status = cleanStatus(r["Current status"]);
  const source = [r["Source"], r["Source details"]].filter(Boolean).join(" — ");
  return {
    id,
    title,
    artist: (r["Artist name"] || "").trim(),
    medium: (r["Medium"] || "").trim(),
    dimensions: (r["Dimensions"] || "").trim(),
    condition: (r["Condition"] || "").trim(),
    caption: (r["Description"] || "").trim(),
    price,
    status,
    category: (r["Category"] || "").trim(),
    source,
  };
}

// ── MAIN ──────────────────────────────────────────────────────────────────────
async function main() {
  if (DRY_RUN) console.log("=== DRY RUN — no files will be written ===\n");

  const apiKey = process.env.ANTHROPIC_API_KEY;
  const client = apiKey ? new Anthropic({ apiKey }) : null;
  if (!client) console.warn("Warning: ANTHROPIC_API_KEY not set — French captions on new pieces will not be translated.");

  // 1. Fetch the master tab as CSV, by gid (tab display name is irrelevant)
  const url = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&gid=${SHEET_GID}`;
  console.log(`Fetching: ${url}`);
  const res = await fetch(url);
  if (!res.ok) {
    console.error(`Fetch failed (${res.status}). Check:\n  1. SHEET_ID / SHEET_GID are correct\n  2. Sheet sharing is set to "Anyone with the link can view"`);
    process.exit(1);
  }
  const { headers: sheetHeaders, rows: sheetRows } = parseCSV(await res.text());
  console.log(`${sheetRows.length} row(s) in the master tab.`);

  // 2. Validate the fetched tab has at least the headers everything else
  //    depends on, rather than silently mapping garbage if the gid ever
  //    points somewhere else. Writes nothing if any are missing.
  const missingRequired = REQUIRED_HEADERS.filter(h => !sheetHeaders.includes(h));
  if (missingRequired.length > 0) {
    console.error(`Fetched sheet is missing required header(s): ${missingRequired.join(", ")}`);
    console.error(`Headers actually found: ${sheetHeaders.join(", ")}`);
    console.error("Aborting — nothing written.");
    process.exit(1);
  }

  if (sheetRows.length === 0) {
    console.log("Nothing to sync.");
    return;
  }

  // 3. Load existing inventory
  if (!fs.existsSync(CSV_PATH)) {
    console.error(`${CSV_PATH} does not exist.`);
    process.exit(1);
  }
  const raw = fs.readFileSync(CSV_PATH, "utf8");
  const existingHeader = raw.split("\n")[0].trim();
  let headerNeedsRepair = false;
  let existingRows;
  if (existingHeader !== SCHEMA.join(",")) {
    headerNeedsRepair = true;
    existingRows = parseCSV(raw).rows;
    if (!DRY_RUN) {
      fs.writeFileSync(CSV_PATH, [SCHEMA.join(","), ...existingRows.map(r => toCSVRow(r))].join("\n") + "\n");
      console.log("Repaired CSV header to match current schema.");
    }
  } else {
    existingRows = parseCSV(raw).rows;
  }
  const byId = new Map(existingRows.map(r => [r.id, r]));

  const skippedNoId = [];
  const skippedNoTitle = [];
  const flaggedPrice = [];
  const flaggedStatus = [];
  const changes = []; // { id, title, fields: [{field, old, new}] }
  const newRows = [];

  for (const sheetRow of sheetRows) {
    const m = mapSheetRow(sheetRow);
    if (!m.id) { skippedNoId.push(m.title || "(no title either)"); continue; }
    if (!m.title) { skippedNoTitle.push(m.id); continue; }

    if (m.price.flagged) flaggedPrice.push({ id: m.id, title: m.title, raw: m.price.raw });
    if (m.status.flagged) flaggedStatus.push({ id: m.id, title: m.title, raw: m.status.raw });

    const existing = byId.get(m.id);

    if (existing) {
      // Non-blank + valid Sheet value overwrites; blank/invalid leaves the
      // CSV value alone. Fields with no Sheet column (filename, caption,
      // qr_url) are not in this map and are never touched here.
      const sheetValues = {
        status: m.status.value,
        title: m.title,
        artist: m.artist,
        medium: m.medium,
        dimensions: m.dimensions,
        price: m.price.value,
        category: m.category,
      };
      const fieldChanges = [];
      for (const field of UPDATABLE_ON_EXISTING) {
        const newVal = sheetValues[field]; // "" (blank) or null (invalid) are both falsy -> skip
        if (newVal && newVal !== existing[field]) {
          fieldChanges.push({ field, old: existing[field] || "(blank)", new: newVal });
          existing[field] = newVal;
        }
      }
      if (fieldChanges.length) changes.push({ id: m.id, title: m.title, fields: fieldChanges });
    } else {
      newRows.push(m);
    }
  }

  // 4. Translate French captions on new rows only (skipped if no API key or dry run)
  if (client && newRows.length && !DRY_RUN) {
    console.log(`Translating caption(s) for ${newRows.length} new row(s)...`);
    for (const row of newRows) {
      if (row.caption) {
        const translated = await translateIfFrench(client, row.caption);
        if (translated !== row.caption) {
          console.log(`  [${row.id}] Caption translated.`);
          row.caption = translated;
        }
      }
    }
  } else if (newRows.length) {
    newRows.forEach(row => {
      if (row.caption) console.warn(`  [${row.id}] "${row.title}" — description written as-is, may contain French. Review manually.${DRY_RUN ? " (dry run — translation skipped)" : ""}`);
    });
  }

  // 5. Generate QR codes for genuinely new ids only (skipped in dry run)
  if (newRows.length && !DRY_RUN) {
    fs.mkdirSync(QR_DIR, { recursive: true });
    console.log("Generating QR codes...");
    for (const row of newRows) {
      const qrUrl = `${SITE_BASE}?piece=${row.id}`;
      const qrPath = path.join(QR_DIR, `piece-${row.id}.png`);
      await QRCode.toFile(qrPath, qrUrl, { width: 400, margin: 2 });
      row.qr_url = qrUrl;
      console.log(`  [${row.id}] QR → public/qr/piece-${row.id}.png`);
    }
  }

  // 6. Write back: existing rows (with overwrites applied) + new rows appended
  if (!DRY_RUN) {
    const allRows = [...existingRows];
    for (const row of newRows) {
      allRows.push({
        id: row.id,
        filename: "",
        title: row.title,
        artist: row.artist,
        medium: row.medium,
        dimensions: row.dimensions,
        price: row.price.value || "",
        status: row.status.value || "staged",
        category: row.category,
        caption: row.caption,
        condition: row.condition,
        source: row.source,
        notes: "",
        qr_url: row.qr_url || "",
      });
    }
    fs.writeFileSync(CSV_PATH, [SCHEMA.join(","), ...allRows.map(r => toCSVRow(r))].join("\n") + "\n");
  }

  // 7. Report
  if (DRY_RUN && headerNeedsRepair) console.log("CSV header would be repaired to match current schema.");
  const verb = DRY_RUN ? "would be" : "were";
  console.log(`\n${newRows.length} new row(s) ${verb} appended, ${changes.length} existing row(s) ${DRY_RUN ? "would" : "had fields"} change${DRY_RUN ? "" : "d"}.`);
  if (changes.length) {
    changes.forEach(c => {
      console.log(`  [${c.id}] "${c.title}"`);
      c.fields.forEach(f => console.log(`      ${f.field}: "${f.old}" -> "${f.new}"`));
    });
  }
  if (newRows.length) newRows.forEach(r => console.log(`  [new] [${r.id}] "${r.title}" — ${r.artist || "unknown artist"}`));
  if (skippedNoId.length) console.log(`\nSkipped (no Tracking ID): ${skippedNoId.join(", ")}`);
  if (skippedNoTitle.length) console.log(`\nSkipped (no title): ${skippedNoTitle.join(", ")}`);
  if (flaggedPrice.length) {
    console.log(`\nFlagged — price not numeric, left as-is:`);
    flaggedPrice.forEach(f => console.log(`  [${f.id}] "${f.title}" — raw value: "${f.raw}"`));
  }
  if (flaggedStatus.length) {
    console.log(`\nFlagged — status not in [${VALID_STATUSES.join(", ")}], left as-is:`);
    flaggedStatus.forEach(f => console.log(`  [${f.id}] "${f.title}" — raw value: "${f.raw}"`));
  }
  if (DRY_RUN) console.log("\n=== DRY RUN complete — no files were written ===");
}

main().catch(err => { console.error(err.message); process.exit(1); });
