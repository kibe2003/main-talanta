const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const {
  createApplication,
  migrateDatabase,
  resetAdminPassword,
  validatePaystackEnvironment
} = require("../server");

function createLegacyDatabase(databasePath) {
  const db = new DatabaseSync(databasePath);
  db.exec(`
    CREATE TABLE payment_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      provider_name TEXT NOT NULL,
      business_number TEXT NOT NULL,
      account_number TEXT NOT NULL,
      instructions TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE manual_payments (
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
  const createdAt = new Date().toISOString();
  db.prepare(`
    INSERT INTO payment_settings
      (id, provider_name, business_number, account_number, instructions, enabled, updated_at)
    VALUES (1, ?, ?, ?, ?, 1, ?)
  `).run("Existing M-Pesa", "700000", "TEST-ACCOUNT", "Keep current instructions.", createdAt);
  db.prepare(`
    INSERT INTO manual_payments
      (id, customer_name, contact, section, quantity, amount, transaction_reference, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run("LEGACY-REF-1", "Legacy Customer", "legacy@example.invalid", "East 101", 1, 2500, "LEGACY-TXN-1", "awaiting_verification", createdAt);
  db.close();
}

test("admin password reset preserves data and revokes existing sessions", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "talanta-admin-reset-"));
  const databasePath = path.join(directory, "talanta.sqlite");
  const oldPassword = "old-admin-password-123";
  const newPassword = "new-admin-password-456";
  const salt = crypto.randomBytes(16).toString("hex");
  const userId = "reset-test-admin";
  const createdAt = new Date().toISOString();
  createLegacyDatabase(databasePath);
  const db = new DatabaseSync(databasePath);
  migrateDatabase(db);
  db.prepare(`
    INSERT INTO admin_users
      (user_id, username, password_salt, password_hash, role, created_at)
    VALUES (?, ?, ?, ?, 'admin', ?)
  `).run(userId, "reset-admin", salt, crypto.scryptSync(oldPassword, salt, 64).toString("hex"), createdAt);
  db.prepare(`
    INSERT INTO admin_sessions (token_hash, user_id, csrf_token, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run("reset-session-hash", userId, "reset-csrf-token", new Date(Date.now() + 60000).toISOString(), createdAt);
  db.close();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  assert.equal(resetAdminPassword({
    ADMIN_USERNAME: "reset-admin",
    ADMIN_PASSWORD: newPassword,
    DATABASE_PATH: databasePath
  }), "reset-admin");
  const updatedDb = new DatabaseSync(databasePath);
  const updatedUser = updatedDb.prepare(`
    SELECT password_salt AS salt, password_hash AS hash
    FROM admin_users WHERE user_id = ?
  `).get(userId);
  assert.equal(
    updatedUser.hash,
    crypto.scryptSync(newPassword, updatedUser.salt, 64).toString("hex")
  );
  assert.equal(updatedDb.prepare("SELECT COUNT(*) AS count FROM admin_sessions").get().count, 0);
  assert.equal(updatedDb.prepare("SELECT COUNT(*) AS count FROM manual_payments").get().count, 1);
  updatedDb.close();
  assert.throws(() => resetAdminPassword({
    ADMIN_USERNAME: "reset-admin",
    ADMIN_PASSWORD: "short",
    DATABASE_PATH: databasePath
  }), /between 12 and 256 characters/);
});

test("Paystack configuration accepts test keys and gates live keys", () => {
  assert.deepEqual(validatePaystackEnvironment({}), {
    enabled: false,
    secretKeyConfigured: false,
    webhookSecretConfigured: false,
    callbackConfigured: false,
    liveMode: false,
    liveKeyConfigured: false
  });
  assert.deepEqual(validatePaystackEnvironment({
    PAYSTACK_SECRET_KEY: "sk_test_example",
    PAYSTACK_WEBHOOK_SECRET: "whsec_example",
    PUBLIC_BASE_URL: "https://tickets.example"
  }), {
    enabled: true,
    secretKeyConfigured: true,
    webhookSecretConfigured: true,
    callbackConfigured: true,
    liveMode: false,
    liveKeyConfigured: false
  });
  assert.throws(
    () => validatePaystackEnvironment({ PAYSTACK_SECRET_KEY: "sk_live_example" }),
    /Set PAYSTACK_LIVE_MODE=true/
  );
  assert.throws(
    () => validatePaystackEnvironment({
      PAYSTACK_LIVE_MODE: "true",
      PAYSTACK_SECRET_KEY: "sk_test_example",
      PUBLIC_BASE_URL: "https://tickets.example"
    }),
    /requires a Paystack live secret key/
  );
  assert.deepEqual(validatePaystackEnvironment({
    PAYSTACK_LIVE_MODE: "true",
    PAYSTACK_SECRET_KEY: "sk_live_example",
    PAYSTACK_WEBHOOK_SECRET: "whsec_example",
    PUBLIC_BASE_URL: "https://tickets.example"
  }), {
    enabled: true,
    secretKeyConfigured: true,
    webhookSecretConfigured: true,
    callbackConfigured: true,
    liveMode: true,
    liveKeyConfigured: true
  });
  assert.throws(() => validatePaystackEnvironment({ PUBLIC_BASE_URL: "http://tickets.example" }),
    /PUBLIC_BASE_URL must be an HTTPS origin/);
});

test("event seating, reservations, payment review, and admin access", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "talanta-ticketing-"));
  const databasePath = path.join(directory, "legacy.sqlite");
  const uploadsPath = path.join(directory, "uploads");
  const previousPassword = process.env.ADMIN_PASSWORD;
  const previousUsername = process.env.ADMIN_USERNAME;
  const previousPaystackSecret = process.env.PAYSTACK_SECRET_KEY;
  const previousPaystackWebhookSecret = process.env.PAYSTACK_WEBHOOK_SECRET;
  const previousPublicBaseUrl = process.env.PUBLIC_BASE_URL;
  const testPassword = crypto.randomBytes(24).toString("base64url");
  process.env.ADMIN_PASSWORD = testPassword;
  process.env.ADMIN_USERNAME = "integration-admin";
  process.env.PAYSTACK_SECRET_KEY = "sk_test_integration";
  process.env.PAYSTACK_WEBHOOK_SECRET = "whsec_integration";
  process.env.PUBLIC_BASE_URL = "https://tickets.example";
  createLegacyDatabase(databasePath);

  const paystackTransactions = new Map();
  const paystackFetch = async (url, options) => {
    if (url.endsWith("/transaction/initialize")) {
      const requestBody = JSON.parse(options.body);
      paystackTransactions.set(requestBody.reference, requestBody);
      return {
        ok: true,
        json: async () => ({
          status: true,
          data: {
            authorization_url: `https://checkout.paystack.com/${requestBody.reference}`,
            reference: requestBody.reference
          }
        })
      };
    }
    const reference = decodeURIComponent(url.slice(url.lastIndexOf("/") + 1));
    const requestBody = paystackTransactions.get(reference);
    return {
      ok: true,
      json: async () => ({
        status: true,
        data: {
          reference,
          status: requestBody.simulatedStatus || "success",
          currency: requestBody.currency,
          amount: requestBody.simulatedAmount ?? requestBody.amount
        }
      })
    };
  };
  const app = createApplication({ databasePath, uploadsPath, paystackFetch });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const eventId = "community-cup-final";

  async function request(url, options = {}) {
    const response = await fetch(`${baseUrl}${url}`, options);
    const data = response.status === 204 ? null : await response.json();
    return { response, data };
  }

  assert.equal((await fetch(`${baseUrl}/.env`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/.env.example`)).status, 404);

  t.after(async () => {
    await app.close();
    if (previousPassword === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = previousPassword;
    if (previousUsername === undefined) delete process.env.ADMIN_USERNAME;
    else process.env.ADMIN_USERNAME = previousUsername;
    if (previousPaystackSecret === undefined) delete process.env.PAYSTACK_SECRET_KEY;
    else process.env.PAYSTACK_SECRET_KEY = previousPaystackSecret;
    if (previousPaystackWebhookSecret === undefined) delete process.env.PAYSTACK_WEBHOOK_SECRET;
    else process.env.PAYSTACK_WEBHOOK_SECRET = previousPaystackWebhookSecret;
    if (previousPublicBaseUrl === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = previousPublicBaseUrl;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM events").get().count, 0);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM manual_payments").get().count, 1);
  assert.equal(app.db.prepare("SELECT id FROM manual_payments WHERE id = 'LEGACY-REF-1'").get().id, "LEGACY-REF-1");
  migrateDatabase(app.db);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM events").get().count, 0);
  assert.equal(app.db.prepare("SELECT id FROM manual_payments WHERE id = 'LEGACY-REF-1'").get().id, "LEGACY-REF-1");

  const legacyEventId = "fc-bayern-munchen-vs-afc-ajax";
  const migrationTime = new Date().toISOString();
  app.db.prepare(`
    INSERT INTO events
      (event_id, title, home_team, away_team, starts_at, venue, status,
       home_crest_path, away_crest_path, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'published', ?, ?, ?, ?)
  `).run(
    legacyEventId,
    "Bayern Munich vs Ajax",
    "Bayern Munich",
    "Ajax",
    "2027-01-05T11:00:00+03:00",
    "Raila Odinga International Stadium, Nairobi",
    "/assets/crest-home-360.webp",
    "/assets/crest-away-360.webp",
    migrationTime,
    migrationTime
  );
  const insertLegacyCategory = app.db.prepare(`
    INSERT INTO ticket_categories (category_id, event_id, name, sort_order)
    VALUES (?, ?, ?, ?)
  `);
  insertLegacyCategory.run("bayern-east", legacyEventId, "East", 1);
  insertLegacyCategory.run("bayern-north", legacyEventId, "North", 2);
  insertLegacyCategory.run("bayern-west", legacyEventId, "West", 3);
  const insertLegacyArea = app.db.prepare(`
    INSERT INTO seating_areas
      (area_id, event_id, category_id, area_number, price_ks, sale_status, sort_order, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'soon', ?, ?, ?)
  `);
  for (const [areaId, categoryId, areaNumber, price, order] of [
    ["bayern-east-101", "bayern-east", "East 101", 2500, 1],
    ["bayern-east-102", "bayern-east", "East 102", 2500, 2],
    ["bayern-north-201", "bayern-north", "North 201", 3500, 3],
    ["bayern-north-202", "bayern-north", "North 202", 3500, 4],
    ["bayern-west-301", "bayern-west", "West 301", 6500, 5],
    ["bayern-west-302", "bayern-west", "West 302", 6500, 6]
  ]) {
    insertLegacyArea.run(areaId, legacyEventId, categoryId, areaNumber, price, order, migrationTime, migrationTime);
  }
  app.db.prepare("DELETE FROM schema_migrations WHERE version = 3").run();
  migrateDatabase(app.db);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM events").get().count, 0);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM manual_payments").get().count, 1);

  const anonymous = await request("/api/admin/events");
  assert.equal(anonymous.response.status, 401);
  const login = await request("/api/admin/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "integration-admin", password: testPassword })
  });
  assert.equal(login.response.status, 200);
  const cookie = login.response.headers.get("set-cookie").split(";")[0];
  const adminHeaders = {
    "Content-Type": "application/json",
    Cookie: cookie,
    "X-CSRF-Token": login.data.csrfToken
  };
  const missingCsrf = await request("/api/admin/events", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: "{}"
  });
  assert.equal(missingCsrf.response.status, 403);
  const settings = await request("/api/admin/payment-settings", { headers: adminHeaders });
  assert.equal(settings.response.status, 200);
  assert.equal(settings.data.provider_name, "Existing M-Pesa");
  assert.equal(settings.data.international_enabled, false);
  const publicSiteSettings = await request("/api/site-settings");
  assert.equal(publicSiteSettings.response.status, 200);
  assert.equal(publicSiteSettings.data.email, "TalantasportsStadia@gmail.com");
  assert.equal(publicSiteSettings.data.whatsappVisible, false);
  assert.equal(publicSiteSettings.data.telegramVisible, false);
  assert.equal(publicSiteSettings.data.visaUrl, "https://www.etakenya.go.ke/");
  const siteSettings = await request("/api/admin/site-settings", { headers: adminHeaders });
  assert.equal(siteSettings.response.status, 200);
  const savedSiteSettings = await request("/api/admin/site-settings", {
    method: "PUT",
    headers: adminHeaders,
    body: JSON.stringify({
      ...siteSettings.data,
      contactUsVisible: true,
      helpSupportVisible: true,
      emailInquiryVisible: true,
      whatsappVisible: true,
      whatsappUrl: "https://wa.me/254700000000",
      telegramVisible: true,
      telegramUrl: "https://t.me/talanta_public",
      supportInformation: "Owner-provided support hours.",
      accommodationInformation: "Owner-provided accommodation information."
    })
  });
  assert.equal(savedSiteSettings.response.status, 200);
  const publicContactLinks = await request("/api/site-settings");
  assert.equal(publicContactLinks.data.whatsappUrl, "https://wa.me/254700000000");
  assert.equal(publicContactLinks.data.telegramUrl, "https://t.me/talanta_public");
  const hideContactLinks = await request("/api/admin/site-settings", {
    method: "PUT",
    headers: adminHeaders,
    body: JSON.stringify({
      ...(await request("/api/admin/site-settings", { headers: adminHeaders })).data,
      whatsappVisible: false,
      telegramVisible: false
    })
  });
  assert.equal(hideContactLinks.response.status, 200);
  const hiddenContactLinks = await request("/api/site-settings");
  assert.equal(hiddenContactLinks.data.whatsappUrl, "");
  assert.equal(hiddenContactLinks.data.telegramUrl, "");
  const ownerContactLinks = await request("/api/admin/site-settings", { headers: adminHeaders });
  assert.equal(ownerContactLinks.data.whatsappUrl, "https://wa.me/254700000000");
  assert.equal(ownerContactLinks.data.telegramUrl, "https://t.me/talanta_public");
  const invalidPublicLink = await request("/api/admin/site-settings", {
    method: "PUT",
    headers: adminHeaders,
    body: JSON.stringify({ ...siteSettings.data, whatsappVisible: true, whatsappUrl: "https://example.invalid/private" })
  });
  assert.equal(invalidPublicLink.response.status, 400);
  const helpPage = await fetch(`${baseUrl}/help.html`).then(response => response.text());
  assert.match(helpPage, /mailto:TalantasportsStadia@gmail\.com\?subject=Talanta%20Sports%20City%20Enquiry/);
  const loginPage = await fetch(`${baseUrl}/login.html`).then(response => response.text());
  assert.match(loginPage, /Your private ticket link is provided at checkout/);
  assert.doesNotMatch(loginPage, /We'll send you a code/);
  for (const page of ["/tickets.html", "/tickets.js", "/verify-ticket.html", "/verify-ticket.js"]) {
    assert.equal((await fetch(`${baseUrl}${page}`)).status, 200);
  }
  const faqPage = await fetch(`${baseUrl}/index.html`).then(response => response.text());
  assert.match(faqPage, /How do I receive my tickets/);
  assert.doesNotMatch(faqPage, /owner review/);
  assert.match(faqPage, /class="package platinum" href="vip\.html" data-event-link/);
  const adminPage = await fetch(`${baseUrl}/admin.html`).then(response => response.text());
  assert.match(adminPage, /<script src="admin\.js" defer><\/script>/);
  assert.equal((adminPage.match(/<script src="admin\.js"/g) || []).length, 1);
  assert.match(adminPage, /id="area-photo-url"/);
  for (const [page, heading] of [["/vip.html", "Platinum"], ["/skybox.html", "Skybox"], ["/gold.html", "Gold"]]) {
    const response = await fetch(`${baseUrl}${page}`);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, new RegExp(`<h1>${heading}</h1>`));
    if (page !== "/gold.html") {
      assert.match(html, /hospitality-section/);
      assert.match(html, /data-hospitality-event/);
    }
  }
  const paymentPage = await fetch(`${baseUrl}/payment.html`).then(response => response.text());
  assert.match(paymentPage, /id="copy-all-payment-details"/);
  assert.match(paymentPage, /id="country-code"/);
  const sharedScript = await fetch(`${baseUrl}/script.js`).then(response => response.text());
  assert.match(sharedScript, /Talanta Sports City Enquiry/);

  const enquiry = await request("/api/enquiries", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fullName: "International Guest",
      email: "guest@example.invalid",
      phone: "+447700900123",
      subject: "Ticket question",
      message: "Please confirm the payment review process.",
      website: ""
    })
  });
  assert.equal(enquiry.response.status, 201);
  assert.match(enquiry.data.message, /does not send email/);
  const spamEnquiry = await request("/api/enquiries", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fullName: "Bot",
      email: "bot@example.invalid",
      phone: "",
      subject: "Spam",
      message: "Spam",
      website: "filled"
    })
  });
  assert.equal(spamEnquiry.response.status, 400);
  const invalidEnquiryPhone = await request("/api/enquiries", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fullName: "Guest",
      email: "guest@example.invalid",
      phone: "447700900123",
      subject: "Phone validation",
      message: "Invalid phone formatting should be rejected.",
      website: ""
    })
  });
  assert.equal(invalidEnquiryPhone.response.status, 400);
  const ownerEnquiries = await request("/api/admin/enquiries", { headers: adminHeaders });
  assert.equal(ownerEnquiries.response.status, 200);
  assert.equal(ownerEnquiries.data[0].email, "guest@example.invalid");
  const enquiryStatus = await request(`/api/admin/enquiries/${ownerEnquiries.data[0].enquiryId}`, {
    method: "PATCH",
    headers: adminHeaders,
    body: JSON.stringify({ status: "resolved" })
  });
  assert.equal(enquiryStatus.response.status, 200);

  const staffPassword = crypto.randomBytes(24).toString("base64url");
  const createStaff = await request("/api/admin/users", {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ username: "ticket-staff", password: staffPassword, role: "staff" })
  });
  assert.equal(createStaff.response.status, 201);
  const staffLogin = await request("/api/admin/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "ticket-staff", password: staffPassword })
  });
  assert.equal(staffLogin.response.status, 200);
  const staffHeaders = {
    "Content-Type": "application/json",
    Cookie: staffLogin.response.headers.get("set-cookie").split(";")[0],
    "X-CSRF-Token": staffLogin.data.csrfToken
  };
  const staffSettings = await request("/api/admin/payment-settings", { headers: staffHeaders });
  assert.equal(staffSettings.response.status, 403);
  const staffSiteSettings = await request("/api/admin/site-settings", { headers: staffHeaders });
  assert.equal(staffSiteSettings.response.status, 403);
  const staffEnquiries = await request("/api/admin/enquiries", { headers: staffHeaders });
  assert.equal(staffEnquiries.response.status, 403);

  const createEvent = await request("/api/admin/events", {
    method: "POST",
    headers: staffHeaders,
    body: JSON.stringify({
      eventId,
      title: "Community Cup Final",
      homeTeam: "Talanta",
      awayTeam: "United",
      startsAt: "2027-06-05T11:00:00+03:00",
      venue: "Talanta Sports City",
      status: "draft",
      homeCrestPath: null,
      awayCrestPath: null
    })
  });
  assert.equal(createEvent.response.status, 403);
  const ownerCreateEvent = await request("/api/admin/events", {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({
      eventId,
      title: "Community Cup Final",
      homeTeam: "Talanta",
      awayTeam: "United",
      startsAt: "2027-06-05T11:00:00+03:00",
      venue: "Talanta Sports City",
      status: "draft",
      homeCrestPath: null,
      awayCrestPath: null
    })
  });
  assert.equal(ownerCreateEvent.response.status, 201);
  const publishEvent = await request(`/api/admin/events/${eventId}`, {
    method: "PUT",
    headers: adminHeaders,
    body: JSON.stringify({
      title: "Community Cup Final",
      homeTeam: "Talanta",
      awayTeam: "United",
      startsAt: "2027-06-05T11:00:00+03:00",
      venue: "Talanta Sports City",
      status: "published",
      homeCrestPath: null,
      awayCrestPath: null
    })
  });
  assert.equal(publishEvent.response.status, 200);

  const staffCategory = await request(`/api/admin/events/${eventId}/categories`, {
    method: "POST",
    headers: staffHeaders,
    body: JSON.stringify({ name: "Staff category", description: "", sortOrder: 0 })
  });
  assert.equal(staffCategory.response.status, 403);

  const createCategory = await request(`/api/admin/events/${eventId}/categories`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({
      name: "VIP",
      description: "Owner-configured category",
      sortOrder: 1,
      active: true,
      theme: "#7f1f3a"
    })
  });
  assert.equal(createCategory.response.status, 201);
  const categoryDirectory = await request(`/api/admin/events/${eventId}/categories`, {
    headers: adminHeaders
  });
  assert.equal(categoryDirectory.data[0].name, "VIP");
  assert.equal(categoryDirectory.data[0].active, 1);
  assert.equal(categoryDirectory.data[0].theme, "#7f1f3a");
  const createArea = await request("/api/admin/areas", {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({
      eventId,
      categoryId: createCategory.data.categoryId,
      areaNumber: "Owner configured area",
      level: "Level 1",
      price: 2500,
      capacity: 10,
      saleStatus: "soon",
      sortOrder: 1,
      photoPath: null
    })
  });
  assert.equal(createArea.response.status, 201);
  const areaWithImageUrl = await request(`/api/admin/areas/${createArea.data.areaId}`, {
    method: "PUT",
    headers: adminHeaders,
    body: JSON.stringify({
      categoryId: createCategory.data.categoryId,
      areaNumber: "Owner configured area",
      level: "Level 1",
      price: 2500,
      capacity: 10,
      saleStatus: "soon",
      sortOrder: 1,
      photoPath: "https://images.example.com/platinum-area.webp?width=1200"
    })
  });
  assert.equal(areaWithImageUrl.response.status, 200);
  const invalidImageUrl = await request(`/api/admin/areas/${createArea.data.areaId}`, {
    method: "PUT",
    headers: adminHeaders,
    body: JSON.stringify({
      categoryId: createCategory.data.categoryId,
      areaNumber: "Owner configured area",
      level: "Level 1",
      price: 2500,
      capacity: 10,
      saleStatus: "soon",
      sortOrder: 1,
      photoPath: "http://images.example.com/platinum-area.webp"
    })
  });
  assert.equal(invalidImageUrl.response.status, 400);
  const event = await request(`/api/events/${eventId}`);
  assert.equal(event.response.status, 200);
  const initialAreas = await request(`/api/events/${eventId}/areas`);
  assert.equal(initialAreas.data.length, 1);
  assert.equal(initialAreas.data[0].saleStatus, "soon");
  assert.equal(initialAreas.data[0].level, "Level 1");
  assert.equal(initialAreas.data[0].photoUrl, "https://images.example.com/platinum-area.webp?width=1200");

  const levelFixtures = [
    { category: "Platinum", area: "Configured level two", level: "Level 2", order: 2 },
    { category: "Gold", area: "Configured level three", level: "Level 3", order: 3 },
    { category: "Economy", area: "Inactive category area", level: "Level 2", order: 4 }
  ];
  const levelAreaIds = [];
  let inactiveCategoryId;
  for (const fixture of levelFixtures) {
    const categoryResult = await request(`/api/admin/events/${eventId}/categories`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: fixture.category, description: "", sortOrder: fixture.order })
    });
    assert.equal(categoryResult.response.status, 201);
    if (fixture.category === "Economy") inactiveCategoryId = categoryResult.data.categoryId;
    const areaResult = await request("/api/admin/areas", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        eventId,
        categoryId: categoryResult.data.categoryId,
        areaNumber: fixture.area,
        level: fixture.level,
        price: 1000,
        capacity: 5,
        saleStatus: "soon",
        sortOrder: fixture.order
      })
    });
    assert.equal(areaResult.response.status, 201);
    levelAreaIds.push(areaResult.data.areaId);
  }
  const allLevels = await request(`/api/events/${eventId}/areas`);
  assert.deepEqual(allLevels.data.map(item => item.level), ["Level 1", "Level 2", "Level 2", "Level 3"]);
  const assignedCategoryDelete = await request(`/api/admin/categories/${createCategory.data.categoryId}`, {
    method: "DELETE",
    headers: adminHeaders
  });
  assert.equal(assignedCategoryDelete.response.status, 409);
  const deactivateCategory = await request(`/api/admin/categories/${inactiveCategoryId}`, {
    method: "PUT",
    headers: adminHeaders,
    body: JSON.stringify({
      name: "Economy",
      description: "",
      sortOrder: 4,
      active: false,
      theme: null
    })
  });
  assert.equal(deactivateCategory.response.status, 200);
  const activeLevelAreas = await request(`/api/events/${eventId}/areas`);
  assert.equal(activeLevelAreas.data.length, 3);

  const adminAreas = await request(`/api/admin/areas?event=${eventId}`, { headers: adminHeaders });
  const area = adminAreas.data.find(item => item.areaId === createArea.data.areaId);
  assert(area);
  const areaUpdate = await request(`/api/admin/areas/${area.areaId}`, {
    method: "PUT",
    headers: adminHeaders,
    body: JSON.stringify({
      categoryId: area.categoryId,
      areaNumber: area.areaNumber,
      level: "Level 1",
      price: 2750,
      capacity: 10,
      saleStatus: "on_sale",
      sortOrder: 1,
      photoPath: null
    })
  });
  assert.equal(areaUpdate.response.status, 200);
  const emptyOnSaleArea = await request(`/api/events/${eventId}/areas`);
  assert.equal(emptyOnSaleArea.data[0].saleStatus, "on_sale");
  assert.equal(emptyOnSaleArea.data[0].seatCount, 0);

  const generated = await request(`/api/admin/areas/${area.areaId}/seats/generate`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ rows: [{ label: "A", firstSeat: 1, lastSeat: 3 }] })
  });
  assert.equal(generated.response.status, 201);
  assert.equal(generated.data.added, 3);
  const overCapacity = await request(`/api/admin/areas/${area.areaId}/seats/generate`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ rows: [{ label: "C", firstSeat: 1, lastSeat: 8 }] })
  });
  assert.equal(overCapacity.response.status, 409);
  const duplicateGeneration = await request(`/api/admin/areas/${area.areaId}/seats/generate`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ rows: [{ label: "A", firstSeat: 1, lastSeat: 3 }] })
  });
  assert.equal(duplicateGeneration.response.status, 409);
  const staffSeatGeneration = await request(`/api/admin/areas/${area.areaId}/seats/generate`, {
    method: "POST",
    headers: staffHeaders,
    body: JSON.stringify({ rows: [{ label: "B", firstSeat: 1, lastSeat: 1 }] })
  });
  assert.equal(staffSeatGeneration.response.status, 403);
  const singleSeat = await request(`/api/admin/areas/${area.areaId}/seats`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ rowLabel: "B", seatNumber: "1" })
  });
  assert.equal(singleSeat.response.status, 201);
  const duplicateSingleSeat = await request(`/api/admin/areas/${area.areaId}/seats`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ rowLabel: "B", seatNumber: "1" })
  });
  assert.equal(duplicateSingleSeat.response.status, 409);
  const seats = await request(`/api/events/${eventId}/areas/${area.areaId}/seats`);
  assert.equal(seats.data.counts.total, 4);
  assert.equal(seats.data.counts.available, 4);
  assert(seats.data.seats.every(seat => seat.status === "available"));
  const secondSeatPage = await request(`/api/events/${eventId}/areas/${area.areaId}/seats?offset=3&limit=1`);
  assert.equal(secondSeatPage.data.seats.length, 1);
  const adminSeatPage = await request(`/api/admin/areas/${area.areaId}/seats?offset=0&limit=1`, {
    headers: adminHeaders
  });
  assert.equal(adminSeatPage.response.status, 200);
  assert.equal(adminSeatPage.data.seats.length, 1);
  const seatId = seats.data.seats[0].seatId;

  const attempts = await Promise.all([1, 2].map(() => request(`/api/events/${eventId}/reservations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ areaId: area.areaId, seatIds: [seatId], price: 1 })
  })));
  const successfulHold = attempts.find(item => item.response.status === 201);
  const rejectedHold = attempts.find(item => item.response.status === 409);
  assert(successfulHold);
  assert(rejectedHold);
  const holdDetails = await request(`/api/reservations/${successfulHold.data.holdId}`, {
    headers: { "X-Reservation-Token": successfulHold.data.accessToken }
  });
  assert.equal(holdDetails.data.total, 2750);
  const heldSeats = await request(`/api/events/${eventId}/areas/${area.areaId}/seats?offset=0&limit=1`);
  assert.equal(heldSeats.data.seats.length, 1);
  assert.equal(heldSeats.data.counts.reserved, 1);
  assert.equal(heldSeats.data.counts.total, 4);

  const payment = await request("/api/manual-payments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      holdId: successfulHold.data.holdId,
      accessToken: successfulHold.data.accessToken,
      customerName: "Integration Customer",
      contact: "integration@example.invalid",
      transactionReference: "INTEGRATION-TXN-1"
    })
  });
  assert.equal(payment.response.status, 201);
  assert.equal(payment.data.amount, 2750);
  assert.match(payment.data.bookingReference, /^TSC-/);
  assert.equal(payment.data.status, "awaiting_verification");
  assert.match(payment.data.ticketUrl, /^\/tickets\.html#[a-f0-9]{64}$/);
  const manualTicketAccessToken = payment.data.ticketUrl.split("#")[1];
  const pendingTickets = await request("/api/tickets", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accessToken: manualTicketAccessToken })
  });
  assert.equal(pendingTickets.response.status, 200);
  assert.equal(pendingTickets.data.status, "awaiting_verification");
  assert.equal(pendingTickets.data.tickets, undefined);
  const bookingIdBeforeReview = app.db.prepare("SELECT booking_id FROM manual_payments WHERE id = ?")
    .get(payment.data.paymentId).booking_id;
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM issued_tickets WHERE booking_id = ?")
    .get(bookingIdBeforeReview).count, 0);
  const bookedCounts = await request(`/api/events/${eventId}/areas/${area.areaId}/seats`);
  assert.equal(bookedCounts.data.counts.sold, 0);
  assert.equal(bookedCounts.data.counts.reserved, 1);
  assert.equal(bookedCounts.data.counts.available, 3);
  assert.equal(bookedCounts.data.seats.find(item => item.seatId === seatId).status, "reserved");
  const duplicateBooking = await request(`/api/events/${eventId}/reservations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ areaId: area.areaId, seatIds: [seatId] })
  });
  assert.equal(duplicateBooking.response.status, 409);

  const staffReview = await request(`/api/admin/manual-payments/${payment.data.paymentId}/review`, {
    method: "POST",
    headers: staffHeaders,
    body: JSON.stringify({ decision: "approved", note: "Not owner-approved." })
  });
  assert.equal(staffReview.response.status, 403);
  const review = await request(`/api/admin/manual-payments/${payment.data.paymentId}/review`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ decision: "approved", note: "Verified by staff." })
  });
  assert.equal(review.response.status, 200);
  assert.equal(review.data.status, "approved");
  const confirmedTickets = await request("/api/tickets", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accessToken: manualTicketAccessToken })
  });
  assert.equal(confirmedTickets.response.status, 200);
  assert.equal(confirmedTickets.data.status, "confirmed");
  assert.equal(confirmedTickets.data.tickets.length, 1);
  assert.match(confirmedTickets.data.tickets[0].qrImage, /^data:image\/png;base64,/);
  const issuedQrCode = app.db.prepare("SELECT qr_code FROM issued_tickets WHERE booking_id = ?")
    .get(app.db.prepare("SELECT booking_id FROM manual_payments WHERE id = ?").get(payment.data.paymentId).booking_id).qr_code;
  const verifiedTicketQr = await request("/api/tickets/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: issuedQrCode })
  });
  assert.equal(verifiedTicketQr.response.status, 200);
  assert.equal(verifiedTicketQr.data.valid, true);
  assert.equal(verifiedTicketQr.data.bookingReference, payment.data.bookingReference);
  const confirmedBookingId = app.db.prepare("SELECT booking_id FROM manual_payments WHERE id = ?")
    .get(payment.data.paymentId).booking_id;
  app.db.prepare("DELETE FROM issued_tickets WHERE booking_id = ?").run(confirmedBookingId);
  app.db.prepare("DELETE FROM ticket_access_tokens WHERE booking_id = ?").run(confirmedBookingId);
  migrateDatabase(app.db);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM issued_tickets WHERE booking_id = ?")
    .get(confirmedBookingId).count, 1);
  const regeneratedTicketLink = await request(`/api/admin/bookings/${confirmedBookingId}/ticket-link`, {
    method: "POST",
    headers: adminHeaders
  });
  assert.equal(regeneratedTicketLink.response.status, 200);
  assert.match(regeneratedTicketLink.data.ticketUrl, /^\/tickets\.html#[a-f0-9]{64}$/);
  const regeneratedTickets = await request("/api/tickets", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accessToken: regeneratedTicketLink.data.ticketUrl.split("#")[1] })
  });
  assert.equal(regeneratedTickets.data.status, "confirmed");
  assert.equal(regeneratedTickets.data.tickets.length, 1);
  const invalidatedTicketLink = await request("/api/tickets", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accessToken: manualTicketAccessToken })
  });
  assert.equal(invalidatedTicketLink.response.status, 404);
  const paymentStatus = app.db.prepare("SELECT status FROM manual_payments WHERE id = ?").get(payment.data.paymentId);
  assert.equal(paymentStatus.status, "approved");
  const approvedCounts = await request(`/api/events/${eventId}/areas/${area.areaId}/seats`);
  assert.equal(approvedCounts.data.counts.sold, 1);
  assert.equal(approvedCounts.data.counts.reserved, 0);

  const internationalSettings = await request("/api/admin/payment-settings", {
    method: "PUT",
    headers: adminHeaders,
    body: JSON.stringify({
      providerName: settings.data.provider_name,
      businessNumber: settings.data.business_number,
      accountNumber: settings.data.account_number,
      instructions: settings.data.instructions,
      enabled: false,
      internationalInstructions: "Owner-provided international payment instructions.",
      internationalEnabled: true
    })
  });
  assert.equal(internationalSettings.response.status, 200);
  const internationalPublicSettings = await request("/api/payment-settings");
  assert.equal(internationalPublicSettings.data.enabled, false);
  assert.equal(internationalPublicSettings.data.internationalEnabled, true);

  const platinumArea = adminAreas.data.find(item => item.category === "Platinum");
  assert(platinumArea);
  const enablePlatinumArea = await request(`/api/admin/areas/${platinumArea.areaId}`, {
    method: "PUT",
    headers: adminHeaders,
    body: JSON.stringify({
      categoryId: platinumArea.categoryId,
      areaNumber: platinumArea.areaNumber,
      level: "Level 2",
      price: 1800,
      capacity: 5,
      saleStatus: "on_sale",
      sortOrder: platinumArea.sortOrder,
      photoPath: null
    })
  });
  assert.equal(enablePlatinumArea.response.status, 200);
  const platinumSeatOne = await request(`/api/admin/areas/${platinumArea.areaId}/seats`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ rowLabel: "P", seatNumber: "1" })
  });
  const platinumSeatTwo = await request(`/api/admin/areas/${platinumArea.areaId}/seats`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ rowLabel: "P", seatNumber: "2" })
  });
  assert.equal(platinumSeatOne.response.status, 201);
  assert.equal(platinumSeatTwo.response.status, 201);
  const publicPlatinum = await request(`/api/events/${eventId}/areas?category=Platinum`);
  assert.equal(publicPlatinum.data[0].category, "Platinum");
  assert.equal(publicPlatinum.data[0].price, 1800);
  assert.equal(publicPlatinum.data[0].level, "Level 2");
  assert.equal(publicPlatinum.data[0].availableCount, 2);

  const platinumHold = await request(`/api/events/${eventId}/reservations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ areaId: platinumArea.areaId, seatIds: [platinumSeatOne.data.seatId] })
  });
  assert.equal(platinumHold.response.status, 201);
  const invalidInternationalContact = await request("/api/manual-payments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      holdId: platinumHold.data.holdId,
      accessToken: platinumHold.data.accessToken,
      customerName: "International Guest",
      contact: "447700900123",
      transactionReference: "INT-TXN-1",
      paymentMethod: "international"
    })
  });
  assert.equal(invalidInternationalContact.response.status, 400);
  const internationalPayment = await request("/api/manual-payments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      holdId: platinumHold.data.holdId,
      accessToken: platinumHold.data.accessToken,
      customerName: "International Guest",
      contact: "+447700900123",
      transactionReference: "INT-TXN-1",
      paymentMethod: "international"
    })
  });
  assert.equal(internationalPayment.response.status, 201);
  assert.equal(internationalPayment.data.paymentMethod, "international");
  assert.equal(internationalPayment.data.status, "awaiting_verification");
  assert.equal(app.db.prepare("SELECT contact FROM customers WHERE contact_normalized = ?").get("+447700900123").contact, "+447700900123");
  const pendingPlatinum = await request(`/api/events/${eventId}/areas/${platinumArea.areaId}/seats`);
  assert.equal(pendingPlatinum.data.counts.reserved, 1);
  assert.equal(pendingPlatinum.data.counts.sold, 0);
  assert.equal(pendingPlatinum.data.counts.available, 1);

  const duplicateReferenceHold = await request(`/api/events/${eventId}/reservations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ areaId: platinumArea.areaId, seatIds: [platinumSeatTwo.data.seatId] })
  });
  assert.equal(duplicateReferenceHold.response.status, 201);
  const duplicateReferencePayment = await request("/api/manual-payments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      holdId: duplicateReferenceHold.data.holdId,
      accessToken: duplicateReferenceHold.data.accessToken,
      customerName: "International Guest",
      contact: "+447700900123",
      transactionReference: "INT-TXN-1",
      paymentMethod: "international"
    })
  });
  assert.equal(duplicateReferencePayment.response.status, 409);
  const releaseDuplicateHold = await request(`/api/reservations/${duplicateReferenceHold.data.holdId}`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accessToken: duplicateReferenceHold.data.accessToken })
  });
  assert.equal(releaseDuplicateHold.data.released, true);
  const legacyPendingBookingId = app.db.prepare("SELECT booking_id FROM manual_payments WHERE id = ?")
    .get(internationalPayment.data.paymentId).booking_id;
  app.db.prepare("DELETE FROM ticket_access_tokens WHERE booking_id = ?").run(legacyPendingBookingId);
  const approvePlatinumPayment = await request(`/api/admin/manual-payments/${internationalPayment.data.paymentId}/review`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ decision: "approved", note: "Owner approved." })
  });
  assert.equal(approvePlatinumPayment.response.status, 200);
  assert.match(approvePlatinumPayment.data.ticketUrl, /^\/tickets\.html#[a-f0-9]{64}$/);
  const migratedPendingTicketAccess = await request("/api/tickets", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accessToken: approvePlatinumPayment.data.ticketUrl.split("#")[1] })
  });
  assert.equal(migratedPendingTicketAccess.data.status, "confirmed");
  assert.equal(migratedPendingTicketAccess.data.tickets.length, 1);
  const soldPlatinum = await request(`/api/events/${eventId}/areas/${platinumArea.areaId}/seats`);
  assert.equal(soldPlatinum.data.counts.sold, 1);
  assert.equal(soldPlatinum.data.counts.reserved, 0);

  const paymentSettingsBeforePaystack = (await request("/api/admin/payment-settings", {
    headers: adminHeaders
  })).data;
  const activatePaystack = await request("/api/admin/payment-settings", {
    method: "PUT",
    headers: adminHeaders,
    body: JSON.stringify({
      activeProvider: "paystack",
      providerName: paymentSettingsBeforePaystack.provider_name,
      businessNumber: paymentSettingsBeforePaystack.business_number,
      accountNumber: paymentSettingsBeforePaystack.account_number,
      instructions: paymentSettingsBeforePaystack.instructions,
      enabled: Boolean(paymentSettingsBeforePaystack.enabled),
      internationalInstructions: paymentSettingsBeforePaystack.international_instructions,
      internationalEnabled: Boolean(paymentSettingsBeforePaystack.international_enabled)
    })
  });
  assert.equal(activatePaystack.response.status, 200);
  const activeGateway = await request("/api/payment-settings");
  assert.equal(activeGateway.data.activeProvider, "paystack");
  assert.equal(activeGateway.data.paystackConfigured, true);

  app.db.prepare("UPDATE seating_areas SET price_ks = 2 WHERE area_id = ?").run(area.areaId);
  const lowValueHold = await request(`/api/events/${eventId}/reservations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ areaId: area.areaId, seatIds: [seats.data.seats[3].seatId] })
  });
  assert.equal(lowValueHold.response.status, 201);
  const belowPaystackMinimum = await request("/api/paystack/initialize", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      holdId: lowValueHold.data.holdId,
      accessToken: lowValueHold.data.accessToken,
      customerName: "Low Value Customer",
      email: "low-value@example.invalid",
      phone: "+254712345678"
    })
  });
  assert.equal(belowPaystackMinimum.response.status, 409);
  const releaseLowValueHold = await request(`/api/reservations/${lowValueHold.data.holdId}`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accessToken: lowValueHold.data.accessToken })
  });
  assert.equal(releaseLowValueHold.data.released, true);
  app.db.prepare("UPDATE seating_areas SET price_ks = 2750 WHERE area_id = ?").run(area.areaId);

  const paystackHold = await request(`/api/events/${eventId}/reservations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ areaId: platinumArea.areaId, seatIds: [platinumSeatTwo.data.seatId] })
  });
  assert.equal(paystackHold.response.status, 201);
  const disabledManualCheckout = await request("/api/manual-payments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      holdId: paystackHold.data.holdId,
      accessToken: paystackHold.data.accessToken,
      customerName: "Paystack Customer",
      contact: "paystack@example.invalid",
      transactionReference: "SHOULD-NOT-BE-ACCEPTED"
    })
  });
  assert.equal(disabledManualCheckout.response.status, 409);

  const paystackCheckout = await request("/api/paystack/initialize", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      holdId: paystackHold.data.holdId,
      accessToken: paystackHold.data.accessToken,
      customerName: "Paystack Customer",
      email: "paystack@example.invalid",
      phone: "+254712345678"
    })
  });
  assert.equal(paystackCheckout.response.status, 201);
  assert.match(paystackCheckout.data.authorizationUrl, /^https:\/\/checkout\.paystack\.com\//);
  assert.match(paystackCheckout.data.ticketUrl, /^\/tickets\.html#[a-f0-9]{64}$/);
  const paystackTicketAccessToken = paystackCheckout.data.ticketUrl.split("#")[1];
  const initiatedPaystackTransaction = paystackTransactions.get(paystackCheckout.data.reference);
  assert.equal(initiatedPaystackTransaction.currency, "KES");
  assert.equal(initiatedPaystackTransaction.amount, 180000);
  assert.equal(initiatedPaystackTransaction.email, "paystack@example.invalid");
  assert.deepEqual(initiatedPaystackTransaction.channels, ["mobile_money"]);
  assert.match(initiatedPaystackTransaction.metadata, /customer_phone/);
  assert.match(initiatedPaystackTransaction.callback_url, /^https:\/\/tickets\.example\/api\/paystack\/callback$/);
  const paystackPending = await request(`/api/events/${eventId}/areas/${platinumArea.areaId}/seats`);
  assert.equal(paystackPending.data.seats.find(item => item.seatId === platinumSeatTwo.data.seatId).status, "reserved");

  initiatedPaystackTransaction.simulatedStatus = "pending";
  app.db.prepare("UPDATE paystack_transactions SET expires_at = ? WHERE reference = ?")
    .run(new Date(Date.now() - 1000).toISOString(), paystackCheckout.data.reference);
  const pendingCallback = await fetch(
    `${baseUrl}/api/paystack/callback?reference=${encodeURIComponent(paystackCheckout.data.reference)}`,
    { redirect: "manual" }
  );
  assert.equal(pendingCallback.status, 303);
  const unresolvedPaystack = await request(`/api/paystack/status?reference=${encodeURIComponent(paystackCheckout.data.reference)}`);
  assert.equal(unresolvedPaystack.data.status, "pending");
  const stillHeld = await request(`/api/events/${eventId}/areas/${platinumArea.areaId}/seats`);
  assert.equal(stillHeld.data.seats.find(item => item.seatId === platinumSeatTwo.data.seatId).status, "reserved");

  initiatedPaystackTransaction.simulatedStatus = "success";
  initiatedPaystackTransaction.simulatedAmount = initiatedPaystackTransaction.amount - 100;
  const mismatchedPaystackCallback = await fetch(
    `${baseUrl}/api/paystack/callback?reference=${encodeURIComponent(paystackCheckout.data.reference)}`,
    { redirect: "manual" }
  );
  assert.equal(mismatchedPaystackCallback.status, 409);
  const stillPendingAfterMismatch = await request(`/api/paystack/status?reference=${encodeURIComponent(paystackCheckout.data.reference)}`);
  assert.equal(stillPendingAfterMismatch.data.status, "pending");

  initiatedPaystackTransaction.simulatedAmount = initiatedPaystackTransaction.amount;
  const paystackCallback = await fetch(
    `${baseUrl}/api/paystack/callback?reference=${encodeURIComponent(paystackCheckout.data.reference)}`,
    { redirect: "manual" }
  );
  assert.equal(paystackCallback.status, 303);
  assert.match(paystackCallback.headers.get("location"), /payment=paystack/);
  const paystackStatus = await request(`/api/paystack/status?reference=${encodeURIComponent(paystackCheckout.data.reference)}`);
  assert.equal(paystackStatus.response.status, 200);
  assert.equal(paystackStatus.data.status, "success");
  assert.equal(paystackStatus.data.bookingStatus, "awaiting_verification");
  assert.equal(paystackStatus.data.bookingReference, paystackCheckout.data.bookingReference);
  const paystackSold = await request(`/api/events/${eventId}/areas/${platinumArea.areaId}/seats`);
  assert.equal(paystackSold.data.seats.find(item => item.seatId === platinumSeatTwo.data.seatId).status, "reserved");
  const pendingPaystackTickets = await request("/api/tickets", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accessToken: paystackTicketAccessToken })
  });
  assert.equal(pendingPaystackTickets.data.status, "awaiting_verification");
  assert.equal(pendingPaystackTickets.data.tickets, undefined);
  const paystackPayment = app.db.prepare(`
    SELECT id FROM manual_payments WHERE transaction_reference = ?
  `).get(paystackCheckout.data.reference);
  const approvePaystackPayment = await request(`/api/admin/manual-payments/${paystackPayment.id}/review`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ decision: "approved", note: "Paystack receipt reviewed." })
  });
  assert.equal(approvePaystackPayment.response.status, 200);
  const approvedPaystackStatus = await request(`/api/paystack/status?reference=${encodeURIComponent(paystackCheckout.data.reference)}`);
  assert.equal(approvedPaystackStatus.data.bookingStatus, "confirmed");
  const soldPaystack = await request(`/api/events/${eventId}/areas/${platinumArea.areaId}/seats`);
  assert.equal(soldPaystack.data.seats.find(item => item.seatId === platinumSeatTwo.data.seatId).status, "sold");
  const confirmedPaystackTickets = await request("/api/tickets", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accessToken: paystackTicketAccessToken })
  });
  assert.equal(confirmedPaystackTickets.data.status, "confirmed");
  assert.equal(confirmedPaystackTickets.data.tickets.length, 1);
  assert.match(confirmedPaystackTickets.data.tickets[0].qrImage, /^data:image\/png;base64,/);

  const badWebhook = await request("/api/paystack/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-paystack-signature": "invalid" },
    body: JSON.stringify({ event: "charge.success", data: { reference: paystackCheckout.data.reference } })
  });
  assert.equal(badWebhook.response.status, 401);
  const webhookBody = JSON.stringify({
    event: "charge.success",
    data: { reference: paystackCheckout.data.reference }
  });
  const webhookTimestamp = Math.floor(Date.now() / 1000);
  const webhookSignature = crypto.createHmac("sha512", "whsec_integration")
    .update(`${webhookTimestamp}.`).update(webhookBody).digest("hex");
  const verifiedWebhook = await request("/api/paystack/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Paystack-Signature": `t=${webhookTimestamp},v1=whk_test:${webhookSignature}`
    },
    body: webhookBody
  });
  assert.equal(verifiedWebhook.response.status, 200);

  const restoreManualPayment = await request("/api/admin/payment-settings", {
    method: "PUT",
    headers: adminHeaders,
    body: JSON.stringify({
      activeProvider: "manual",
      providerName: paymentSettingsBeforePaystack.provider_name,
      businessNumber: paymentSettingsBeforePaystack.business_number,
      accountNumber: paymentSettingsBeforePaystack.account_number,
      instructions: paymentSettingsBeforePaystack.instructions,
      enabled: Boolean(paymentSettingsBeforePaystack.enabled),
      internationalInstructions: paymentSettingsBeforePaystack.international_instructions,
      internationalEnabled: Boolean(paymentSettingsBeforePaystack.international_enabled)
    })
  });
  assert.equal(restoreManualPayment.response.status, 200);

  const expiredHold = await request(`/api/events/${eventId}/reservations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ areaId: area.areaId, seatIds: [seats.data.seats[1].seatId] })
  });
  assert.equal(expiredHold.response.status, 201);
  app.db.prepare("UPDATE seat_reservations SET expires_at = ? WHERE hold_id = ?")
    .run(new Date(Date.now() - 1000).toISOString(), expiredHold.data.holdId);
  const expiredDetails = await request(`/api/reservations/${expiredHold.data.holdId}`, {
    headers: { "X-Reservation-Token": expiredHold.data.accessToken }
  });
  assert.equal(expiredDetails.response.status, 404);
  const releasedSeat = await request(`/api/events/${eventId}/reservations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ areaId: area.areaId, seatIds: [seats.data.seats[1].seatId] })
  });
  assert.equal(releasedSeat.response.status, 201);
  const unavailableSeat = await request(`/api/admin/seats/${seats.data.seats[2].seatId}`, {
    method: "PATCH",
    headers: adminHeaders,
    body: JSON.stringify({ blocked: true })
  });
  assert.equal(unavailableSeat.response.status, 200);
  const finalCounts = await request(`/api/events/${eventId}/areas/${area.areaId}/seats`);
  assert.equal(finalCounts.data.counts.sold, 1);
  assert.equal(finalCounts.data.counts.reserved, 1);
  assert.equal(finalCounts.data.counts.unavailable, 1);
  assert.equal(finalCounts.data.counts.available, 1);
  const unavailableBooking = await request(`/api/events/${eventId}/reservations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ areaId: area.areaId, seatIds: [seats.data.seats[2].seatId] })
  });
  assert.equal(unavailableBooking.response.status, 409);

  const upload = await request(`/api/admin/areas/${area.areaId}/photo`, {
    method: "POST",
    headers: { ...adminHeaders, "Content-Type": "image/png" },
    body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jKd8AAAAASUVORK5CYII=", "base64")
  });
  assert.equal(upload.response.status, 200);
  const photo = await fetch(`${baseUrl}${upload.data.photoUrl}`);
  assert.equal(photo.status, 200);
  const replacementUpload = await request(`/api/admin/areas/${area.areaId}/photo`, {
    method: "POST",
    headers: { ...adminHeaders, "Content-Type": "image/png" },
    body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jKd8AAAAASUVORK5CYII=", "base64")
  });
  assert.equal(replacementUpload.response.status, 200);
  assert.notEqual(replacementUpload.data.photoUrl, upload.data.photoUrl);
  assert.equal((await fetch(`${baseUrl}${upload.data.photoUrl}`)).status, 200);
  const photoLibrary = await request("/api/admin/photos", { headers: adminHeaders });
  assert.equal(photoLibrary.response.status, 200);
  assert(photoLibrary.data.includes(upload.data.photoUrl));
  assert(photoLibrary.data.includes(replacementUpload.data.photoUrl));
  const uploadTooLarge = await request("/api/admin/photos", {
    method: "POST",
    headers: { ...adminHeaders, "Content-Type": "image/jpeg" },
    body: Buffer.alloc(5 * 1024 * 1024 + 1)
  });
  assert.equal(uploadTooLarge.response.status, 413);

  const staffEvents = await request("/api/admin/events", { headers: staffHeaders });
  assert.equal(staffEvents.response.status, 403);
});
