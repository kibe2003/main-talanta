const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const QRCode = require("qrcode");
const webPush = require("web-push");

const root = __dirname;
const dataDirectory = path.join(root, "data");
const uploadDirectory = path.resolve(process.env.UPLOADS_PATH || path.join(dataDirectory, "uploads"));
const maxJsonBytes = 16384;
const maxImageBytes = 5 * 1024 * 1024;
const reservationMilliseconds = 10 * 60 * 1000;
const paystackCheckoutMilliseconds = 30 * 60 * 1000;
const sessionMilliseconds = 8 * 60 * 60 * 1000;
const stadiumLevels = ["Level 1", "Level 2", "Level 3"];
const officialContactEmail = "TalantasportsStadia@gmail.com";
const officialVisaUrl = "https://www.etakenya.go.ke/";
const publicFiles = new Set([
  "index.html", "seat.html", "seat.js", "payment.html", "admin.html", "admin.js", "login.html",
  "help.html", "gold.html", "vip.html", "skybox.html", "styles.css", "script.js",
  "tickets.html", "tickets.js", "verify-ticket.html", "verify-ticket.js",
  "payment-complete.html", "manifest.webmanifest", "sw.js", "pwa.js"
]);
const contentTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg"
};
const loginAttempts = new Map();

function nowIso() {
  return new Date().toISOString();
}

function randomId(bytes = 16) {
  return crypto.randomBytes(bytes).toString("hex");
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function safeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function validText(value, maxLength) {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= maxLength;
}

function normalizeMpesaReference(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > 1000) return null;

  const direct = text.match(/^([A-Z0-9]{8,12})$/i);
  if (direct && /[A-Z]/i.test(direct[1])) {
    return direct[1].toUpperCase();
  }

  const confirmedMessage = text.match(/\b([A-Z][A-Z0-9]{7,11})\s+(?:Confirmed|CONFIRMED)\b/i);
  if (confirmedMessage) return confirmedMessage[1].toUpperCase();

  return null;
}

function validatePaystackEnvironment(env = process.env) {
  const secretKey = typeof env.PAYSTACK_SECRET_KEY === "string" ? env.PAYSTACK_SECRET_KEY.trim() : "";
  const liveMode = env.PAYSTACK_LIVE_MODE === "true";
  if (secretKey && !/^sk_(?:test|live)_[^\s]+$/.test(secretKey)) {
    throw new Error("PAYSTACK_SECRET_KEY must be a Paystack test or live secret key.");
  }
  if (secretKey && liveMode && !/^sk_live_[^\s]+$/.test(secretKey)) {
    throw new Error("PAYSTACK_LIVE_MODE=true requires a Paystack live secret key beginning with sk_live_.");
  }
  if (secretKey && !liveMode && /^sk_live_[^\s]+$/.test(secretKey)) {
    throw new Error("Set PAYSTACK_LIVE_MODE=true to enable a Paystack live secret key.");
  }
  const webhookSecret = typeof env.PAYSTACK_WEBHOOK_SECRET === "string"
    ? env.PAYSTACK_WEBHOOK_SECRET.trim()
    : "";
  if (webhookSecret && !/^whsec_[^\s]+$/.test(webhookSecret)) {
    throw new Error("PAYSTACK_WEBHOOK_SECRET must be a Paystack webhook signing secret.");
  }

  const publicBaseUrl = typeof env.PUBLIC_BASE_URL === "string" ? env.PUBLIC_BASE_URL.trim() : "";
  let callbackConfigured = false;
  if (publicBaseUrl) {
    let url;
    try {
      url = new URL(publicBaseUrl);
    } catch {
      throw new Error("PUBLIC_BASE_URL must be a valid HTTPS URL.");
    }
    const localHttp = url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if ((!localHttp && url.protocol !== "https:") || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) {
      throw new Error("PUBLIC_BASE_URL must be an HTTPS origin without a path, query, or credentials.");
    }
    callbackConfigured = true;
    if (liveMode && url.protocol !== "https:") {
      throw new Error("PAYSTACK_LIVE_MODE=true requires PUBLIC_BASE_URL to use HTTPS.");
    }
  }

  return Object.freeze({
    enabled: Boolean(secretKey && callbackConfigured),
    secretKeyConfigured: Boolean(secretKey),
    webhookSecretConfigured: Boolean(webhookSecret),
    callbackConfigured,
    liveMode,
    liveKeyConfigured: /^sk_live_[^\s]+$/.test(secretKey)
  });
}

function validEmail(value) {
  return typeof value === "string" && value.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function validInternationalPhone(value) {
  return typeof value === "string" && /^\+[1-9]\d{6,14}$/.test(value);
}

function validHttpsUrl(value, allowedHosts) {
  if (typeof value !== "string" || !value.trim()) return value === "";
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password &&
      (!allowedHosts || allowedHosts.includes(url.hostname.toLowerCase()));
  } catch {
    return false;
  }
}

function validVisaUrl(value) {
  if (!validHttpsUrl(value)) return false;
  try {
    return new URL(value).hostname.toLowerCase().endsWith(".go.ke");
  } catch {
    return false;
  }
}

function validSlug(value) {
  return typeof value === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) && value.length <= 120;
}

function validImagePath(value) {
  return value === null || value === undefined || value === "" ||
    (typeof value === "string" && value.startsWith("/assets/") &&
      !value.includes("..") && /^\/assets\/[a-zA-Z0-9._/-]+$/.test(value)) ||
    /^\/uploads\/[a-f0-9]{48}\.(?:jpg|png|webp)$/.test(value) ||
    (typeof value === "string" && (() => {
      try {
        const imageUrl = new URL(value);
        const hostname = imageUrl.hostname.toLowerCase();
        return imageUrl.protocol === "https:" && Boolean(imageUrl.hostname) &&
          !imageUrl.username && !imageUrl.password &&
          hostname !== "localhost" && !hostname.includes(":") &&
          !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname) &&
          !/\.(?:local|internal)$/.test(hostname);
      } catch {
        return false;
      }
    })());
}

function imagePathExists(value, root, uploadsPath) {
  if (!value) return true;
  if (/^https:\/\//i.test(value)) return validImagePath(value);
  const filePath = value.startsWith("/assets/")
    ? path.join(root, value.slice(1))
    : path.join(uploadsPath, path.basename(value));
  return fs.existsSync(filePath);
}

function validDate(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function validCategoryTheme(value) {
  return value === null || value === undefined || value === "" ||
    (typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value));
}

function validSortOrder(value) {
  return value === undefined || (Number.isInteger(value) && value >= 0 && value <= 1000000);
}

function isUniqueConstraint(error) {
  return Boolean(error && (
    error.code === "ERR_SQLITE_CONSTRAINT_UNIQUE" ||
    error.code === "SQLITE_CONSTRAINT_UNIQUE" ||
    /UNIQUE constraint failed/i.test(error.message || "")
  ));
}

function parseCookies(request) {
  const cookies = {};
  for (const part of (request.headers.cookie || "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    cookies[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
  }
  return cookies;
}

function sendJson(response, status, data) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(data));
}

function sendError(response, status, message) {
  return sendJson(response, status, { error: message });
}

function readBody(request, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    request.on("data", chunk => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });

    request.on("end", () => {
      if (tooLarge) {
        reject(Object.assign(new Error("Request body is too large."), { statusCode: 413 }));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    request.on("error", reject);
  });

}

async function readJson(request) {
  const body = await readBody(request, maxJsonBytes);
  try {
    const parsed = JSON.parse(body.toString("utf8") || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Request body must be a JSON object.");
    }
    return parsed;
  } catch (error) {
    throw Object.assign(new Error(error.message === "Request body must be a JSON object."
      ? error.message
      : "Request body must be valid JSON."), { statusCode: 400 });
  }
}

function addColumnIfMissing(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
  if (!columns.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function inTransaction(db, action) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function runMigration(db, version, migrate) {
  const exists = db.prepare("SELECT version FROM schema_migrations WHERE version = ?").get(version);
  if (exists) return;
  inTransaction(db, () => {
    migrate();
    db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(version, nowIso());
  });
}

function migrateDatabase(db) {
  db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `);

  runMigration(db, 1, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS payment_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        provider_name TEXT NOT NULL,
        business_number TEXT NOT NULL,
        account_number TEXT NOT NULL,
        instructions TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS manual_payments (
        id TEXT PRIMARY KEY,
        customer_name TEXT NOT NULL,
        contact TEXT NOT NULL,
        section TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        amount INTEGER NOT NULL,
        transaction_reference TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'awaiting_verification',
        created_at TEXT NOT NULL
      );
    `);
  });

  runMigration(db, 2, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        event_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        home_team TEXT NOT NULL,
        away_team TEXT NOT NULL,
        starts_at TEXT NOT NULL,
        venue TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft'
          CHECK (status IN ('draft', 'published', 'archived')),
        home_crest_path TEXT,
        away_crest_path TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ticket_categories (
        category_id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL REFERENCES events(event_id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0,
        UNIQUE (event_id, name)
      );
      CREATE TABLE IF NOT EXISTS seating_areas (
        area_id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL REFERENCES events(event_id) ON DELETE CASCADE,
        category_id TEXT NOT NULL REFERENCES ticket_categories(category_id),
        area_number TEXT NOT NULL,
        level TEXT,
        photo_path TEXT,
        price_ks INTEGER NOT NULL CHECK (price_ks >= 0),
        sale_status TEXT NOT NULL DEFAULT 'soon'
          CHECK (sale_status IN ('soon', 'on_sale', 'closed')),
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (event_id, area_number)
      );
      CREATE TABLE IF NOT EXISTS seats (
        seat_id TEXT PRIMARY KEY,
        area_id TEXT NOT NULL REFERENCES seating_areas(area_id) ON DELETE CASCADE,
        row_label TEXT NOT NULL,
        seat_number TEXT NOT NULL,
        blocked INTEGER NOT NULL DEFAULT 0 CHECK (blocked IN (0, 1)),
        created_at TEXT NOT NULL,
        UNIQUE (area_id, row_label, seat_number)
      );
      CREATE TABLE IF NOT EXISTS customers (
        customer_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        contact TEXT NOT NULL,
        contact_normalized TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bookings (
        booking_id TEXT PRIMARY KEY,
        booking_reference TEXT NOT NULL UNIQUE,
        event_id TEXT NOT NULL REFERENCES events(event_id),
        customer_id TEXT NOT NULL REFERENCES customers(customer_id),
        amount INTEGER NOT NULL CHECK (amount >= 0),
        status TEXT NOT NULL DEFAULT 'awaiting_verification'
          CHECK (status IN ('awaiting_verification', 'confirmed', 'declined', 'cancelled')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS booking_seats (
        booking_id TEXT NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
        event_id TEXT NOT NULL REFERENCES events(event_id),
        seat_id TEXT NOT NULL REFERENCES seats(seat_id),
        status TEXT NOT NULL
          CHECK (status IN ('awaiting_verification', 'confirmed', 'declined', 'released')),
        PRIMARY KEY (booking_id, seat_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS booking_seats_active_unique
        ON booking_seats (event_id, seat_id)
        WHERE status IN ('awaiting_verification', 'confirmed');
      CREATE TABLE IF NOT EXISTS seat_reservations (
        hold_id TEXT NOT NULL,
        event_id TEXT NOT NULL REFERENCES events(event_id),
        seat_id TEXT NOT NULL REFERENCES seats(seat_id),
        access_token_hash TEXT NOT NULL,
        price_ks INTEGER NOT NULL CHECK (price_ks >= 0),
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (hold_id, seat_id),
        UNIQUE (event_id, seat_id)
      );
      CREATE INDEX IF NOT EXISTS seat_reservations_expiry
        ON seat_reservations (expires_at);
      CREATE TABLE IF NOT EXISTS admin_users (
        user_id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        password_salt TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'staff')),
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS admin_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES admin_users(user_id) ON DELETE CASCADE,
        csrf_token TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS seating_areas_event_order
        ON seating_areas (event_id, sort_order, area_number);
      CREATE INDEX IF NOT EXISTS seats_area_order
        ON seats (area_id, row_label, seat_number);
      CREATE INDEX IF NOT EXISTS bookings_event_status
        ON bookings (event_id, status, created_at);
    `);
    addColumnIfMissing(db, "manual_payments", "booking_id", "TEXT REFERENCES bookings(booking_id)");
    addColumnIfMissing(db, "manual_payments", "reviewed_at", "TEXT");
    addColumnIfMissing(db, "manual_payments", "reviewed_by", "TEXT");
    addColumnIfMissing(db, "manual_payments", "review_note", "TEXT");

  });

  runMigration(db, 3, () => {
    const eventId = "fc-bayern-munchen-vs-afc-ajax";
    const event = db.prepare(`
      SELECT title, home_team AS homeTeam, away_team AS awayTeam, starts_at AS startsAt,
             venue, status, home_crest_path AS homeCrestPath, away_crest_path AS awayCrestPath
      FROM events WHERE event_id = ?
    `).get(eventId);
    if (!event || event.title !== "Bayern Munich vs Ajax" ||
        event.homeTeam !== "Bayern Munich" || event.awayTeam !== "Ajax" ||
        event.startsAt !== "2027-01-05T11:00:00+03:00" ||
        event.venue !== "Raila Odinga International Stadium, Nairobi" ||
        event.status !== "published" ||
        event.homeCrestPath !== "/assets/crest-home-360.webp" ||
        event.awayCrestPath !== "/assets/crest-away-360.webp") return;

    const expectedCategories = [
      { category_id: "bayern-east", name: "East", description: "", sort_order: 1 },
      { category_id: "bayern-north", name: "North", description: "", sort_order: 2 },
      { category_id: "bayern-west", name: "West", description: "", sort_order: 3 }
    ];
    const categories = db.prepare(`
      SELECT category_id, name, description, sort_order FROM ticket_categories
      WHERE event_id = ? ORDER BY sort_order
    `).all(eventId);
    if (JSON.stringify(categories) !== JSON.stringify(expectedCategories)) return;

    const expectedAreas = [
      { area_id: "bayern-east-101", category_id: "bayern-east", area_number: "East 101", level: null, photo_path: null, price_ks: 2500, sale_status: "soon", sort_order: 1 },
      { area_id: "bayern-east-102", category_id: "bayern-east", area_number: "East 102", level: null, photo_path: null, price_ks: 2500, sale_status: "soon", sort_order: 2 },
      { area_id: "bayern-north-201", category_id: "bayern-north", area_number: "North 201", level: null, photo_path: null, price_ks: 3500, sale_status: "soon", sort_order: 3 },
      { area_id: "bayern-north-202", category_id: "bayern-north", area_number: "North 202", level: null, photo_path: null, price_ks: 3500, sale_status: "soon", sort_order: 4 },
      { area_id: "bayern-west-301", category_id: "bayern-west", area_number: "West 301", level: null, photo_path: null, price_ks: 6500, sale_status: "soon", sort_order: 5 },
      { area_id: "bayern-west-302", category_id: "bayern-west", area_number: "West 302", level: null, photo_path: null, price_ks: 6500, sale_status: "soon", sort_order: 6 }
    ];
    const areas = db.prepare(`
      SELECT area_id, category_id, area_number, level, photo_path, price_ks, sale_status, sort_order
      FROM seating_areas WHERE event_id = ? ORDER BY sort_order
    `).all(eventId);
    if (JSON.stringify(areas) !== JSON.stringify(expectedAreas)) return;
    if (db.prepare(`
      SELECT 1 FROM seats s JOIN seating_areas a ON a.area_id = s.area_id
      WHERE a.event_id = ? LIMIT 1
    `).get(eventId) ||
        db.prepare("SELECT 1 FROM bookings WHERE event_id = ? LIMIT 1").get(eventId) ||
        db.prepare("SELECT 1 FROM seat_reservations WHERE event_id = ? LIMIT 1").get(eventId)) return;

    db.prepare("DELETE FROM events WHERE event_id = ?").run(eventId);
  });

  runMigration(db, 4, () => {
    addColumnIfMissing(db, "ticket_categories", "active", "INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))");
    addColumnIfMissing(db, "ticket_categories", "theme", "TEXT");
    addColumnIfMissing(db, "seating_areas", "capacity", "INTEGER");
    db.exec(`
      CREATE INDEX IF NOT EXISTS seats_area_status_order
        ON seats (area_id, blocked, row_label, seat_number);
      CREATE INDEX IF NOT EXISTS seat_reservations_seat_expiry
        ON seat_reservations (seat_id, expires_at);
      CREATE INDEX IF NOT EXISTS booking_seats_seat_status
        ON booking_seats (seat_id, status);
    `);
  });

  runMigration(db, 5, () => {
    addColumnIfMissing(db, "payment_settings", "international_instructions", "TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing(db, "payment_settings", "international_enabled", "INTEGER NOT NULL DEFAULT 0 CHECK (international_enabled IN (0, 1))");
    addColumnIfMissing(db, "manual_payments", "payment_method", "TEXT NOT NULL DEFAULT 'mpesa'");
    db.exec(`
      CREATE TABLE IF NOT EXISTS contact_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        contact_us_visible INTEGER NOT NULL DEFAULT 1 CHECK (contact_us_visible IN (0, 1)),
        help_support_visible INTEGER NOT NULL DEFAULT 1 CHECK (help_support_visible IN (0, 1)),
        email_inquiry_visible INTEGER NOT NULL DEFAULT 1 CHECK (email_inquiry_visible IN (0, 1)),
        whatsapp_visible INTEGER NOT NULL DEFAULT 0 CHECK (whatsapp_visible IN (0, 1)),
        whatsapp_url TEXT NOT NULL DEFAULT '',
        telegram_visible INTEGER NOT NULL DEFAULT 0 CHECK (telegram_visible IN (0, 1)),
        telegram_url TEXT NOT NULL DEFAULT '',
        support_information TEXT NOT NULL DEFAULT '',
        venue_location TEXT NOT NULL DEFAULT '',
        directions_url TEXT NOT NULL DEFAULT '',
        accommodation_information TEXT NOT NULL DEFAULT '',
        visa_url TEXT NOT NULL DEFAULT 'https://www.etakenya.go.ke/',
        visitor_guidance TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS support_enquiries (
        enquiry_id TEXT PRIMARY KEY,
        full_name TEXT NOT NULL,
        email TEXT NOT NULL,
        phone TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL,
        message TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'new'
          CHECK (status IN ('new', 'in_progress', 'resolved')),
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS support_enquiries_status_created
        ON support_enquiries (status, created_at DESC);
    `);
    db.prepare(`
      INSERT OR IGNORE INTO contact_settings
        (id, contact_us_visible, help_support_visible, email_inquiry_visible,
         venue_location, directions_url, visa_url, updated_at)
      VALUES (1, 1, 1, 1, ?, ?, ?, ?)
    `).run(
      "Raila Odinga International Stadium, Talanta Sports City, Ngong Rd, Nairobi.",
      "https://maps.google.com/?q=-1.30611,36.75028",
      officialVisaUrl,
      nowIso()
    );
  });

  db.prepare(`
    INSERT OR IGNORE INTO payment_settings
      (id, provider_name, business_number, account_number, instructions, enabled, updated_at)
    VALUES (1, ?, ?, ?, ?, 1, ?)
  `).run(
    "M-Pesa Paybill",
    "714777",
    "4402002445",
    "Pay using the business number and account number shown. Then submit your transaction reference for manual verification.",
    nowIso()
  );

  runMigration(db, 6, () => {
    addColumnIfMissing(
      db,
      "payment_settings",
      "active_provider",
      "TEXT NOT NULL DEFAULT 'manual' CHECK (active_provider IN ('manual', 'paystack'))"
    );
    db.exec(`
      CREATE TABLE IF NOT EXISTS paystack_transactions (
        reference TEXT PRIMARY KEY,
        payment_id TEXT NOT NULL UNIQUE REFERENCES manual_payments(id),
        booking_id TEXT NOT NULL REFERENCES bookings(booking_id),
        amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
        status TEXT NOT NULL CHECK (status IN ('initializing', 'pending', 'success', 'failed', 'expired')),
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS paystack_transactions_expiry
        ON paystack_transactions (status, expires_at);
    `);
  });

  runMigration(db, 7, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ticket_access_tokens (
        token_hash TEXT PRIMARY KEY,
        booking_id TEXT NOT NULL UNIQUE REFERENCES bookings(booking_id) ON DELETE CASCADE,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS issued_tickets (
        ticket_id TEXT PRIMARY KEY,
        booking_id TEXT NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
        seat_id TEXT NOT NULL REFERENCES seats(seat_id),
        qr_code TEXT NOT NULL UNIQUE,
        issued_at TEXT NOT NULL,
        UNIQUE (booking_id, seat_id)
      );
      CREATE INDEX IF NOT EXISTS issued_tickets_booking
        ON issued_tickets (booking_id, issued_at);
    `);
  });

  runMigration(db, 8, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        endpoint TEXT PRIMARY KEY,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        audience TEXT NOT NULL CHECK (audience IN ('public', 'admin', 'booking')),
        booking_id TEXT REFERENCES bookings(booking_id) ON DELETE CASCADE,
        admin_user_id TEXT REFERENCES admin_users(user_id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS push_subscriptions_audience
        ON push_subscriptions (audience);
      CREATE INDEX IF NOT EXISTS push_subscriptions_booking
        ON push_subscriptions (booking_id);
    `);
  });
  const confirmedBookings = db.prepare("SELECT booking_id AS bookingId FROM bookings WHERE status = 'confirmed'").all();
  for (const booking of confirmedBookings) issueBookingTickets(db, booking.bookingId);
}

function issueBookingTickets(db, bookingId) {
  if (!verifiedAndApprovedBooking(db, bookingId)) return false;
  const seats = db.prepare(`
    SELECT seat_id AS seatId FROM booking_seats
    WHERE booking_id = ? AND status = 'confirmed'
    ORDER BY seat_id
  `).all(bookingId);
  const insert = db.prepare(`
    INSERT OR IGNORE INTO issued_tickets (ticket_id, booking_id, seat_id, qr_code, issued_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  for (const seat of seats) {
    insert.run(randomId(), bookingId, seat.seatId, randomId(24), nowIso());
  }
  return true;
}

function verifiedAndApprovedBooking(db, bookingId) {
  const booking = db.prepare(`
    SELECT b.status,
           p.status AS paymentStatus,
           p.payment_method AS paymentMethod,
           pt.status AS paystackStatus
    FROM bookings b
    LEFT JOIN manual_payments p ON p.booking_id = b.booking_id
    LEFT JOIN paystack_transactions pt ON pt.booking_id = b.booking_id
    WHERE b.booking_id = ?
  `).get(bookingId);
  if (!booking || booking.status !== "confirmed" || booking.paymentStatus !== "approved") {
    return false;
  }
  if (booking.paymentMethod === "paystack") {
    return booking.paystackStatus === "success";
  }
  return true;
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

function bootstrapAdmin(db) {
  const existing = db.prepare("SELECT COUNT(*) AS count FROM admin_users").get().count;
  const password = process.env.ADMIN_PASSWORD || "";
  if (existing || !password) return;
  if (password.length < 12) {
    throw new Error("ADMIN_PASSWORD must be at least 12 characters when bootstrapping the first admin.");
  }
  if (password.length > 256) throw new Error("ADMIN_PASSWORD must not exceed 256 characters.");
  const username = (process.env.ADMIN_USERNAME || "admin").trim();
  if (!/^[a-zA-Z0-9._-]{1,80}$/.test(username)) {
    throw new Error("ADMIN_USERNAME may contain only letters, numbers, periods, underscores, and hyphens.");
  }
  const salt = randomId(16);
  db.prepare(`
    INSERT INTO admin_users (user_id, username, password_salt, password_hash, role, created_at)
    VALUES (?, ?, ?, ?, 'admin', ?)
  `).run(
    randomId(),
    username,
    salt,
    hashPassword(password, salt),
    nowIso()
  );
}

function resetAdminPassword(env = process.env) {
  const password = typeof env.ADMIN_PASSWORD === "string" ? env.ADMIN_PASSWORD : "";
  if (password.length < 12 || password.length > 256) {
    throw new Error("Set ADMIN_PASSWORD to a value between 12 and 256 characters before resetting.");
  }
  const username = typeof env.ADMIN_USERNAME === "string" ? env.ADMIN_USERNAME.trim() : "";
  if (username && !/^[a-zA-Z0-9._-]{1,80}$/.test(username)) {
    throw new Error("ADMIN_USERNAME may contain only letters, numbers, periods, underscores, and hyphens.");
  }
  const databasePath = path.resolve(
    env.DATABASE_PATH || path.join(dataDirectory, "talanta.sqlite")
  );
  if (!fs.existsSync(databasePath)) {
    throw new Error(`Database not found at ${databasePath}. Start the app once to create it.`);
  }

  const db = new DatabaseSync(databasePath);
  try {
    const user = username
      ? db.prepare("SELECT user_id AS userId, username FROM admin_users WHERE username = ?").get(username)
      : db.prepare("SELECT user_id AS userId, username FROM admin_users WHERE role = 'admin' ORDER BY created_at LIMIT 1").get();
    if (!user) {
      throw new Error(username
        ? `Admin account "${username}" was not found.`
        : "No admin account was found in the database.");
    }
    const salt = randomId(16);
    inTransaction(db, () => {
      db.prepare("UPDATE admin_users SET password_salt = ?, password_hash = ? WHERE user_id = ?")
        .run(salt, hashPassword(password, salt), user.userId);
      db.prepare("DELETE FROM admin_sessions WHERE user_id = ?").run(user.userId);
    });
    return user.username;
  } finally {
    db.close();
  }
}

function verifyPassword(password, user) {
  if (!user || typeof password !== "string") return false;
  const candidate = hashPassword(password, user.password_salt);
  return safeEqual(candidate, user.password_hash);
}

function clearExpiredReservations(db) {
  const currentTime = nowIso();
  db.prepare("DELETE FROM seat_reservations WHERE expires_at <= ?").run(currentTime);
  db.prepare("DELETE FROM admin_sessions WHERE expires_at <= ?").run(currentTime);
  db.prepare(`
    UPDATE paystack_transactions SET status = 'expired', updated_at = ?
    WHERE status = 'initializing' AND expires_at <= ?
  `).run(currentTime, currentTime);
  db.prepare(`
    UPDATE manual_payments SET status = 'declined', reviewed_at = ?,
      review_note = 'Paystack checkout expired without a confirmed payment.'
    WHERE id IN (SELECT payment_id FROM paystack_transactions WHERE status = 'expired')
      AND status = 'pending_paystack'
  `).run(currentTime);
  db.prepare(`
    UPDATE bookings SET status = 'cancelled', updated_at = ?
    WHERE booking_id IN (SELECT booking_id FROM paystack_transactions WHERE status = 'expired')
      AND status = 'awaiting_verification'
  `).run(currentTime);
  db.prepare(`
    UPDATE booking_seats SET status = 'released'
    WHERE booking_id IN (SELECT booking_id FROM paystack_transactions WHERE status = 'expired')
      AND status = 'awaiting_verification'
  `);
}

function getAdminSession(db, request) {
  const token = parseCookies(request).tsc_admin;
  if (!token || token.length > 200) return null;
  return db.prepare(`
    SELECT u.user_id AS userId, u.username, u.role, s.token_hash AS tokenHash,
           s.csrf_token AS csrfToken, s.expires_at AS expiresAt
    FROM admin_sessions s
    JOIN admin_users u ON u.user_id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1
  `).get(sha256(token), nowIso()) || null;
}

function cookieHeader(request, token, maxAge) {
  const forwardedProto = request.headers["x-forwarded-proto"];
  const secure = process.env.NODE_ENV === "production" || request.socket.encrypted ||
    (typeof forwardedProto === "string" && forwardedProto.split(",")[0].trim() === "https")
    ? "; Secure"
    : "";
  return `tsc_admin=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/api/admin; Max-Age=${maxAge}${secure}`;
}

function validateAdminWrite(request, session, response) {
  if (!session) {
    sendError(response, 401, "Admin authentication required.");
    return false;
  }
  if (!safeEqual(request.headers["x-csrf-token"], session.csrfToken)) {
    sendError(response, 403, "The admin session token is missing or expired. Reload the admin page and try again.");
    return false;
  }
  return true;
}

function publicEvent(db, eventId) {
  return db.prepare(`
    SELECT event_id AS eventId, title, home_team AS homeTeam, away_team AS awayTeam,
           starts_at AS startsAt, venue, status, home_crest_path AS homeCrestPath,
           away_crest_path AS awayCrestPath
    FROM events WHERE event_id = ? AND status = 'published'
  `).get(eventId) || null;
}

function publicArea(db, row) {
  const counts = getSeatCounts(db, row.areaId);
  const availableCount = counts.available;
  return {
    ...row,
    counts,
    availableCount,
    photoUrl: row.photoPath || "",
    saleStatus: row.saleStatus === "on_sale" && counts.total > 0 && counts.sold === counts.total
      ? "sold_out"
      : row.saleStatus
  };
}

function getPublicAreas(db, eventId, searchParams) {
  const conditions = [
    "a.event_id = ?",
    "c.active = 1",
    "a.sale_status = 'on_sale'",
    "a.level IN ('Level 1', 'Level 2', 'Level 3')",
    "EXISTS (SELECT 1 FROM seats s WHERE s.area_id = a.area_id)"
  ];
  const values = [eventId];
  const category = searchParams.get("category");
  const level = searchParams.get("level");
  if (category) {
    conditions.push("c.name = ?");
    values.push(category);
  }
  if (level) {
    conditions.push("a.level = ?");
    values.push(level);
  }
  const rows = db.prepare(`
    SELECT a.area_id AS areaId, a.event_id AS eventId, a.area_number AS areaNumber,
           a.level, a.photo_path AS photoPath, a.price_ks AS price,
           a.capacity, a.sale_status AS saleStatus, c.name AS category,
           c.description AS categoryDescription, c.theme AS categoryTheme,
           (SELECT COUNT(*) FROM seats s WHERE s.area_id = a.area_id) AS seatCount
    FROM seating_areas a
    JOIN ticket_categories c ON c.category_id = a.category_id
    WHERE ${conditions.join(" AND ")}
    ORDER BY CASE a.level WHEN 'Level 1' THEN 1 WHEN 'Level 2' THEN 2 WHEN 'Level 3' THEN 3 ELSE 4 END,
      c.sort_order, a.sort_order, a.area_number
  `).all(...values);
  return rows.map(row => publicArea(db, row));
}

function getSeatCounts(db, areaId) {
  const now = nowIso();
  const counts = db.prepare(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN s.blocked = 1 THEN 1 ELSE 0 END) AS unavailable,
      SUM(CASE WHEN s.blocked = 0 AND EXISTS (
        SELECT 1 FROM booking_seats b WHERE b.seat_id = s.seat_id
          AND b.status = 'confirmed'
      ) THEN 1 ELSE 0 END) AS sold,
      SUM(CASE WHEN s.blocked = 0 AND NOT EXISTS (
        SELECT 1 FROM booking_seats b WHERE b.seat_id = s.seat_id
          AND b.status = 'confirmed'
      ) AND (
        EXISTS (
          SELECT 1 FROM booking_seats b WHERE b.seat_id = s.seat_id
            AND b.status = 'awaiting_verification'
        ) OR EXISTS (
          SELECT 1 FROM seat_reservations r WHERE r.seat_id = s.seat_id AND r.expires_at > ?
        )
      ) THEN 1 ELSE 0 END) AS reserved,
      SUM(CASE WHEN s.blocked = 0 AND NOT EXISTS (
        SELECT 1 FROM booking_seats b WHERE b.seat_id = s.seat_id
          AND b.status IN ('awaiting_verification', 'confirmed')
      ) AND NOT EXISTS (
        SELECT 1 FROM seat_reservations r WHERE r.seat_id = s.seat_id AND r.expires_at > ?
      ) THEN 1 ELSE 0 END) AS available
    FROM seats s WHERE s.area_id = ?
  `).get(now, now, areaId);
  return Object.fromEntries(
    Object.entries(counts).map(([key, value]) => [key, value || 0])
  );
}

function getPublicSeats(db, eventId, areaId, searchParams) {
  const now = nowIso();
  const requestedLimit = Number(searchParams.get("limit"));
  const requestedOffset = Number(searchParams.get("offset"));
  const pageSize = Number.isSafeInteger(requestedLimit) && requestedLimit > 0
    ? Math.min(300, requestedLimit)
    : 200;
  const offset = Number.isSafeInteger(requestedOffset) && requestedOffset > 0 ? requestedOffset : 0;
  const area = db.prepare(`
    SELECT a.area_id AS areaId, a.event_id AS eventId, a.sale_status AS saleStatus,
           a.capacity
    FROM seating_areas a JOIN ticket_categories c ON c.category_id = a.category_id
    WHERE a.area_id = ? AND a.event_id = ? AND c.active = 1
      AND a.sale_status = 'on_sale'
      AND EXISTS (SELECT 1 FROM seats s WHERE s.area_id = a.area_id)
  `).get(areaId, eventId);
  if (!area) return null;
  const seats = db.prepare(`
    SELECT s.seat_id AS seatId, s.row_label AS rowLabel, s.seat_number AS seatNumber,
      CASE
        WHEN s.blocked = 1 THEN 'blocked'
        WHEN EXISTS (
          SELECT 1 FROM booking_seats b
          WHERE b.seat_id = s.seat_id AND b.status = 'confirmed'
        ) THEN 'sold'
        WHEN EXISTS (
          SELECT 1 FROM booking_seats b
          WHERE b.seat_id = s.seat_id AND b.status = 'awaiting_verification'
        ) THEN 'reserved'
        WHEN EXISTS (
          SELECT 1 FROM seat_reservations r
          WHERE r.seat_id = s.seat_id AND r.expires_at > ?
        ) THEN 'reserved'
        ELSE 'available'
      END AS status
    FROM seats s WHERE s.area_id = ?
    ORDER BY s.row_label, s.seat_number LIMIT ? OFFSET ?
  `).all(now, areaId, pageSize, offset);
  const counts = getSeatCounts(db, areaId);
  return { ...area, seats, counts, offset, limit: pageSize };
}

function getImageType(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { extension: ".jpg", contentType: "image/jpeg" };
  }
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return { extension: ".png", contentType: "image/png" };
  }
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" &&
      buffer.toString("ascii", 8, 12) === "WEBP") {
    return { extension: ".webp", contentType: "image/webp" };
  }
  return null;
}

function makeReference(prefix) {
  return `${prefix}-${crypto.randomBytes(5).toString("hex").toUpperCase()}`;
}

function createApplication(options = {}) {
  const paystackEnvironment = validatePaystackEnvironment();
  const paystackSecretKey = (process.env.PAYSTACK_SECRET_KEY || "").trim();
  const paystackWebhookSecret = (process.env.PAYSTACK_WEBHOOK_SECRET || "").trim();
  const publicBaseUrl = (options.publicBaseUrl || process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
  const ticketBaseUrl = publicBaseUrl || (process.env.NODE_ENV === "production"
    ? ""
    : `http://localhost:${Number(process.env.PORT) || 3000}`);
  const paystackFetch = options.paystackFetch || globalThis.fetch;
  const paystackReady = paystackEnvironment.enabled && Boolean(publicBaseUrl);
  const databasePath = path.resolve(options.databasePath || process.env.DATABASE_PATH || path.join(dataDirectory, "talanta.sqlite"));
  const uploadsPath = path.resolve(options.uploadsPath || process.env.UPLOADS_PATH || path.join(path.dirname(databasePath), "uploads"));
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  fs.mkdirSync(uploadsPath, { recursive: true });
  const db = new DatabaseSync(databasePath);
  migrateDatabase(db);
  bootstrapAdmin(db);

  const vapidPublicKey = (process.env.VAPID_PUBLIC_KEY || "").trim();
  const vapidPrivateKey = (process.env.VAPID_PRIVATE_KEY || "").trim();
  const vapidSubject = (process.env.VAPID_SUBJECT || "").trim() || "mailto:admin@localhost";
  const pushReady = Boolean(vapidPublicKey && vapidPrivateKey);
  if (pushReady) {
    webPush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
  }

  async function sendPushNotifications(audience, payload, bookingId = null) {
    if (!pushReady) return;
    const subscriptions = bookingId
      ? db.prepare(`
          SELECT endpoint, p256dh, auth FROM push_subscriptions
          WHERE audience = ? AND booking_id = ?
        `).all(audience, bookingId)
      : db.prepare(`
          SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE audience = ?
        `).all(audience);
    await Promise.all(subscriptions.map(async subscription => {
      try {
        await webPush.sendNotification({
          endpoint: subscription.endpoint,
          keys: { p256dh: subscription.p256dh, auth: subscription.auth }
        }, JSON.stringify(payload));
      } catch (error) {
        if (error.statusCode === 404 || error.statusCode === 410) {
          db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(subscription.endpoint);
        }
      }
    }));
  }

  const paymentSettings = db.prepare(`
    SELECT provider_name AS providerName, business_number AS businessNumber,
           account_number AS accountNumber, instructions, enabled,
           international_instructions AS internationalInstructions,
           international_enabled AS internationalEnabled,
           active_provider AS activeProvider
    FROM payment_settings WHERE id = 1
  `);
  const adminPaymentSettings = db.prepare("SELECT * FROM payment_settings WHERE id = 1");
  const updatePaymentSettings = db.prepare(`
    UPDATE payment_settings
    SET provider_name = ?, business_number = ?, account_number = ?,
        instructions = ?, enabled = ?, international_instructions = ?,
        international_enabled = ?, active_provider = ?, updated_at = ?
    WHERE id = 1
  `);
  const enquiryAttempts = new Map();
  function getAdminSiteSettings() {
    const settings = db.prepare("SELECT * FROM contact_settings WHERE id = 1").get();
    return {
      contactUsVisible: Boolean(settings.contact_us_visible),
      helpSupportVisible: Boolean(settings.help_support_visible),
      emailInquiryVisible: Boolean(settings.email_inquiry_visible),
      email: officialContactEmail,
      whatsappVisible: Boolean(settings.whatsapp_visible),
      whatsappUrl: settings.whatsapp_url,
      telegramVisible: Boolean(settings.telegram_visible),
      telegramUrl: settings.telegram_url,
      supportInformation: settings.support_information,
      venueLocation: settings.venue_location,
      directionsUrl: settings.directions_url,
      accommodationInformation: settings.accommodation_information,
      visaUrl: settings.visa_url,
      visitorGuidance: settings.visitor_guidance
    };
  }
  function getPublicSiteSettings() {
    const settings = getAdminSiteSettings();
    const whatsappVisible = Boolean(settings.whatsappVisible && settings.whatsappUrl);
    const telegramVisible = Boolean(settings.telegramVisible && settings.telegramUrl);
    return {
      ...settings,
      whatsappVisible,
      whatsappUrl: whatsappVisible ? settings.whatsappUrl : "",
      telegramVisible,
      telegramUrl: telegramVisible ? settings.telegramUrl : ""
    };
  }

  async function requestPaystack(endpoint, method, payload) {
    if (!paystackReady) throw new Error("Paystack checkout is not configured.");
    const response = await paystackFetch(`https://api.paystack.co${endpoint}`, {
      method,
      headers: {
        Authorization: `Bearer ${paystackSecretKey}`,
        "Content-Type": "application/json"
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: AbortSignal.timeout(10000)
    });
    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error("Paystack returned an unreadable response.");
    }
    if (!response.ok || result.status !== true) {
      throw new Error(typeof result.message === "string" ? result.message : "Paystack request failed.");
    }
    return result.data;
  }

  function releasePaystackBooking(reference, failedStatus = "failed") {
    const transaction = db.prepare(`
      SELECT payment_id AS paymentId, booking_id AS bookingId, status
      FROM paystack_transactions WHERE reference = ?
    `).get(reference);
    if (!transaction || transaction.status === "success") return;
    const currentTime = nowIso();
    inTransaction(db, () => {
      db.prepare(`
        UPDATE paystack_transactions SET status = ?, updated_at = ?
        WHERE reference = ? AND status IN ('initializing', 'pending')
      `).run(failedStatus, currentTime, reference);
      db.prepare(`
        UPDATE manual_payments SET status = 'declined', reviewed_at = ?,
          review_note = 'Paystack checkout was not completed.'
        WHERE id = ? AND status = 'pending_paystack'
      `).run(currentTime, transaction.paymentId);
      db.prepare(`
        UPDATE bookings SET status = 'cancelled', updated_at = ?
        WHERE booking_id = ? AND status = 'awaiting_verification'
      `).run(currentTime, transaction.bookingId);
      db.prepare(`
        UPDATE booking_seats SET status = 'released'
        WHERE booking_id = ? AND status = 'awaiting_verification'
      `).run(transaction.bookingId);
    });
  }

  async function verifyPaystackPayment(reference) {
    clearExpiredReservations(db);
    const transaction = db.prepare(`
      SELECT p.payment_id AS paymentId, p.booking_id AS bookingId,
             p.amount_minor AS amountMinor, p.status,
             b.booking_reference AS bookingReference, b.event_id AS eventId
      FROM paystack_transactions p
      JOIN bookings b ON b.booking_id = p.booking_id
      WHERE p.reference = ?
    `).get(reference);
    if (!transaction) return { error: "Paystack transaction not found.", statusCode: 404 };
    if (transaction.status === "success") {
      return { status: "success", bookingReference: transaction.bookingReference, eventId: transaction.eventId };
    }
    if (transaction.status === "failed" || transaction.status === "expired") {
      return { status: transaction.status, bookingReference: transaction.bookingReference, eventId: transaction.eventId };
    }

    const verified = await requestPaystack(
      `/transaction/verify/${encodeURIComponent(reference)}`,
      "GET"
    );
    if (verified.reference !== reference || verified.currency !== "KES" ||
        verified.amount !== transaction.amountMinor) {
      return { error: "Paystack transaction details did not match the booking.", statusCode: 409 };
    }
    if (verified.status === "success") {
      const currentTime = nowIso();
      const result = inTransaction(db, () => {
        const latest = db.prepare(`
          SELECT p.status, b.status AS bookingStatus
          FROM paystack_transactions p JOIN bookings b ON b.booking_id = p.booking_id
          WHERE p.reference = ?
        `).get(reference);
        if (latest.status === "success") return "success";
        if (latest.status === "expired" || latest.status === "failed" ||
            latest.bookingStatus !== "awaiting_verification") return latest.status;
        db.prepare(`
          UPDATE paystack_transactions SET status = 'success', updated_at = ?
          WHERE reference = ?
        `).run(currentTime, reference);
        db.prepare(`
          UPDATE manual_payments SET status = 'awaiting_verification',
            review_note = 'Paystack payment verified; awaiting administrator approval.'
          WHERE id = ? AND status = 'pending_paystack'
        `).run(transaction.paymentId);
        return "success";
      });
      if (result === "success") {
        void sendPushNotifications("admin", {
          title: "Paystack payment verified",
          body: `Payment for booking ${transaction.bookingReference} is awaiting approval.`,
          url: "/admin.html"
        });
      }
      return { status: result, bookingReference: transaction.bookingReference, eventId: transaction.eventId };
    }
    if (["failed", "abandoned"].includes(verified.status)) {
      releasePaystackBooking(reference);
      return { status: "failed", bookingReference: transaction.bookingReference, eventId: transaction.eventId };
    }
    return { status: "pending", bookingReference: transaction.bookingReference, eventId: transaction.eventId };
  }

  async function reconcileExpiredPaystackTransactions() {
    const currentTime = nowIso();
    const transactions = db.prepare(`
      SELECT reference FROM paystack_transactions
      WHERE status = 'pending' AND expires_at <= ?
    `).all(currentTime);
    for (const transaction of transactions) {
      try {
        const result = await verifyPaystackPayment(transaction.reference);
        if (result.status === "pending") {
          db.prepare(`
            UPDATE paystack_transactions SET expires_at = ?, updated_at = ?
            WHERE reference = ? AND status = 'pending'
          `).run(new Date(Date.now() + 5 * 60 * 1000).toISOString(), nowIso(), transaction.reference);
        }
      } catch (error) {
        console.error(`Could not reconcile Paystack transaction ${transaction.reference}:`, error);
        db.prepare(`
          UPDATE paystack_transactions SET expires_at = ?, updated_at = ?
          WHERE reference = ? AND status = 'pending'
        `).run(new Date(Date.now() + 5 * 60 * 1000).toISOString(), nowIso(), transaction.reference);
      }
    }
  }

  const server = http.createServer((request, response) => {
    handle(request, response).catch(error => {
      console.error(error);
      if (!response.headersSent) {
        const status = error.statusCode || 500;
        sendError(response, status, status < 500 ? error.message : "The request could not be completed.");
      } else {
        response.destroy();
      }
    });
  });

  function roleAllowed(session, minimumRole) {
    if (!session) return false;
    return minimumRole === "staff" || session.role === "admin";
  }

  function requireRole(session, minimumRole, response) {
    if (!session) {
      sendError(response, 401, "Admin authentication required.");
      return false;
    }
    if (!roleAllowed(session, minimumRole)) {
      sendError(response, 403, "Your account is not authorized to perform this action.");
      return false;
    }
    return true;
  }

  function createReservation(eventId, areaId, seatIds) {
    if (!Array.isArray(seatIds) || seatIds.length < 1 || seatIds.length > 6 ||
        seatIds.some(id => typeof id !== "string") || new Set(seatIds).size !== seatIds.length) {
      return { error: "Select between one and six distinct seats.", status: 400 };
    }
    return inTransaction(db, () => {
      clearExpiredReservations(db);
      const event = publicEvent(db, eventId);
      if (!event) return { error: "Event not found or not available.", status: 404 };
      const area = db.prepare(`
        SELECT area_id AS areaId, sale_status AS saleStatus
        FROM seating_areas a JOIN ticket_categories c ON c.category_id = a.category_id
        WHERE a.area_id = ? AND a.event_id = ? AND c.active = 1
      `).get(areaId, eventId);
      if (!area || area.saleStatus !== "on_sale") {
        return { error: "This seating area is not currently on sale.", status: 409 };
      }
      const placeholders = seatIds.map(() => "?").join(",");
      const seats = db.prepare(`
        SELECT seat_id AS seatId, blocked
        FROM seats WHERE area_id = ? AND seat_id IN (${placeholders})
      `).all(areaId, ...seatIds);
      if (seats.length !== seatIds.length || seats.some(seat => seat.blocked)) {
        return { error: "One or more selected seats are unavailable.", status: 409 };
      }
      const booked = db.prepare(`
        SELECT seat_id FROM booking_seats
        WHERE seat_id IN (${placeholders}) AND status IN ('awaiting_verification', 'confirmed')
        LIMIT 1
      `).get(...seatIds);
      if (booked) return { error: "One or more selected seats are already booked.", status: 409 };
      const price = db.prepare("SELECT price_ks AS price FROM seating_areas WHERE area_id = ?").get(areaId).price;
      const holdId = randomId(16);
      const accessToken = crypto.randomBytes(32).toString("base64url");
      const tokenHash = sha256(accessToken);
      const expiresAt = new Date(Date.now() + reservationMilliseconds).toISOString();
      const insert = db.prepare(`
        INSERT INTO seat_reservations
          (hold_id, event_id, seat_id, access_token_hash, price_ks, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      try {
        for (const seatId of seatIds) insert.run(holdId, eventId, seatId, tokenHash, price, expiresAt, nowIso());
      } catch (error) {
        if (isUniqueConstraint(error)) {
          return { error: "A selected seat was just reserved by someone else. Refresh availability and try again.", status: 409 };
        }
        throw error;
      }
      return { holdId, accessToken, expiresAt };
    });
  }

  function adminUserForRequest(request) {
    const session = getAdminSession(db, request);
    if (session && new Date(session.expiresAt).getTime() - Date.now() < 60 * 60 * 1000) {
      const newExpiry = new Date(Date.now() + sessionMilliseconds).toISOString();
      db.prepare("UPDATE admin_sessions SET expires_at = ? WHERE token_hash = ?").run(newExpiry, session.tokenHash);
      session.expiresAt = newExpiry;
    }
    return session;
  }

  async function handleAdmin(request, response, url, session) {
    const method = request.method;
    const parts = url.pathname.split("/").filter(Boolean);
    if (method === "GET" && url.pathname === "/api/admin/session") {
      if (!session) return sendError(response, 401, "Admin authentication required.");
      return sendJson(response, 200, {
        userId: session.userId,
        username: session.username,
        role: session.role,
        csrfToken: session.csrfToken
      });
    }
    if (method === "DELETE" && url.pathname === "/api/admin/session") {
      if (!validateAdminWrite(request, session, response)) return;
      db.prepare("DELETE FROM admin_sessions WHERE token_hash = ?").run(session.tokenHash);
      response.writeHead(204, {
        "Set-Cookie": cookieHeader(request, "", 0),
        "Cache-Control": "no-store"
      });
      return response.end();
    }
    if (["POST", "PUT", "PATCH", "DELETE"].includes(method) &&
        !validateAdminWrite(request, session, response)) return;

    if (url.pathname === "/api/admin/site-settings") {
      if (!requireRole(session, "admin", response)) return;
      if (method === "GET") {
        return sendJson(response, 200, getAdminSiteSettings());
      }
      if (method === "PUT") {
        const body = await readJson(request);
        const visibilityFields = [
          body.contactUsVisible, body.helpSupportVisible, body.emailInquiryVisible,
          body.whatsappVisible, body.telegramVisible
        ];
        if (visibilityFields.some(value => typeof value !== "boolean") ||
            typeof body.whatsappUrl !== "string" || body.whatsappUrl.length > 500 ||
            typeof body.telegramUrl !== "string" || body.telegramUrl.length > 500 ||
            typeof body.supportInformation !== "string" || body.supportInformation.length > 2000 ||
            typeof body.venueLocation !== "string" || body.venueLocation.length > 500 ||
            typeof body.directionsUrl !== "string" || body.directionsUrl.length > 500 ||
            typeof body.accommodationInformation !== "string" || body.accommodationInformation.length > 2000 ||
            typeof body.visaUrl !== "string" || body.visaUrl.length > 500 ||
            typeof body.visitorGuidance !== "string" || body.visitorGuidance.length > 2000 ||
            (body.whatsappUrl.trim() && !validHttpsUrl(body.whatsappUrl, ["wa.me", "whatsapp.com", "api.whatsapp.com"])) ||
            (body.telegramUrl.trim() && !validHttpsUrl(body.telegramUrl, ["t.me", "telegram.me"])) ||
            (body.whatsappVisible && !body.whatsappUrl.trim()) ||
            (body.telegramVisible && !body.telegramUrl.trim()) ||
            (body.directionsUrl.trim() && !validHttpsUrl(body.directionsUrl)) ||
            !validVisaUrl(body.visaUrl)) {
          return sendError(response, 400, "Check the contact links, visitor information, visibility options, and official visa link.");
        }
        db.prepare(`
          UPDATE contact_settings
          SET contact_us_visible = ?, help_support_visible = ?, email_inquiry_visible = ?,
              whatsapp_visible = ?, whatsapp_url = ?, telegram_visible = ?, telegram_url = ?,
              support_information = ?, venue_location = ?, directions_url = ?,
              accommodation_information = ?, visa_url = ?, visitor_guidance = ?, updated_at = ?
          WHERE id = 1
        `).run(
          body.contactUsVisible ? 1 : 0,
          body.helpSupportVisible ? 1 : 0,
          body.emailInquiryVisible ? 1 : 0,
          body.whatsappVisible ? 1 : 0,
          body.whatsappUrl.trim(),
          body.telegramVisible ? 1 : 0,
          body.telegramUrl.trim(),
          body.supportInformation.trim(),
          body.venueLocation.trim(),
          body.directionsUrl.trim(),
          body.accommodationInformation.trim(),
          body.visaUrl.trim(),
          body.visitorGuidance.trim(),
          nowIso()
        );
        return sendJson(response, 200, { saved: true });
      }
    }

    if (url.pathname === "/api/admin/enquiries" && method === "GET") {
      if (!requireRole(session, "admin", response)) return;
      return sendJson(response, 200, db.prepare(`
        SELECT enquiry_id AS enquiryId, full_name AS fullName, email, phone,
               subject, message, status, created_at AS createdAt
        FROM support_enquiries ORDER BY created_at DESC LIMIT 200
      `).all());
    }
    const enquiryMatch = url.pathname.match(/^\/api\/admin\/enquiries\/([^/]+)$/);
    if (enquiryMatch && method === "PATCH") {
      if (!requireRole(session, "admin", response)) return;
      const body = await readJson(request);
      if (!["new", "in_progress", "resolved"].includes(body.status)) {
        return sendError(response, 400, "Choose a valid enquiry status.");
      }
      const updated = db.prepare("UPDATE support_enquiries SET status = ? WHERE enquiry_id = ?")
        .run(body.status, decodeURIComponent(enquiryMatch[1]));
      if (!updated.changes) return sendError(response, 404, "Enquiry not found.");
      return sendJson(response, 200, { saved: true });
    }
    if (enquiryMatch && method === "DELETE") {
      if (!requireRole(session, "admin", response)) return;
      const deleted = db.prepare("DELETE FROM support_enquiries WHERE enquiry_id = ?")
        .run(decodeURIComponent(enquiryMatch[1]));
      if (!deleted.changes) return sendError(response, 404, "Enquiry not found.");
      return sendJson(response, 200, { deleted: true });
    }

    const isSettingsRoute = url.pathname === "/api/admin/payment-settings";
    if (isSettingsRoute) {
      if (!requireRole(session, "admin", response)) return;
      if (method === "GET") {
        const settings = adminPaymentSettings.get();
        return sendJson(response, 200, {
          ...settings,
          enabled: Boolean(settings.enabled),
          international_enabled: Boolean(settings.international_enabled),
          paystack_configured: paystackReady
        });
      }
      if (method === "PUT") {
        const body = await readJson(request);
        const existing = adminPaymentSettings.get();
        const internationalInstructions = body.internationalInstructions === undefined
          ? existing.international_instructions
          : body.internationalInstructions;
        const internationalEnabled = body.internationalEnabled === undefined
          ? Boolean(existing.international_enabled)
          : body.internationalEnabled;
        const activeProvider = "manual";
        if (!validText(body.providerName, 80) ||
            !validText(body.businessNumber, 50) ||
            !validText(body.accountNumber, 80) ||
            typeof body.instructions !== "string" ||
            body.instructions.trim().length > 1000 ||
            typeof body.enabled !== "boolean" ||
            typeof internationalInstructions !== "string" ||
            internationalInstructions.trim().length > 2000 ||
            typeof internationalEnabled !== "boolean" ||
            (internationalEnabled && !internationalInstructions.trim()) ||
            activeProvider !== "manual") {
          return sendError(response, 400, "Check the payment settings and try again.");
        }
        updatePaymentSettings.run(
          body.providerName.trim(), body.businessNumber.trim(), body.accountNumber.trim(),
          body.instructions.trim(), body.enabled ? 1 : 0, internationalInstructions.trim(),
          internationalEnabled ? 1 : 0, activeProvider, nowIso()
        );
        return sendJson(response, 200, { saved: true });
      }
    }

    if (url.pathname === "/api/admin/manual-payments" && method === "GET") {
      if (!requireRole(session, "staff", response)) return;
      const status = url.searchParams.get("status");
      const rows = status
        ? db.prepare(`
          SELECT p.id, p.customer_name AS customerName, p.contact, p.payment_method AS paymentMethod,
                 p.section, p.quantity,
                 p.amount, p.transaction_reference AS transactionReference, p.status,
                 p.created_at AS createdAt, p.booking_id AS bookingId,
                 b.booking_reference AS bookingReference, p.review_note AS reviewNote
          FROM manual_payments p LEFT JOIN bookings b ON b.booking_id = p.booking_id
          WHERE p.status = ? ORDER BY p.created_at DESC LIMIT 200
        `).all(status)
        : db.prepare(`
          SELECT p.id, p.customer_name AS customerName, p.contact, p.payment_method AS paymentMethod,
                 p.section, p.quantity,
                 p.amount, p.transaction_reference AS transactionReference, p.status,
                 p.created_at AS createdAt, p.booking_id AS bookingId,
                 b.booking_reference AS bookingReference, p.review_note AS reviewNote
          FROM manual_payments p LEFT JOIN bookings b ON b.booking_id = p.booking_id
          ORDER BY p.created_at DESC LIMIT 200
        `).all();
      return sendJson(response, 200, rows);
    }

    const reviewMatch = url.pathname.match(/^\/api\/admin\/manual-payments\/([^/]+)\/review$/);
    if (reviewMatch && method === "POST") {
      if (!requireRole(session, "admin", response)) return;
      const body = await readJson(request);
      if (!["approved", "declined"].includes(body.decision) ||
          typeof body.note !== "string" || body.note.trim().length > 1000) {
        return sendError(response, 400, "Provide an approval or decline decision and a note of at most 1,000 characters.");
      }
      const paymentId = decodeURIComponent(reviewMatch[1]);
      const result = inTransaction(db, () => {
        const payment = db.prepare("SELECT id, booking_id AS bookingId, status FROM manual_payments WHERE id = ?").get(paymentId);
        if (!payment) return { status: 404, error: "Payment reference not found." };
        if (payment.status !== "awaiting_verification") {
          return { status: 409, error: "This payment reference has already been reviewed." };
        }
        const reviewedAt = nowIso();
        db.prepare(`
          UPDATE manual_payments
          SET status = ?, reviewed_at = ?, reviewed_by = ?, review_note = ?
          WHERE id = ?
        `).run(body.decision, reviewedAt, session.userId, body.note.trim(), paymentId);
        if (payment.bookingId) {
          const bookingStatus = body.decision === "approved" ? "confirmed" : "declined";
          db.prepare("UPDATE bookings SET status = ?, updated_at = ? WHERE booking_id = ?")
            .run(bookingStatus, reviewedAt, payment.bookingId);
          if (body.decision === "declined") {
            db.prepare("UPDATE booking_seats SET status = 'released' WHERE booking_id = ?")
              .run(payment.bookingId);
            db.prepare("DELETE FROM issued_tickets WHERE booking_id = ?").run(payment.bookingId);
          } else {
            db.prepare("UPDATE booking_seats SET status = 'confirmed' WHERE booking_id = ?")
              .run(payment.bookingId);
            issueBookingTickets(db, payment.bookingId);
            const existingAccess = db.prepare(`
              SELECT 1 FROM ticket_access_tokens WHERE booking_id = ?
            `).get(payment.bookingId);
            if (!existingAccess) {
              const accessToken = randomId(32);
              db.prepare(`
                INSERT INTO ticket_access_tokens (token_hash, booking_id, created_at)
                VALUES (?, ?, ?)
              `).run(sha256(accessToken), payment.bookingId, reviewedAt);
              return {
                reviewed: true,
                status: body.decision,
                ticketUrl: `/tickets.html#${accessToken}`
              };
            }
          }
        }
        return { reviewed: true, status: body.decision };
      });
      if (result.error) return sendError(response, result.status, result.error);
      if (result.reviewed && result.status === "approved" && paymentId) {
        void sendPushNotifications("booking", {
          title: "Your tickets are available",
          body: "Payment approved. Open the app to view and print your tickets.",
          url: result.ticketUrl || "/login.html"
        }, db.prepare("SELECT booking_id AS bookingId FROM manual_payments WHERE id = ?").get(paymentId)?.bookingId);
      }
      return sendJson(response, 200, result);
    }

    if (url.pathname === "/api/admin/events" && method === "GET") {
      if (!requireRole(session, "admin", response)) return;
      return sendJson(response, 200, db.prepare(`
        SELECT e.event_id AS eventId, e.title, e.home_team AS homeTeam, e.away_team AS awayTeam,
               e.starts_at AS startsAt, e.venue, e.status,
               e.home_crest_path AS homeCrestPath, e.away_crest_path AS awayCrestPath,
               (SELECT COUNT(*) FROM seating_areas a WHERE a.event_id = e.event_id) AS areaCount,
               (SELECT COUNT(*) FROM seats s JOIN seating_areas a ON a.area_id = s.area_id
                WHERE a.event_id = e.event_id) AS seatCount
        FROM events e ORDER BY e.starts_at DESC
      `).all());
    }
    if (url.pathname === "/api/admin/events" && method === "POST") {
      if (!requireRole(session, "admin", response)) return;
      const body = await readJson(request);
      if (!validSlug(body.eventId) || !validText(body.title, 160) ||
          !validText(body.homeTeam, 100) || !validText(body.awayTeam, 100) ||
          !validDate(body.startsAt) || !validText(body.venue, 180) ||
          !["draft", "published", "archived"].includes(body.status || "draft") ||
          !validImagePath(body.homeCrestPath) || !validImagePath(body.awayCrestPath)) {
        return sendError(response, 400, "Provide a valid event ID, teams, date, venue, and status.");
      }
      try {
        db.prepare(`
          INSERT INTO events
            (event_id, title, home_team, away_team, starts_at, venue, status,
             home_crest_path, away_crest_path, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          body.eventId, body.title.trim(), body.homeTeam.trim(), body.awayTeam.trim(),
          body.startsAt, body.venue.trim(), body.status || "draft",
          typeof body.homeCrestPath === "string" ? body.homeCrestPath.trim() : null,
          typeof body.awayCrestPath === "string" ? body.awayCrestPath.trim() : null,
          nowIso(), nowIso()
        );
      } catch (error) {
        if (error.code === "ERR_SQLITE_CONSTRAINT_PRIMARYKEY" || isUniqueConstraint(error)) {
          return sendError(response, 409, "That event ID is already in use.");
        }
        throw error;
      }
      if ((body.status || "draft") === "published") {
        void sendPushNotifications("public", {
          title: "New event published",
          body: body.title.trim(),
          url: `/seat.html?event=${encodeURIComponent(body.eventId)}`
        });
      }
      return sendJson(response, 201, { eventId: body.eventId });
    }

    const eventMatch = url.pathname.match(/^\/api\/admin\/events\/([^/]+)$/);
    if (eventMatch && method === "PUT") {
      if (!requireRole(session, "admin", response)) return;
      const eventId = decodeURIComponent(eventMatch[1]);
      const body = await readJson(request);
      if (!validText(body.title, 160) || !validText(body.homeTeam, 100) ||
          !validText(body.awayTeam, 100) || !validDate(body.startsAt) ||
          !validText(body.venue, 180) ||
          !["draft", "published", "archived"].includes(body.status) ||
          !validImagePath(body.homeCrestPath) || !validImagePath(body.awayCrestPath)) {
        return sendError(response, 400, "Provide valid event details and status.");
      }
      const updated = db.prepare(`
        UPDATE events SET title = ?, home_team = ?, away_team = ?, starts_at = ?, venue = ?,
          status = ?, home_crest_path = ?, away_crest_path = ?, updated_at = ?
        WHERE event_id = ?
      `).run(
        body.title.trim(), body.homeTeam.trim(), body.awayTeam.trim(), body.startsAt,
        body.venue.trim(), body.status,
        typeof body.homeCrestPath === "string" ? body.homeCrestPath.trim() : null,
        typeof body.awayCrestPath === "string" ? body.awayCrestPath.trim() : null,
        nowIso(), eventId
      );
      if (!updated.changes) return sendError(response, 404, "Event not found.");
      if (body.status === "published") {
        void sendPushNotifications("public", {
          title: "Event update",
          body: body.title.trim(),
          url: `/seat.html?event=${encodeURIComponent(eventId)}`
        });
      }
      return sendJson(response, 200, { saved: true });
    }
    if (eventMatch && method === "DELETE") {
      if (!requireRole(session, "admin", response)) return;
      const eventId = decodeURIComponent(eventMatch[1]);
      const hasBookings = db.prepare("SELECT 1 FROM bookings WHERE event_id = ? LIMIT 1").get(eventId);
      const hasReservations = db.prepare("SELECT 1 FROM seat_reservations WHERE event_id = ? AND expires_at > ? LIMIT 1")
        .get(eventId, nowIso());
      if (hasBookings || hasReservations) return sendError(response, 409, "Events with reservation or booking history must be archived, not deleted.");
      const deleted = db.prepare("DELETE FROM events WHERE event_id = ?").run(eventId);
      if (!deleted.changes) return sendError(response, 404, "Event not found.");
      return sendJson(response, 200, { deleted: true });
    }

    const eventCategoriesMatch = url.pathname.match(/^\/api\/admin\/events\/([^/]+)\/categories$/);
    if (eventCategoriesMatch && method === "GET") {
      if (!requireRole(session, "admin", response)) return;
      const eventId = decodeURIComponent(eventCategoriesMatch[1]);
      return sendJson(response, 200, db.prepare(`
        SELECT category_id AS categoryId, event_id AS eventId, name, description,
               sort_order AS sortOrder, active, theme
        FROM ticket_categories WHERE event_id = ? ORDER BY sort_order, name
      `).all(eventId));
    }
    if (eventCategoriesMatch && method === "POST") {
      if (!requireRole(session, "admin", response)) return;
      const eventId = decodeURIComponent(eventCategoriesMatch[1]);
      const body = await readJson(request);
      if (!validText(body.name, 80) || typeof body.description !== "string" ||
          body.description.length > 500 || !validSortOrder(body.sortOrder) ||
          (body.active !== undefined && typeof body.active !== "boolean") ||
          !validCategoryTheme(body.theme)) {
        return sendError(response, 400, "Provide a valid category name, description, display order, status, and theme.");
      }
      if (!db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(eventId)) {
        return sendError(response, 404, "Event not found.");
      }
      const categoryId = randomId();
      try {
        db.prepare(`
          INSERT INTO ticket_categories
            (category_id, event_id, name, description, sort_order, active, theme)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          categoryId, eventId, body.name.trim(), body.description.trim(), body.sortOrder || 0,
          body.active === false ? 0 : 1, body.theme || null
        );
      } catch (error) {
        if (isUniqueConstraint(error)) return sendError(response, 409, "That category already exists.");
        throw error;
      }
      return sendJson(response, 201, { categoryId });
    }
    const categoryMatch = url.pathname.match(/^\/api\/admin\/categories\/([^/]+)$/);
    if (categoryMatch && method === "PUT") {
      if (!requireRole(session, "admin", response)) return;
      const categoryId = decodeURIComponent(categoryMatch[1]);
      const body = await readJson(request);
      if (!validText(body.name, 80) || typeof body.description !== "string" ||
          body.description.length > 500 || !validSortOrder(body.sortOrder) ||
          typeof body.active !== "boolean" || !validCategoryTheme(body.theme)) {
        return sendError(response, 400, "Provide a valid category name, description, display order, status, and theme.");
      }
      try {
        const updated = db.prepare(`
          UPDATE ticket_categories SET name = ?, description = ?, sort_order = ?, active = ?, theme = ?
          WHERE category_id = ?
        `).run(
          body.name.trim(), body.description.trim(), body.sortOrder || 0,
          body.active ? 1 : 0, body.theme || null, categoryId
        );
        if (!updated.changes) return sendError(response, 404, "Ticket category not found.");
      } catch (error) {
        if (isUniqueConstraint(error)) return sendError(response, 409, "That category already exists for this event.");
        throw error;
      }
      return sendJson(response, 200, { saved: true });
    }
    if (categoryMatch && method === "DELETE") {
      if (!requireRole(session, "admin", response)) return;
      const categoryId = decodeURIComponent(categoryMatch[1]);
      const used = db.prepare("SELECT 1 FROM seating_areas WHERE category_id = ? LIMIT 1").get(categoryId);
      if (used) return sendError(response, 409, "Move or remove the category's seating areas before deleting it.");
      const deleted = db.prepare("DELETE FROM ticket_categories WHERE category_id = ?").run(categoryId);
      if (!deleted.changes) return sendError(response, 404, "Ticket category not found.");
      return sendJson(response, 200, { deleted: true });
    }

    if (url.pathname === "/api/admin/areas" && method === "POST") {
      if (!requireRole(session, "admin", response)) return;
      const body = await readJson(request);
      if (!validText(body.eventId, 120) || !validText(body.categoryId, 80) ||
          !validText(body.areaNumber, 80) || !stadiumLevels.includes(body.level) ||
          !Number.isInteger(body.capacity) || body.capacity < 1 || body.capacity > 60000 ||
          !Number.isInteger(body.price) || body.price < 0 || body.price > 10000000 ||
          !["soon", "on_sale", "closed"].includes(body.saleStatus || "soon") ||
          !validSortOrder(body.sortOrder) || !validImagePath(body.photoPath) ||
          !imagePathExists(body.photoPath, root, uploadsPath)) {
        return sendError(response, 400, "Check the seating area, price, level, category, and sale status.");
      }
      const category = db.prepare("SELECT event_id, active FROM ticket_categories WHERE category_id = ?").get(body.categoryId);
      if (!category || category.event_id !== body.eventId || !category.active) {
        return sendError(response, 400, "Select an active category belonging to this event.");
      }
      const areaId = randomId();
      try {
        db.prepare(`
          INSERT INTO seating_areas
            (area_id, event_id, category_id, area_number, level, price_ks, capacity, sale_status, sort_order, photo_path, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          areaId, body.eventId, body.categoryId, body.areaNumber.trim(),
          body.level, body.price, body.capacity, body.saleStatus || "soon",
          body.sortOrder || 0, body.photoPath || null, nowIso(), nowIso()
        );
      } catch (error) {
        if (isUniqueConstraint(error)) return sendError(response, 409, "That area number already exists for this event.");
        throw error;
      }
      return sendJson(response, 201, { areaId });
    }

    const areaMatch = url.pathname.match(/^\/api\/admin\/areas\/([^/]+)$/);
    if (areaMatch && method === "PUT") {
      if (!requireRole(session, "admin", response)) return;
      const areaId = decodeURIComponent(areaMatch[1]);
      const body = await readJson(request);
      const existing = db.prepare(`
        SELECT event_id AS eventId, capacity, photo_path AS photoPath,
          (SELECT COUNT(*) FROM seats WHERE area_id = seating_areas.area_id) AS seatCount
        FROM seating_areas WHERE area_id = ?
      `).get(areaId);
      if (!existing) return sendError(response, 404, "Seating area not found.");
      const category = db.prepare("SELECT event_id, active FROM ticket_categories WHERE category_id = ?").get(body.categoryId);
      if (!validText(body.categoryId, 80) || !validText(body.areaNumber, 80) ||
          !stadiumLevels.includes(body.level) || !Number.isInteger(body.capacity) ||
          body.capacity < existing.seatCount || body.capacity > 60000 ||
          !Number.isInteger(body.price) || body.price < 0 || body.price > 10000000 ||
          !["soon", "on_sale", "closed"].includes(body.saleStatus) ||
          !validSortOrder(body.sortOrder) || !validImagePath(body.photoPath) ||
          !imagePathExists(body.photoPath, root, uploadsPath) ||
          !category || category.event_id !== existing.eventId || !category.active) {
        return sendError(response, 400, "Check the seating area, level, capacity, price, category, and sale status. Capacity cannot be below the configured seat count.");
      }
      try {
        db.prepare(`
          UPDATE seating_areas SET category_id = ?, area_number = ?, level = ?, price_ks = ?,
            capacity = ?, sale_status = ?, sort_order = ?, photo_path = ?, updated_at = ? WHERE area_id = ?
        `).run(
          body.categoryId, body.areaNumber.trim(), body.level, body.price,
          body.capacity, body.saleStatus, body.sortOrder || 0,
          body.photoPath === undefined ? existing.photoPath : body.photoPath || null,
          nowIso(), areaId
        );
      } catch (error) {
        if (isUniqueConstraint(error)) return sendError(response, 409, "That area number already exists for this event.");
        throw error;
      }
      return sendJson(response, 200, { saved: true });
    }
    if (areaMatch && method === "DELETE") {
      if (!requireRole(session, "admin", response)) return;
      const areaId = decodeURIComponent(areaMatch[1]);
      const assigned = db.prepare(`
        SELECT 1 FROM seats s
        WHERE s.area_id = ? AND (
          EXISTS (SELECT 1 FROM booking_seats b WHERE b.seat_id = s.seat_id)
          OR EXISTS (SELECT 1 FROM seat_reservations r WHERE r.seat_id = s.seat_id AND r.expires_at > ?)
        ) LIMIT 1
      `).get(areaId, nowIso());
      if (assigned) return sendError(response, 409, "This area has reservation or booking history and cannot be deleted.");
      const deleted = db.prepare("DELETE FROM seating_areas WHERE area_id = ?").run(areaId);
      if (!deleted.changes) return sendError(response, 404, "Seating area not found.");
      return sendJson(response, 200, { deleted: true });
    }

    const areaPhotoMatch = url.pathname.match(/^\/api\/admin\/areas\/([^/]+)\/photo$/);
    if (areaPhotoMatch && method === "POST") {
      if (!requireRole(session, "admin", response)) return;
      const areaId = decodeURIComponent(areaPhotoMatch[1]);
      const area = db.prepare("SELECT photo_path AS photoPath FROM seating_areas WHERE area_id = ?").get(areaId);
      if (!area) return sendError(response, 404, "Seating area not found.");
      const image = await readBody(request, maxImageBytes);
      const imageType = getImageType(image);
      if (!imageType) return sendError(response, 415, "Upload a JPEG, PNG, or WebP image.");
      if (image.length < 16) return sendError(response, 400, "The uploaded image is empty or invalid.");
      const filename = `${randomId(24)}${imageType.extension}`;
      const filePath = path.join(uploadsPath, filename);
      fs.writeFileSync(filePath, image, { flag: "wx" });
      const photoPath = `/uploads/${filename}`;
      db.prepare("UPDATE seating_areas SET photo_path = ?, updated_at = ? WHERE area_id = ?")
        .run(photoPath, nowIso(), areaId);
      return sendJson(response, 200, { photoUrl: photoPath });
    }

    if (url.pathname === "/api/admin/photos" && method === "GET") {
      if (!requireRole(session, "admin", response)) return;
      const photos = fs.readdirSync(uploadsPath)
        .filter(filename => /^[a-f0-9]{48}\.(?:jpg|png|webp)$/.test(filename))
        .map(filename => `/uploads/${filename}`);
      return sendJson(response, 200, photos);
    }

    if (url.pathname === "/api/admin/photos" && method === "POST") {
      if (!requireRole(session, "admin", response)) return;
      const image = await readBody(request, maxImageBytes);
      const imageType = getImageType(image);
      if (!imageType) return sendError(response, 415, "Upload a JPEG, PNG, or WebP image.");
      if (image.length < 16) return sendError(response, 400, "The uploaded image is empty or invalid.");
      const filename = `${randomId(24)}${imageType.extension}`;
      fs.writeFileSync(path.join(uploadsPath, filename), image, { flag: "wx" });
      return sendJson(response, 201, { photoUrl: `/uploads/${filename}` });
    }

    const areaSeatsMatch = url.pathname.match(/^\/api\/admin\/areas\/([^/]+)\/seats$/);
    if (areaSeatsMatch && method === "GET") {
      if (!requireRole(session, "admin", response)) return;
      const areaId = decodeURIComponent(areaSeatsMatch[1]);
      const area = db.prepare("SELECT capacity FROM seating_areas WHERE area_id = ?").get(areaId);
      if (!area) {
        return sendError(response, 404, "Seating area not found.");
      }
      const requestedLimit = Number(url.searchParams.get("limit"));
      const requestedOffset = Number(url.searchParams.get("offset"));
      const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0
        ? Math.min(300, requestedLimit)
        : 200;
      const offset = Number.isSafeInteger(requestedOffset) && requestedOffset > 0 ? requestedOffset : 0;
      const seats = db.prepare(`
        SELECT s.seat_id AS seatId, s.row_label AS rowLabel, s.seat_number AS seatNumber,
               s.blocked, CASE WHEN s.blocked = 1 THEN 'unavailable'
                 WHEN b.status = 'confirmed' THEN 'sold'
                 WHEN b.status = 'awaiting_verification' THEN 'reserved'
                 WHEN r.hold_id IS NOT NULL THEN 'reserved' ELSE 'available' END AS status
        FROM seats s
        LEFT JOIN booking_seats b ON b.seat_id = s.seat_id
          AND b.status IN ('awaiting_verification', 'confirmed')
        LEFT JOIN seat_reservations r ON r.seat_id = s.seat_id AND r.expires_at > ?
        WHERE s.area_id = ? ORDER BY s.row_label, s.seat_number LIMIT ? OFFSET ?
      `).all(nowIso(), areaId, limit, offset);
      const counts = getSeatCounts(db, areaId);
      return sendJson(response, 200, {
        seats, counts, capacity: area.capacity,
        offset, limit
      });
    }
    if (areaSeatsMatch && method === "POST") {
      if (!requireRole(session, "admin", response)) return;
      const areaId = decodeURIComponent(areaSeatsMatch[1]);
      const body = await readJson(request);
      if (!validText(body.rowLabel, 20) || !validText(body.seatNumber, 20)) {
        return sendError(response, 400, "Enter a row and seat number.");
      }
      const area = db.prepare("SELECT capacity FROM seating_areas WHERE area_id = ?").get(areaId);
      if (!area) {
        return sendError(response, 404, "Seating area not found.");
      }
      const inventory = getSeatCounts(db, areaId);
      const totalSeats = db.prepare("SELECT COUNT(*) AS count FROM seats").get().count;
      if (!area.capacity || inventory.total >= area.capacity || totalSeats >= 60000) {
        return sendError(response, 409, "The configured area or stadium inventory capacity has been reached.");
      }
      const seatId = randomId();
      try {
        db.prepare(`
          INSERT INTO seats (seat_id, area_id, row_label, seat_number, created_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(seatId, areaId, body.rowLabel.trim(), body.seatNumber.trim(), nowIso());
      } catch (error) {
        if (isUniqueConstraint(error)) return sendError(response, 409, "That seat number already exists in this row.");
        throw error;
      }
      return sendJson(response, 201, { seatId });
    }
    const generateSeatsMatch = url.pathname.match(/^\/api\/admin\/areas\/([^/]+)\/seats\/generate$/);
    if (generateSeatsMatch && method === "POST") {
      if (!requireRole(session, "admin", response)) return;
      const areaId = decodeURIComponent(generateSeatsMatch[1]);
      const body = await readJson(request);
      if (!Array.isArray(body.rows) || body.rows.length < 1 || body.rows.length > 100 ||
          body.rows.some(row => !row || typeof row !== "object" || !validText(row.label, 20) ||
            !Number.isInteger(row.firstSeat) || !Number.isInteger(row.lastSeat) ||
            row.firstSeat < 1 || row.lastSeat < row.firstSeat || row.lastSeat - row.firstSeat > 500) ||
          body.rows.reduce((total, row) => total + row.lastSeat - row.firstSeat + 1, 0) > 10000) {
        return sendError(response, 400, "Provide 1–100 rows with valid first and last seat numbers.");
      }
      const area = db.prepare("SELECT capacity FROM seating_areas WHERE area_id = ?").get(areaId);
      if (!area) {
        return sendError(response, 404, "Seating area not found.");
      }
      const requested = body.rows.reduce((total, row) => total + row.lastSeat - row.firstSeat + 1, 0);
      const inventory = getSeatCounts(db, areaId);
      const stadiumCount = db.prepare("SELECT COUNT(*) AS count FROM seats").get().count;
      if (!area.capacity || inventory.total + requested > area.capacity || stadiumCount + requested > 60000) {
        return sendError(response, 409, "The requested rows exceed the seating area or stadium capacity.");
      }
      const batchKeys = new Set();
      for (const row of body.rows) {
        const label = row.label.trim();
        const numbers = [];
        for (let number = row.firstSeat; number <= row.lastSeat; number += 1) {
          const key = `${label}\u0000${number}`;
          if (batchKeys.has(key)) {
            return sendError(response, 409, `Row ${label} already contains seat ${number}. No seats were generated.`);
          }
          batchKeys.add(key);
          numbers.push(String(number));
        }
        const placeholders = numbers.map(() => "?").join(",");
        const existing = db.prepare(`
          SELECT seat_number FROM seats
          WHERE area_id = ? AND row_label = ? AND seat_number IN (${placeholders}) LIMIT 1
        `).get(areaId, label, ...numbers);
        if (existing) {
          return sendError(response, 409, `Row ${label} already contains seat ${existing.seat_number}. No seats were generated.`);
        }
      }
      const seatId = db.prepare(`
        INSERT INTO seats (seat_id, area_id, row_label, seat_number, created_at)
        VALUES (?, ?, ?, ?, ?)
      `);
      let added = 0;
      inTransaction(db, () => {
        for (const row of body.rows) {
          for (let number = row.firstSeat; number <= row.lastSeat; number += 1) {
            added += seatId.run(randomId(), areaId, row.label.trim(), String(number), nowIso()).changes;
          }
        }
      });
      return sendJson(response, 201, { added });
    }

    const seatMatch = url.pathname.match(/^\/api\/admin\/seats\/([^/]+)$/);
    if (seatMatch && (method === "PATCH" || method === "DELETE")) {
      if (!requireRole(session, "admin", response)) return;
      const seatId = decodeURIComponent(seatMatch[1]);
      const seat = db.prepare("SELECT seat_id AS seatId FROM seats WHERE seat_id = ?").get(seatId);
      if (!seat) return sendError(response, 404, "Seat not found.");
      if (method === "DELETE") {
        const assigned = db.prepare(`
          SELECT 1 FROM booking_seats WHERE seat_id = ?
          UNION ALL SELECT 1 FROM seat_reservations WHERE seat_id = ? AND expires_at > ?
          LIMIT 1
        `).get(seatId, seatId, nowIso());
        if (assigned) return sendError(response, 409, "A reserved or booked seat cannot be removed.");
        db.prepare("DELETE FROM seats WHERE seat_id = ?").run(seatId);
        return sendJson(response, 200, { deleted: true });
      }
      const body = await readJson(request);
      if (typeof body.blocked !== "boolean" ||
          (body.rowLabel !== undefined && !validText(body.rowLabel, 20)) ||
          (body.seatNumber !== undefined && !validText(body.seatNumber, 20)) ||
          (body.areaId !== undefined && typeof body.areaId !== "string")) {
        return sendError(response, 400, "Provide a valid blocked state and optional area, row, or seat numbers.");
      }
      if (body.blocked) {
        const occupied = db.prepare(`
          SELECT 1 FROM booking_seats WHERE seat_id = ? AND status IN ('awaiting_verification', 'confirmed')
          UNION ALL SELECT 1 FROM seat_reservations WHERE seat_id = ? AND expires_at > ?
          LIMIT 1
        `).get(seatId, seatId, nowIso());
        if (occupied) return sendError(response, 409, "Release or resolve the seat reservation before blocking it.");
      }
      if (body.rowLabel !== undefined || body.seatNumber !== undefined) {
        const assigned = db.prepare(`
          SELECT 1 FROM booking_seats WHERE seat_id = ? AND status IN ('awaiting_verification', 'confirmed')
          UNION ALL SELECT 1 FROM seat_reservations WHERE seat_id = ? AND expires_at > ?
          LIMIT 1
        `).get(seatId, seatId, nowIso());
        if (assigned) return sendError(response, 409, "A reserved or booked seat's number cannot be changed.");
      }
      if (body.areaId !== undefined) {
        const assigned = db.prepare(`
          SELECT 1 FROM booking_seats WHERE seat_id = ? AND status IN ('awaiting_verification', 'confirmed')
          UNION ALL SELECT 1 FROM seat_reservations WHERE seat_id = ? AND expires_at > ?
          LIMIT 1
        `).get(seatId, seatId, nowIso());
        if (assigned) return sendError(response, 409, "A reserved or booked seat cannot be moved.");
        const source = db.prepare(`
          SELECT s.area_id AS areaId, s.row_label AS rowLabel, s.seat_number AS seatNumber,
                 a.event_id AS eventId
          FROM seats s JOIN seating_areas a ON a.area_id = s.area_id
          WHERE s.seat_id = ?
        `).get(seatId);
        const target = db.prepare(`
          SELECT area_id AS areaId, event_id AS eventId, capacity
          FROM seating_areas WHERE area_id = ?
        `).get(body.areaId);
        if (!source || !target) return sendError(response, 404, "The source or destination area was not found.");
        if (source.eventId !== target.eventId) return sendError(response, 400, "Seats can only be moved between areas for the same event.");
        const targetCount = db.prepare("SELECT COUNT(*) AS count FROM seats WHERE area_id = ?").get(target.areaId).count;
        if (target.areaId !== source.areaId && targetCount >= target.capacity) {
          return sendError(response, 409, "The destination area has reached its seating capacity.");
        }
        const rowLabel = body.rowLabel === undefined ? source.rowLabel : body.rowLabel.trim();
        const seatNumber = body.seatNumber === undefined ? source.seatNumber : body.seatNumber.trim();
        const duplicate = db.prepare(`
          SELECT 1 FROM seats WHERE area_id = ? AND row_label = ? AND seat_number = ? AND seat_id != ?
        `).get(target.areaId, rowLabel, seatNumber, seatId);
        if (duplicate) return sendError(response, 409, "That seat number already exists in the destination area.");
      }
      try {
        db.prepare(`
          UPDATE seats SET area_id = ?, row_label = ?, seat_number = ?, blocked = ? WHERE seat_id = ?
        `).run(
          body.areaId === undefined
            ? db.prepare("SELECT area_id FROM seats WHERE seat_id = ?").get(seatId).area_id
            : body.areaId,
          body.rowLabel === undefined ? db.prepare("SELECT row_label FROM seats WHERE seat_id = ?").get(seatId).row_label : body.rowLabel.trim(),
          body.seatNumber === undefined ? db.prepare("SELECT seat_number FROM seats WHERE seat_id = ?").get(seatId).seat_number : body.seatNumber.trim(),
          body.blocked ? 1 : 0,
          seatId
        );
      } catch (error) {
        if (error.code === "SQLITE_CONSTRAINT_UNIQUE") return sendError(response, 409, "That seat number already exists in this row.");
        throw error;
      }
      return sendJson(response, 200, { saved: true });
    }

    if (url.pathname === "/api/admin/bookings" && method === "GET") {
      if (!requireRole(session, "staff", response)) return;
      return sendJson(response, 200, db.prepare(`
        SELECT b.booking_id AS bookingId, b.booking_reference AS bookingReference,
               b.event_id AS eventId, e.title AS eventTitle, c.name AS customerName,
               c.contact, b.amount, b.status, b.created_at AS createdAt,
               GROUP_CONCAT(a.area_number || ' ' || s.row_label || '-' || s.seat_number, ', ') AS seats
        FROM bookings b
        JOIN events e ON e.event_id = b.event_id
        JOIN customers c ON c.customer_id = b.customer_id
        LEFT JOIN booking_seats bs ON bs.booking_id = b.booking_id
        LEFT JOIN seats s ON s.seat_id = bs.seat_id
        LEFT JOIN seating_areas a ON a.area_id = s.area_id
        GROUP BY b.booking_id ORDER BY b.created_at DESC LIMIT 200
      `).all());
    }
    const bookingTicketLinkMatch = url.pathname.match(/^\/api\/admin\/bookings\/([^/]+)\/ticket-link$/);
    if (bookingTicketLinkMatch && method === "POST") {
      if (!requireRole(session, "admin", response)) return;
      const bookingId = decodeURIComponent(bookingTicketLinkMatch[1]);
      const result = inTransaction(db, () => {
        const booking = db.prepare("SELECT status FROM bookings WHERE booking_id = ?").get(bookingId);
        if (!booking) return { error: "Booking not found.", statusCode: 404 };
        if (booking.status !== "confirmed" || !verifiedAndApprovedBooking(db, bookingId)) {
          return { error: "Ticket access links are available only for confirmed bookings.", statusCode: 409 };
        }
        const accessToken = randomId(32);
        db.prepare("DELETE FROM ticket_access_tokens WHERE booking_id = ?").run(bookingId);
        db.prepare(`
          INSERT INTO ticket_access_tokens (token_hash, booking_id, created_at)
          VALUES (?, ?, ?)
        `).run(sha256(accessToken), bookingId, nowIso());
        return { ticketUrl: `/tickets.html#${accessToken}` };
      });
      if (result.error) return sendError(response, result.statusCode, result.error);
      return sendJson(response, 200, result);
    }
    if (url.pathname === "/api/admin/customers" && method === "GET") {
      if (!requireRole(session, "staff", response)) return;
      return sendJson(response, 200, db.prepare(`
        SELECT c.customer_id AS customerId, c.name, c.contact, c.created_at AS createdAt,
               COUNT(b.booking_id) AS bookingCount
        FROM customers c LEFT JOIN bookings b ON b.customer_id = c.customer_id
        GROUP BY c.customer_id ORDER BY c.created_at DESC LIMIT 500
      `).all());
    }
    if (url.pathname === "/api/admin/users" && method === "GET") {
      if (!requireRole(session, "admin", response)) return;
      return sendJson(response, 200, db.prepare(`
        SELECT user_id AS userId, username, role, active, created_at AS createdAt
        FROM admin_users ORDER BY username
      `).all());
    }
    if (url.pathname === "/api/admin/users" && method === "POST") {
      if (!requireRole(session, "admin", response)) return;
      const body = await readJson(request);
      if (!validText(body.username, 80) || !/^[a-zA-Z0-9._-]+$/.test(body.username) ||
          typeof body.password !== "string" || body.password.length < 12 ||
          !["admin", "staff"].includes(body.role)) {
        return sendError(response, 400, "Use a valid username, a password of at least 12 characters, and an admin or staff role.");
      }
      const salt = randomId(16);
      try {
        db.prepare(`
          INSERT INTO admin_users (user_id, username, password_salt, password_hash, role, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(randomId(), body.username.trim(), salt, hashPassword(body.password, salt), body.role, nowIso());
      } catch (error) {
        if (isUniqueConstraint(error)) return sendError(response, 409, "That username already exists.");
        throw error;
      }
      return sendJson(response, 201, { created: true });
    }
    const userMatch = url.pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
    if (userMatch && method === "PATCH") {
      if (!requireRole(session, "admin", response)) return;
      const userId = decodeURIComponent(userMatch[1]);
      const body = await readJson(request);
      if (typeof body.active !== "boolean" ||
          (body.role !== undefined && !["admin", "staff"].includes(body.role))) {
        return sendError(response, 400, "Provide a valid active state and optional role.");
      }
      if (userId === session.userId && !body.active) {
        return sendError(response, 409, "You cannot deactivate your own admin account.");
      }
      const updated = db.prepare(`
        UPDATE admin_users SET active = ?, role = COALESCE(?, role) WHERE user_id = ?
      `).run(body.active ? 1 : 0, body.role || null, userId);
      if (!updated.changes) return sendError(response, 404, "Admin user not found.");
      if (!body.active) db.prepare("DELETE FROM admin_sessions WHERE user_id = ?").run(userId);
      return sendJson(response, 200, { saved: true });
    }
    if (url.pathname === "/api/admin/areas" && method === "GET") {
      if (!requireRole(session, "admin", response)) return;
      const eventId = url.searchParams.get("event");
      if (!eventId) return sendError(response, 400, "Provide an event ID.");
      const rows = db.prepare(`
        SELECT a.area_id AS areaId, a.event_id AS eventId, a.category_id AS categoryId,
               a.area_number AS areaNumber, a.level, a.photo_path AS photoPath,
               a.price_ks AS price, a.capacity, a.sort_order AS sortOrder,
               a.sale_status AS saleStatus, c.name AS category, c.description AS categoryDescription,
               c.active AS categoryActive, c.theme AS categoryTheme,
               (SELECT COUNT(*) FROM seats s WHERE s.area_id = a.area_id) AS seatCount
        FROM seating_areas a JOIN ticket_categories c ON c.category_id = a.category_id
        WHERE a.event_id = ?
        ORDER BY CASE a.level WHEN 'Level 1' THEN 1 WHEN 'Level 2' THEN 2 WHEN 'Level 3' THEN 3 ELSE 4 END,
          c.sort_order, a.sort_order, a.area_number
      `).all(eventId);
      return sendJson(response, 200, rows.map(row => ({
        ...publicArea(db, row),
        inventory: getSeatCounts(db, row.areaId)
      })));
    }

    return sendError(response, 404, "Admin endpoint not found.");
  }

  async function handle(request, response) {
    const url = new URL(request.url, "http://localhost");
    const seoBaseUrl = /^https:\/\/[^/]+$/i.test(publicBaseUrl)
      ? publicBaseUrl
      : "https://talantasportscities.co.ke";
    if (request.method === "GET" && url.pathname === "/robots.txt") {
      const sitemapUrl = `${seoBaseUrl}/sitemap.xml`;
      response.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
        "X-Content-Type-Options": "nosniff"
      });
      return response.end(
        "User-agent: *\n" +
        "Allow: /\n" +
        "Disallow: /admin.html\n" +
        "Disallow: /api/\n" +
        "Disallow: /tickets.html\n" +
        "Disallow: /payment.html\n" +
        "Disallow: /payment-complete.html\n" +
        "Disallow: /verify-ticket.html\n\n" +
        `Sitemap: ${sitemapUrl}\n`
      );
    }

    if (request.method === "GET" && url.pathname === "/sitemap.xml") {
      const baseUrl = seoBaseUrl;
      const today = new Date().toISOString().slice(0, 10);
      const pages = [
        { path: "/", priority: "1.0", changefreq: "daily" },
        { path: "/seat.html", priority: "0.9", changefreq: "daily" },
        { path: "/gold.html", priority: "0.8", changefreq: "weekly" },
        { path: "/vip.html", priority: "0.8", changefreq: "weekly" },
        { path: "/skybox.html", priority: "0.8", changefreq: "weekly" },
        { path: "/help.html", priority: "0.6", changefreq: "monthly" }
      ];
      const xml = '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
        pages.map(page =>
          `  <url>\n` +
          `    <loc>${baseUrl}${page.path}</loc>\n` +
          `    <lastmod>${today}</lastmod>\n` +
          `    <changefreq>${page.changefreq}</changefreq>\n` +
          `    <priority>${page.priority}</priority>\n` +
          `  </url>`
        ).join("\n") +
        "\n</urlset>\n";
      response.writeHead(200, {
        "Content-Type": "application/xml; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
        "X-Content-Type-Options": "nosniff"
      });
      return response.end(xml);
    }

    if (request.method === "GET" && url.pathname === "/api/push/vapid-public-key") {
      return pushReady
        ? sendJson(response, 200, { publicKey: vapidPublicKey })
        : sendError(response, 503, "Browser notifications are not configured.");
    }
    if (request.method === "POST" && url.pathname === "/api/push/subscribe") {
      if (!pushReady) return sendError(response, 503, "Browser notifications are not configured.");
      const body = await readJson(request);
      const subscription = body.subscription;
      if (!subscription || typeof subscription.endpoint !== "string" ||
          !subscription.keys || typeof subscription.keys.p256dh !== "string" ||
          typeof subscription.keys.auth !== "string") {
        return sendError(response, 400, "Provide a valid browser push subscription.");
      }
      const audience = body.audience === "admin" ? "admin" : body.audience === "booking" ? "booking" : "public";
      let bookingId = null;
      let adminUserId = null;
      if (audience === "admin") {
        const session = adminUserForRequest(request);
        if (!session) return sendError(response, 401, "Sign in to enable administrator notifications.");
        adminUserId = session.userId;
      }
      if (audience === "booking") {
        const token = typeof body.accessToken === "string" ? body.accessToken : "";
        if (!token) return sendError(response, 400, "A private ticket access token is required.");
        const ticket = db.prepare(`
          SELECT booking_id AS bookingId FROM ticket_access_tokens
          WHERE token_hash = ?
        `).get(sha256(token));
        if (!ticket) return sendError(response, 404, "The private ticket link is invalid.");
        bookingId = ticket.bookingId;
      }
      db.prepare(`
        INSERT INTO push_subscriptions
          (endpoint, p256dh, auth, audience, booking_id, admin_user_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(endpoint) DO UPDATE SET
          p256dh = excluded.p256dh,
          auth = excluded.auth,
          audience = excluded.audience,
          booking_id = excluded.booking_id,
          admin_user_id = excluded.admin_user_id,
          updated_at = excluded.updated_at
      `).run(
        subscription.endpoint,
        subscription.keys.p256dh,
        subscription.keys.auth,
        audience,
        bookingId,
        adminUserId,
        nowIso(),
        nowIso()
      );
      return sendJson(response, 201, { subscribed: true });
    }
    if (request.method === "POST" && url.pathname === "/api/push/unsubscribe") {
      const body = await readJson(request);
      if (typeof body.endpoint !== "string") return sendError(response, 400, "Provide the push endpoint.");
      db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(body.endpoint);
      return sendJson(response, 200, { unsubscribed: true });
    }
    if (request.method === "GET" && url.pathname === "/api/site-settings") {
      return sendJson(response, 200, getPublicSiteSettings());
    }
    if (request.method === "POST" && url.pathname === "/api/enquiries") {
      const now = Date.now();
      for (const [ip, attempt] of enquiryAttempts) {
        if (attempt.resetAt <= now) enquiryAttempts.delete(ip);
      }
      const ip = request.socket.remoteAddress || "unknown";
      const attempt = enquiryAttempts.get(ip);
      if (attempt && attempt.count >= 5) {
        return sendError(response, 429, "Too many enquiries have been submitted. Please try again later.");
      }
      if (attempt) attempt.count += 1;
      else enquiryAttempts.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });

      const body = await readJson(request);
      if (typeof body.website === "string" && body.website.trim()) {
        return sendError(response, 400, "The enquiry could not be accepted. Check the form and try again.");
      }
      const phone = typeof body.phone === "string" ? body.phone.trim() : "";
      if (!validText(body.fullName, 120) || !validEmail(body.email) ||
          (phone && !validInternationalPhone(phone)) ||
          !validText(body.subject, 120) ||
          typeof body.message !== "string" || !body.message.trim() || body.message.trim().length > 5000) {
        return sendError(response, 400, "Enter a valid name, email, subject, and message. Phone numbers must include a country code.");
      }
      const enquiryId = randomId();
      db.prepare(`
        INSERT INTO support_enquiries
          (enquiry_id, full_name, email, phone, subject, message, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'new', ?)
      `).run(
        enquiryId, body.fullName.trim(), body.email.trim().toLowerCase(),
        phone, body.subject.trim(), body.message.trim(), nowIso()
      );
      return sendJson(response, 201, {
        recorded: true,
        message: "Your enquiry has been recorded for the support team. This form does not send email."
      });
    }
    if (request.method === "GET" && url.pathname === "/api/payment-settings") {
      const settings = paymentSettings.get();
      return sendJson(response, 200, {
        ...settings,
        activeProvider: "manual",
        enabled: Boolean(settings.enabled),
        internationalEnabled: Boolean(settings.internationalEnabled),
        paystackConfigured: false
      });
    }

    if (request.method === "POST" && url.pathname === "/api/admin/session") {
      const ip = request.socket.remoteAddress || "unknown";
      const recent = loginAttempts.get(ip) || { count: 0, resetAt: Date.now() + 60000 };
      if (recent.resetAt <= Date.now()) {
        recent.count = 0;
        recent.resetAt = Date.now() + 60000;
      }
      if (recent.count >= 8) return sendError(response, 429, "Too many sign-in attempts. Try again in one minute.");
      recent.count += 1;
      loginAttempts.set(ip, recent);
      const body = await readJson(request);
      if (!validText(body.username, 80) || typeof body.password !== "string" || body.password.length > 256) {
        return sendError(response, 400, "Enter your admin username and password.");
      }
      const user = db.prepare(`
        SELECT user_id AS userId, username, password_salt AS passwordSalt,
               password_hash AS passwordHash, role, active
        FROM admin_users WHERE username = ?
      `).get(body.username.trim());
      const valid = user && user.active && verifyPassword(body.password, {
        password_salt: user.passwordSalt,
        password_hash: user.passwordHash
      });
      if (!valid) return sendError(response, 401, "Invalid username or password.");
      loginAttempts.delete(ip);
      clearExpiredReservations(db);
      const token = crypto.randomBytes(32).toString("base64url");
      const csrfToken = crypto.randomBytes(24).toString("base64url");
      const expiresAt = new Date(Date.now() + sessionMilliseconds).toISOString();
      db.prepare(`
        INSERT INTO admin_sessions (token_hash, user_id, csrf_token, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(sha256(token), user.userId, csrfToken, expiresAt, nowIso());
      response.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Set-Cookie": cookieHeader(request, token, Math.floor(sessionMilliseconds / 1000)),
        "X-Content-Type-Options": "nosniff"
      });
      return response.end(JSON.stringify({ userId: user.userId, username: user.username, role: user.role, csrfToken }));
    }

    if (request.method === "GET" && url.pathname === "/api/events") {
      const events = db.prepare(`
        SELECT event_id AS eventId, title, home_team AS homeTeam, away_team AS awayTeam,
               starts_at AS startsAt, venue
        FROM events WHERE status = 'published' ORDER BY starts_at
      `).all();
      return sendJson(response, 200, events);
    }
    const publicEventMatch = url.pathname.match(/^\/api\/events\/([^/]+)$/);
    if (request.method === "GET" && publicEventMatch) {
      const event = publicEvent(db, decodeURIComponent(publicEventMatch[1]));
      if (!event) return sendError(response, 404, "Event not found.");
      const ticketPriceFrom = db.prepare(`
        SELECT MIN(price_ks) AS price FROM seating_areas
        WHERE event_id = ? AND sale_status = 'on_sale'
          AND EXISTS (
            SELECT 1 FROM ticket_categories c
            WHERE c.category_id = seating_areas.category_id AND c.active = 1
          )
          AND EXISTS (SELECT 1 FROM seats s WHERE s.area_id = seating_areas.area_id)
      `).get(event.eventId).price;
      return sendJson(response, 200, { ...event, ticketPriceFrom });
    }
    const publicAreasMatch = url.pathname.match(/^\/api\/events\/([^/]+)\/areas$/);
    if (request.method === "GET" && publicAreasMatch) {
      const eventId = decodeURIComponent(publicAreasMatch[1]);
      if (!publicEvent(db, eventId)) return sendError(response, 404, "Event not found.");
      return sendJson(response, 200, getPublicAreas(db, eventId, url.searchParams));
    }
    const publicSeatsMatch = url.pathname.match(/^\/api\/events\/([^/]+)\/areas\/([^/]+)\/seats$/);
    if (request.method === "GET" && publicSeatsMatch) {
      const eventId = decodeURIComponent(publicSeatsMatch[1]);
      const areaId = decodeURIComponent(publicSeatsMatch[2]);
      if (!publicEvent(db, eventId)) return sendError(response, 404, "Event not found.");
      const result = getPublicSeats(db, eventId, areaId, url.searchParams);
      if (!result) return sendError(response, 404, "Seating area not found.");
      return sendJson(response, 200, result);
    }
    const reservationMatch = url.pathname.match(/^\/api\/events\/([^/]+)\/reservations$/);
    if (request.method === "POST" && reservationMatch) {
      const eventId = decodeURIComponent(reservationMatch[1]);
      const body = await readJson(request);
      if (!validText(body.areaId, 80)) return sendError(response, 400, "Choose a seating area.");
      const result = createReservation(eventId, body.areaId, body.seatIds);
      if (result.error) return sendError(response, result.status, result.error);
      return sendJson(response, 201, result);
    }
    const releaseMatch = url.pathname.match(/^\/api\/reservations\/([^/]+)$/);
    if (request.method === "GET" && releaseMatch) {
      const holdId = decodeURIComponent(releaseMatch[1]);
      const accessToken = request.headers["x-reservation-token"];
      if (typeof accessToken !== "string") return sendError(response, 400, "Reservation access token is required.");
      const reservations = db.prepare(`
        SELECT r.event_id AS eventId, r.seat_id AS seatId, r.expires_at AS expiresAt,
               e.title AS eventTitle, e.home_team AS homeTeam, e.away_team AS awayTeam,
               e.venue, a.area_id AS areaId, a.area_number AS areaNumber, a.level,
               c.name AS category, r.price_ks AS price, s.row_label AS rowLabel,
               s.seat_number AS seatNumber
        FROM seat_reservations r
        JOIN events e ON e.event_id = r.event_id
        JOIN seats s ON s.seat_id = r.seat_id
        JOIN seating_areas a ON a.area_id = s.area_id
        JOIN ticket_categories c ON c.category_id = a.category_id
        WHERE r.hold_id = ? AND r.access_token_hash = ? AND r.expires_at > ?
        ORDER BY s.row_label, s.seat_number
      `).all(holdId, sha256(accessToken), nowIso());
      if (!reservations.length) return sendError(response, 404, "Reservation expired or no longer exists.");
      const first = reservations[0];
      return sendJson(response, 200, {
        eventId: first.eventId,
        eventTitle: first.eventTitle,
        homeTeam: first.homeTeam,
        awayTeam: first.awayTeam,
        venue: first.venue,
        areaId: first.areaId,
        areaNumber: first.areaNumber,
        level: first.level,
        category: first.category,
        price: first.price,
        total: first.price * reservations.length,
        seats: reservations.map(row => `${row.rowLabel}-${row.seatNumber}`),
        expiresAt: first.expiresAt
      });
    }
    if (request.method === "DELETE" && releaseMatch) {
      const body = await readJson(request);
      if (typeof body.accessToken !== "string") return sendError(response, 400, "Reservation access token is required.");
      const result = db.prepare(`
        DELETE FROM seat_reservations WHERE hold_id = ? AND access_token_hash = ?
      `).run(decodeURIComponent(releaseMatch[1]), sha256(body.accessToken));
      return sendJson(response, 200, { released: result.changes > 0 });
    }

    if (request.method === "POST" && url.pathname === "/api/tickets") {
      const body = await readJson(request);
      if (typeof body.accessToken !== "string" || !/^[a-f0-9]{64}$/.test(body.accessToken)) {
        return sendError(response, 400, "Use your private ticket link to view this booking.");
      }
      const booking = db.prepare(`
        SELECT b.booking_id AS bookingId, b.booking_reference AS bookingReference,
               b.status, b.amount, e.title AS eventTitle, e.starts_at AS startsAt,
               e.venue, e.event_id AS eventId, c.name AS customerName, p.payment_method AS paymentMethod
        FROM ticket_access_tokens t
        JOIN bookings b ON b.booking_id = t.booking_id
        JOIN events e ON e.event_id = b.event_id
        JOIN customers c ON c.customer_id = b.customer_id
        LEFT JOIN manual_payments p ON p.booking_id = b.booking_id
        WHERE t.token_hash = ?
      `).get(sha256(body.accessToken));
      if (!booking) return sendError(response, 404, "This private ticket link is invalid.");
      if (booking.status !== "confirmed" || !verifiedAndApprovedBooking(db, booking.bookingId)) {
        return sendJson(response, 200, {
          status: booking.status,
          bookingReference: booking.bookingReference,
          eventTitle: booking.eventTitle,
          paymentMethod: booking.paymentMethod,
          eventId: booking.eventId
        });
      }
      if (!ticketBaseUrl) {
        return sendError(response, 503, "Ticket QR verification is not configured for this website.");
      }
      const tickets = db.prepare(`
        SELECT t.ticket_id AS ticketId, t.qr_code AS qrCode, a.area_number AS areaNumber,
               a.level, c.name AS category, s.row_label AS rowLabel,
               s.seat_number AS seatNumber, a.price_ks AS price
        FROM issued_tickets t
        JOIN seats s ON s.seat_id = t.seat_id
        JOIN seating_areas a ON a.area_id = s.area_id
        JOIN ticket_categories c ON c.category_id = a.category_id
        WHERE t.booking_id = ? ORDER BY a.area_number, s.row_label, s.seat_number
      `).all(booking.bookingId);
      const ticketsWithQr = await Promise.all(tickets.map(async ticket => ({
        ...ticket,
        qrImage: await QRCode.toDataURL(
          `${ticketBaseUrl}/verify-ticket.html#${ticket.qrCode}`,
          { width: 256, margin: 1, errorCorrectionLevel: "M", color: { dark: "#10251c", light: "#ffffff" } }
        )
      })));
      return sendJson(response, 200, {
        status: booking.status,
        bookingReference: booking.bookingReference,
        eventTitle: booking.eventTitle,
        startsAt: booking.startsAt,
        venue: booking.venue,
        customerName: booking.customerName,
        amount: booking.amount,
        tickets: ticketsWithQr
      });
    }

    if (request.method === "POST" && url.pathname === "/api/tickets/verify") {
      const body = await readJson(request);
      if (typeof body.code !== "string" || !/^[a-f0-9]{48}$/.test(body.code)) {
        return sendError(response, 400, "Ticket QR code is invalid.");
      }
      const ticket = db.prepare(`
        SELECT t.ticket_id AS ticketId, b.booking_id AS bookingId,
               b.booking_reference AS bookingReference,
               b.status AS bookingStatus, e.title AS eventTitle, e.starts_at AS startsAt,
               e.venue, a.area_number AS areaNumber, a.level,
               s.row_label AS rowLabel, s.seat_number AS seatNumber
        FROM issued_tickets t
        JOIN bookings b ON b.booking_id = t.booking_id
        JOIN events e ON e.event_id = b.event_id
        JOIN seats s ON s.seat_id = t.seat_id
        JOIN seating_areas a ON a.area_id = s.area_id
        WHERE t.qr_code = ?
      `).get(body.code);
      if (!ticket || ticket.bookingStatus !== "confirmed" ||
          !verifiedAndApprovedBooking(db, ticket.bookingId)) {
        return sendJson(response, 200, { valid: false });
      }
      return sendJson(response, 200, {
        valid: true,
        bookingReference: ticket.bookingReference,
        eventTitle: ticket.eventTitle,
        startsAt: ticket.startsAt,
        venue: ticket.venue,
        areaNumber: ticket.areaNumber,
        level: ticket.level,
        seat: `${ticket.rowLabel}-${ticket.seatNumber}`
      });
    }

    if (request.method === "POST" && url.pathname === "/api/paystack/initialize") {
      const settings = paymentSettings.get();
      if (settings.activeProvider !== "paystack" || !paystackReady) {
        return sendError(response, 409, "Paystack checkout is not currently active.");
      }
      const body = await readJson(request);
      if (!validText(body.holdId, 80) || typeof body.accessToken !== "string" ||
          !validText(body.customerName, 120) || !validEmail(body.email) ||
          !validInternationalPhone(body.phone)) {
        return sendError(response, 400, "Enter your name, valid email address and Kenyan M-Pesa phone number.");
      }

      const transactionData = inTransaction(db, () => {
        clearExpiredReservations(db);
        const reservations = db.prepare(`
          SELECT r.event_id AS eventId, r.seat_id AS seatId, r.price_ks AS price,
                 r.expires_at AS expiresAt, a.area_id AS areaId, a.area_number AS areaNumber
          FROM seat_reservations r
          JOIN seats s ON s.seat_id = r.seat_id
          JOIN seating_areas a ON a.area_id = s.area_id
          WHERE r.hold_id = ? AND r.access_token_hash = ? AND r.expires_at > ?
        `).all(body.holdId, sha256(body.accessToken), nowIso());
        if (!reservations.length) return { error: "Your seat reservation expired. Please choose seats again." };
        if (reservations.some(row => row.areaId !== reservations[0].areaId)) {
          return { error: "A single booking must contain seats from one seating area." };
        }
        const amount = reservations.reduce((total, row) => total + row.price, 0);
        const amountMinor = amount * 100;
        if (amount < 3 || !Number.isSafeInteger(amountMinor)) {
          return { error: "Paystack requires a booking total of at least KSh 3." };
        }
        const event = publicEvent(db, reservations[0].eventId);
        if (!event) return { error: "This event is no longer available." };

        const currentTime = nowIso();
        const customerEmail = body.email.trim().toLowerCase();
        const existingCustomer = db.prepare(`
          SELECT customer_id AS customerId FROM customers WHERE contact_normalized = ?
        `).get(customerEmail);
        const customerId = existingCustomer ? existingCustomer.customerId : randomId();
        if (existingCustomer) {
          db.prepare("UPDATE customers SET name = ?, contact = ? WHERE customer_id = ?")
            .run(body.customerName.trim(), customerEmail, customerId);
        } else {
          db.prepare(`
            INSERT INTO customers (customer_id, name, contact, contact_normalized, created_at)
            VALUES (?, ?, ?, ?, ?)
          `).run(customerId, body.customerName.trim(), customerEmail, customerEmail, currentTime);
        }

        const bookingId = randomId();
        const bookingReference = makeReference("TSC");
        const paymentId = makeReference("PAY");
        const reference = `TSC-PAY-${randomId(24)}`;
        const ticketAccessToken = randomId(32);
        const expiresAt = new Date(Date.now() + paystackCheckoutMilliseconds).toISOString();
        db.prepare(`
          INSERT INTO bookings
            (booking_id, booking_reference, event_id, customer_id, amount, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'awaiting_verification', ?, ?)
        `).run(bookingId, bookingReference, event.eventId, customerId, amount, currentTime, currentTime);
        const addBookingSeat = db.prepare(`
          INSERT INTO booking_seats (booking_id, event_id, seat_id, status)
          VALUES (?, ?, ?, 'awaiting_verification')
        `);
        for (const reservation of reservations) {
          addBookingSeat.run(bookingId, event.eventId, reservation.seatId);
        }
        db.prepare(`
          INSERT INTO ticket_access_tokens (token_hash, booking_id, created_at)
          VALUES (?, ?, ?)
        `).run(sha256(ticketAccessToken), bookingId, currentTime);
        db.prepare(`
          INSERT INTO manual_payments
            (id, customer_name, contact, section, quantity, amount, transaction_reference,
             status, created_at, booking_id, payment_method)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'pending_paystack', ?, ?, 'paystack')
        `).run(
          paymentId, body.customerName.trim(), customerEmail,
          reservations[0].areaNumber, reservations.length, amount,
          reference, currentTime, bookingId
        );
        db.prepare(`
          INSERT INTO paystack_transactions
            (reference, payment_id, booking_id, amount_minor, status, expires_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'initializing', ?, ?, ?)
        `).run(reference, paymentId, bookingId, amountMinor, expiresAt, currentTime, currentTime);
        db.prepare("DELETE FROM seat_reservations WHERE hold_id = ? AND access_token_hash = ?")
          .run(body.holdId, sha256(body.accessToken));
        return {
          reference, bookingReference, amount, amountMinor, customerEmail, expiresAt,
          ticketUrl: `/tickets.html#${ticketAccessToken}`
        };
      });
      if (transactionData.error) return sendError(response, 409, transactionData.error);

      let checkout;
      try {
        checkout = await requestPaystack("/transaction/initialize", "POST", {
          email: transactionData.customerEmail,
          amount: transactionData.amountMinor,
          currency: "KES",
          reference: transactionData.reference,
          callback_url: `${publicBaseUrl}/api/paystack/callback`,
          channels: ["mobile_money"],
          metadata: JSON.stringify({
            booking_reference: transactionData.bookingReference,
            customer_phone: body.phone
          })
        });
        const authorizationUrl = new URL(checkout.authorization_url);
        if (checkout.reference !== transactionData.reference ||
            authorizationUrl.protocol !== "https:" ||
            authorizationUrl.hostname !== "checkout.paystack.com") {
          throw new Error("Paystack returned an invalid checkout response.");
        }
      } catch (error) {
        releasePaystackBooking(transactionData.reference);
        console.error("Could not initialize Paystack checkout:", error.message);
        return sendError(response, 502, "Paystack could not start checkout. Your seats were released; choose them again to retry.");
      }
      db.prepare(`
        UPDATE paystack_transactions SET status = 'pending', updated_at = ?
        WHERE reference = ? AND status = 'initializing'
      `).run(nowIso(), transactionData.reference);
      return sendJson(response, 201, {
        authorizationUrl: checkout.authorization_url,
        reference: transactionData.reference,
        bookingReference: transactionData.bookingReference,
        ticketUrl: transactionData.ticketUrl
      });
    }

    if (request.method === "GET" && url.pathname === "/api/paystack/callback") {
      const reference = url.searchParams.get("reference") || "";
      if (!/^[A-Za-z0-9.-]{1,100}$/.test(reference)) {
        return sendError(response, 400, "Paystack transaction reference is invalid.");
      }
      const result = await verifyPaystackPayment(reference);
      if (result.error) return sendError(response, result.statusCode, result.error);
      response.writeHead(303, {
        Location: `/payment.html?payment=paystack&reference=${encodeURIComponent(reference)}`,
        "Cache-Control": "no-store"
      });
      return response.end();
    }

    if (request.method === "GET" && url.pathname === "/api/paystack/status") {
      const reference = url.searchParams.get("reference") || "";
      if (!/^[A-Za-z0-9.-]{1,100}$/.test(reference)) {
        return sendError(response, 400, "Paystack transaction reference is invalid.");
      }
      const result = db.prepare(`
        SELECT p.status, b.status AS bookingStatus,
               b.booking_reference AS bookingReference, b.event_id AS eventId
        FROM paystack_transactions p JOIN bookings b ON b.booking_id = p.booking_id
        WHERE p.reference = ?
      `).get(reference);
      if (!result) return sendError(response, 404, "Paystack transaction not found.");
      return sendJson(response, 200, result);
    }

    if (request.method === "POST" && url.pathname === "/api/paystack/webhook") {
      if (!paystackReady) return sendError(response, 404, "Paystack is not configured.");
      const rawBody = await readBody(request, maxJsonBytes);
      let verifiedSignature = false;
      const signedHeader = request.headers["paystack-signature"];
      if (paystackWebhookSecret && typeof signedHeader === "string") {
        let timestamp;
        const signatures = [];
        for (const part of signedHeader.split(",")) {
          const separator = part.indexOf("=");
          if (separator < 0) continue;
          const name = part.slice(0, separator).trim();
          const value = part.slice(separator + 1).trim();
          if (name === "t" && /^\d+$/.test(value) && timestamp === undefined) {
            timestamp = Number(value);
          } else if (name === "v1") {
            const signatureSeparator = value.indexOf(":");
            if (signatureSeparator >= 0) signatures.push(value.slice(signatureSeparator + 1));
          }
        }
        if (timestamp !== undefined && Math.abs(Date.now() / 1000 - timestamp) <= 300) {
          const expected = crypto.createHmac("sha512", paystackWebhookSecret)
            .update(`${timestamp}.`).update(rawBody).digest();
          verifiedSignature = signatures.some(signature => {
            if (!/^[0-9a-f]{128}$/.test(signature)) return false;
            return crypto.timingSafeEqual(expected, Buffer.from(signature, "hex"));
          });
        }
      }
      const legacySignature = request.headers["x-paystack-signature"];
      if (!verifiedSignature && paystackSecretKey && typeof legacySignature === "string" &&
          /^[0-9a-f]{128}$/.test(legacySignature)) {
        const expected = crypto.createHmac("sha512", paystackSecretKey).update(rawBody).digest();
        verifiedSignature = crypto.timingSafeEqual(expected, Buffer.from(legacySignature, "hex"));
      }
      if (!verifiedSignature) {
        return sendError(response, 401, "Paystack webhook signature is invalid.");
      }
      let webhook;
      try {
        webhook = JSON.parse(rawBody.toString("utf8"));
      } catch {
        return sendError(response, 400, "Paystack webhook body is invalid.");
      }
      if (webhook.event === "charge.success" && typeof webhook.data?.reference === "string") {
        const result = await verifyPaystackPayment(webhook.data.reference);
        if (result.error) return sendError(response, result.statusCode, result.error);
      }
      return sendJson(response, 200, { received: true });
    }

    if (request.method === "POST" && url.pathname === "/api/manual-payments") {
      const settings = paymentSettings.get();
      if (settings.activeProvider !== "manual") {
        return sendError(response, 409, "Till payment is not currently active.");
      }
      const body = await readJson(request);
      const paymentMethod = body.paymentMethod || "mpesa";
      if (!validText(body.holdId, 80) || typeof body.accessToken !== "string" ||
          !validText(body.customerName, 120) ||
          !(validEmail(body.contact) || validInternationalPhone(body.contact)) ||
          !validText(body.transactionReference, 100) ||
          !["mpesa", "international"].includes(paymentMethod)) {
        return sendError(response, 400, "Enter valid customer details, an active seat reservation, and a payment reference.");
      }
      if (paymentMethod === "mpesa" && !settings.enabled) {
        return sendError(response, 409, "M-Pesa Till payment is currently unavailable.");
      }
      let transactionReference = null;
      if (paymentMethod === "mpesa") {
        transactionReference = normalizeMpesaReference(body.transactionReference);
        if (!transactionReference) {
          return sendError(response, 400, "Enter a valid M-Pesa confirmation code or paste the confirmation message.");
        }
      } else {
        transactionReference = body.transactionReference.trim();
      }
      if (paymentMethod === "international" &&
          (!settings.internationalEnabled || !settings.internationalInstructions.trim())) {
        return sendError(response, 409, "Alternative international payment instructions are not currently available.");
      }
      const result = inTransaction(db, () => {
        const tokenHash = sha256(body.accessToken);
        const reservations = db.prepare(`
          SELECT r.event_id AS eventId, r.seat_id AS seatId, r.expires_at AS expiresAt,
                 a.area_id AS areaId, a.area_number AS areaNumber, r.price_ks AS price
          FROM seat_reservations r
          JOIN seats s ON s.seat_id = r.seat_id
          JOIN seating_areas a ON a.area_id = s.area_id
          WHERE r.hold_id = ? AND r.access_token_hash = ? AND r.expires_at > ?
        `).all(body.holdId, tokenHash, nowIso());
        if (!reservations.length) return { error: "Your seat reservation expired. Please choose seats again.", status: 409 };
        if (reservations.some(row => row.areaId !== reservations[0].areaId)) {
          return { error: "A single booking must contain seats from one seating area.", status: 400 };
        }
        if (db.prepare("SELECT 1 FROM manual_payments WHERE transaction_reference = ?").get(transactionReference)) {
          return { error: "That transaction reference has already been submitted.", status: 409 };
        }
        const event = publicEvent(db, reservations[0].eventId);
        if (!event) return { error: "This event is no longer available.", status: 409 };
        const normalizedContact = validEmail(body.contact)
          ? body.contact.trim().toLowerCase()
          : body.contact;
        const existingCustomer = db.prepare(`
          SELECT customer_id AS customerId FROM customers WHERE contact_normalized = ?
        `).get(normalizedContact);
        const customerId = existingCustomer ? existingCustomer.customerId : randomId();
        const bookingId = randomId();
        const bookingReference = makeReference("TSC");
        const paymentId = makeReference("PAY");
        const ticketAccessToken = randomId(32);
        const amount = reservations.reduce((total, row) => total + row.price, 0);
        const currentTime = nowIso();
        if (existingCustomer) {
          db.prepare("UPDATE customers SET name = ? WHERE customer_id = ?")
            .run(body.customerName.trim(), customerId);
        } else {
          db.prepare(`
            INSERT INTO customers (customer_id, name, contact, contact_normalized, created_at)
            VALUES (?, ?, ?, ?, ?)
          `).run(customerId, body.customerName.trim(), body.contact.trim(), normalizedContact, currentTime);
        }
        db.prepare(`
          INSERT INTO bookings
            (booking_id, booking_reference, event_id, customer_id, amount, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'awaiting_verification', ?, ?)
        `).run(bookingId, bookingReference, event.eventId, customerId, amount, currentTime, currentTime);
        const addBookingSeat = db.prepare(`
          INSERT INTO booking_seats (booking_id, event_id, seat_id, status)
          VALUES (?, ?, ?, 'awaiting_verification')
        `);
        for (const reservation of reservations) {
          addBookingSeat.run(bookingId, event.eventId, reservation.seatId);
        }
        db.prepare(`
          INSERT INTO ticket_access_tokens (token_hash, booking_id, created_at)
          VALUES (?, ?, ?)
        `).run(sha256(ticketAccessToken), bookingId, currentTime);
        db.prepare(`
          INSERT INTO manual_payments
            (id, customer_name, contact, section, quantity, amount, transaction_reference,
             status, created_at, booking_id, payment_method)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'awaiting_verification', ?, ?, ?)
        `).run(
          paymentId, body.customerName.trim(), body.contact.trim(),
          reservations[0].areaNumber, reservations.length, amount,
          transactionReference, currentTime, bookingId, paymentMethod
        );
        db.prepare("DELETE FROM seat_reservations WHERE hold_id = ? AND access_token_hash = ?")
          .run(body.holdId, tokenHash);
        return {
          paymentId, bookingReference, amount, quantity: reservations.length,
          eventTitle: event.title, status: "awaiting_verification", paymentMethod,
          ticketUrl: `/tickets.html#${ticketAccessToken}`
        };
      });
      if (result.error) return sendError(response, result.status, result.error);
      void sendPushNotifications("admin", {
        title: "New booking received",
        body: `Booking ${result.bookingReference}: ${result.quantity} seat${result.quantity === 1 ? "" : "s"} for ${result.eventTitle}. Awaiting payment review.`,
        url: "/admin.html"
      });
      return sendJson(response, 201, result);
    }

    if (url.pathname.startsWith("/api/admin/")) {
      if (url.pathname === "/api/admin/session") return handleAdmin(request, response, url, adminUserForRequest(request));
      const session = adminUserForRequest(request);
      if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method) &&
          !validateAdminWrite(request, session, response)) return;
      return handleAdmin(request, response, url, session);
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return sendError(response, 405, "Method not allowed.");
    }
    const requestedPath = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
    const uploadMatch = requestedPath.match(/^\/uploads\/([a-f0-9]{48}\.(?:jpg|png|webp))$/);
    if (uploadMatch) {
      const filePath = path.join(uploadsPath, uploadMatch[1]);
      let file;
      try {
        file = fs.readFileSync(filePath);
      } catch {
        response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        return response.end("Not found");
      }
      response.writeHead(200, {
        "Content-Type": contentTypes[path.extname(filePath)],
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff"
      });
      return request.method === "HEAD" ? response.end() : response.end(file);
    }
    const filePath = path.resolve(root, `.${requestedPath}`);
    if (!filePath.startsWith(root + path.sep)) {
      response.writeHead(403);
      return response.end("Forbidden");
    }
    const relativePath = path.relative(root, filePath);
    if (!publicFiles.has(relativePath) && !relativePath.startsWith(`assets${path.sep}`)) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return response.end("Not found");
    }
    let file;
    try {
      file = fs.readFileSync(filePath);
    } catch {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return response.end("Not found");
    }
    response.writeHead(200, {
      "Content-Type": contentTypes[path.extname(filePath)] || "application/octet-stream",
      "X-Content-Type-Options": "nosniff"
    });
    return request.method === "HEAD" ? response.end() : response.end(file);
  }

  const cleanupTimer = setInterval(() => {
    try {
      clearExpiredReservations(db);
    } catch (error) {
      console.error("Could not clear expired reservations:", error);
    }
    reconcileExpiredPaystackTransactions().catch(error => {
      console.error("Could not reconcile pending Paystack transactions:", error);
    });
  }, 30000);
  cleanupTimer.unref();

  return {
    server,
    db,
    close() {
      clearInterval(cleanupTimer);
      return new Promise((resolve, reject) => {
        server.close(error => {
          try {
            db.close();
            if (error) reject(error);
            else resolve();
          } catch (closeError) {
            reject(closeError);
          }
        });
      });
    }
  };
}

if (require.main === module) {
  if (process.argv[2] === "--reset-admin-password") {
    try {
      const username = resetAdminPassword();
      console.log(`Password reset for admin account "${username}".`);
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  } else {
    const application = createApplication();
    const port = Number(process.env.PORT) || 3000;
    application.server.listen(port, () => console.log(`Talanta site listening on port ${port}`));
  }
}

module.exports = { createApplication, migrateDatabase, resetAdminPassword, validatePaystackEnvironment };
