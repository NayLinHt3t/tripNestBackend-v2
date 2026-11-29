#!/usr/bin/env node
/**
 * TripNest end-to-end API test.
 *
 * Talks to a RUNNING server over HTTP, so it exercises the real database in
 * your .env (Supabase), including connection problems.
 *
 *   Terminal 1:  npm run dev
 *   Terminal 2:  node scripts/e2e-test.mjs
 *
 * Settings (environment variables, or lines in your .env file):
 *   E2E_ADMIN_PASSWORD  required: password of the admin account
 *   E2E_ADMIN_EMAIL     default admin@tripnest.local
 *   BASE_URL            default http://localhost:3000  (or your Render URL)
 *
 * Every run creates its own test users (…@e2e.tripnest.test) and test events.
 * To remove ALL data created by E2E runs from the database:
 *   node scripts/e2e-test.mjs --cleanup         (shows what would be deleted)
 *   node scripts/e2e-test.mjs --cleanup --yes   (deletes it)
 *
 * Note: the auth routes allow 3 sign-ups and 5 logins per minute, so wait
 * about a minute between runs.
 */

import dotenv from "dotenv";

dotenv.config({ quiet: true });

const BASE = (process.env.BASE_URL || "http://localhost:3000").replace(/\/$/, "");
// Kept out of the code so the admin password never ends up in git
const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL || "admin@tripnest.local";
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD;
const TEST_DOMAIN = "e2e.tripnest.test";
const RUN = Date.now().toString(36);
const TAG = `E2E-${RUN}`;
const PASSWORD = "Passw0rd!e2e";
const SLOW_MS = 3000;

const C = process.stdout.isTTY
  ? { g: "\x1b[32m", r: "\x1b[31m", y: "\x1b[33m", m: "\x1b[35m", b: "\x1b[1m", d: "\x1b[2m", x: "\x1b[0m" }
  : { g: "", r: "", y: "", m: "", b: "", d: "", x: "" };

const results = [];
const timings = [];
let currentSection = "";

class Abort extends Error {}

// ---------------------------------------------------------------- helpers

function short(data) {
  if (data === null || data === undefined) return "(empty body)";
  const s = typeof data === "string" ? data : JSON.stringify(data);
  return s.length > 220 ? s.slice(0, 220) + "…" : s;
}

async function api(method, path, { token, body, timeoutMs = 20000 } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const t0 = Date.now();
  try {
    const res = await fetch(BASE + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text.slice(0, 300);
    }
    const ms = Date.now() - t0;
    timings.push({ label: `${method} ${path}`, ms });
    return { status: res.status, data, ms };
  } catch (err) {
    const ms = Date.now() - t0;
    const msg =
      err.name === "TimeoutError"
        ? `no response after ${timeoutMs / 1000}s`
        : err.cause?.code === "ECONNREFUSED"
          ? `cannot connect to ${BASE} (is the server running?)`
          : err.message;
    return { status: 0, data: { error: msg }, ms };
  }
}

function section(title) {
  currentSection = title;
  console.log(`\n${C.b}${title}${C.x}`);
}

function record(type, name, detail) {
  results.push({ section: currentSection, type, name, detail });
  const color = { PASS: C.g, FAIL: C.r, BUG: C.m, WARN: C.y, INFO: C.d }[type];
  console.log(`  ${color}${type.padEnd(4)}${C.x} ${name}${detail ? `${C.d} — ${detail}${C.x}` : ""}`);
}

/**
 * Run one request and check it.
 *  expect  - allowed HTTP status code(s)
 *  verify  - optional (data) => string | undefined; a string means "problem"
 *  onFail  - "FAIL" (default, something broke) or "BUG" (request worked but a
 *            business rule was not enforced)
 *  must    - stop the whole run if this step does not pass
 */
async function step(name, method, path, opts = {}) {
  const { token, body, expect = 200, verify, onFail = "FAIL", must = false, bugText } = opts;
  const res = await api(method, path, { token, body });
  const allowed = [].concat(expect);
  let problem = null;

  if (!allowed.includes(res.status)) {
    problem = `expected ${allowed.join(" or ")}, got ${res.status || "no response"}: ${short(res.data)}`;
    if (res.status === 500) problem += "  ← server error, check the server terminal for the stack trace";
    if (res.status === 429) problem += "  ← rate limited, wait a minute and run again";
  } else if (verify) {
    try {
      const v = verify(res.data);
      if (typeof v === "string") problem = v;
    } catch (e) {
      problem = `unexpected response shape (${e.message}): ${short(res.data)}`;
    }
  }

  if (problem) {
    record(onFail, name, bugText ? `${bugText} [${problem}]` : problem);
    if (must) throw new Abort(`Stopped: "${name}" is needed for the remaining steps.`);
  } else {
    record("PASS", name, `${res.status}, ${res.ms}ms`);
  }
  if (res.ms > SLOW_MS && res.status !== 0) {
    record("WARN", `${name} was slow`, `${res.ms}ms`);
  }
  return res;
}

const days = (n) => new Date(Date.now() + n * 86400000).toISOString();
const byId = (list, id) => (Array.isArray(list) ? list.find((x) => x.id === id) : undefined);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- main flow

async function run() {
  console.log(`${C.b}TripNest E2E test${C.x}  server: ${BASE}  run: ${TAG}`);

  const A = { name: `E2E Attendee A ${RUN}`, email: `a-${RUN}@${TEST_DOMAIN}` };
  const B = { name: `E2E Attendee B ${RUN}`, email: `b-${RUN}@${TEST_DOMAIN}` };
  const O = { name: `E2E Organizer ${RUN}`, email: `o-${RUN}@${TEST_DOMAIN}` };
  const admin = {};
  const ev = {};
  // Confirmed bookings we expect on the organizer's events: id -> totalPrice
  const confirmed = new Map();

  // ------------------------------------------------------------ 1
  section("1. Server and database connection");
  await step("Server is up (GET /)", "GET", "/", { must: true });
  await step("Database reachable (GET /api/events)", "GET", "/api/events?limit=1", {
    must: true,
    bugText: "the API cannot read from the database",
  });

  // ------------------------------------------------------------ 2
  section("2. Sign-up and login");
  for (const u of [A, O, B]) {
    const r = await step(`Register ${u.name}`, "POST", "/api/auth/register", {
      body: { email: u.email, password: PASSWORD, name: u.name },
      expect: 201,
      must: true,
      verify: (d) => (!d.token || !d.userId ? "missing token or userId" : undefined),
    });
    u.token = r.data.token;
    u.id = r.data.userId;
  }
  // (No duplicate-email check here: /register allows only 3 requests per minute.)
  const al =await step("Admin login", "POST", "/api/auth/login", {
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    must: true,
    bugText: "admin account missing? run: npx tsx scripts/seed-admin.ts",
    verify: (d) => (!d.roles?.includes("ADMIN") ? `roles are ${JSON.stringify(d.roles)}, no ADMIN` : undefined),
  });
  admin.token = al.data.token;
  admin.id = al.data.userId;
  await step("Wrong password is rejected", "POST", "/api/auth/login", {
    body: { email: A.email, password: "wrong-password" },
    expect: 401,
  });
  await step("Protected route needs a token", "GET", "/api/bookings/me", { expect: 401 });

  // ------------------------------------------------------------ 3
  section("3. Organizer application and approval");
  const op = await step("Organizer submits profile", "POST", "/api/organizers", {
    token: O.token,
    body: { organizationName: `E2E Org ${RUN}`, contactNumber: "0812345678", address: "Chiang Rai, Thailand" },
    expect: 201,
    must: true,
    verify: (d) => (d.status !== "PENDING" ? `status is ${d.status}, expected PENDING` : undefined),
  });
  O.orgId = op.data.id;
  await step("Unapproved organizer cannot create events", "POST", "/api/events", {
    token: O.token,
    body: { title: `${TAG} too early`, description: "x", date: days(30), location: "Chiang Rai", capacity: 5, price: 10 },
    expect: [400, 403],
  });
  await step("Admin sees the application in pending list", "GET", "/api/organizers/admin/pending", {
    token: admin.token,
    verify: (d) => (!byId(d, O.orgId) ? "test organizer not in pending list" : undefined),
  });
  await step("Admin approves organizer", "POST", `/api/admin/organizers/${O.orgId}/approve`, {
    token: admin.token,
    must: true,
  });
  const ol = await step("Organizer logs in again and gets ORGANIZER role", "POST", "/api/auth/login", {
    body: { email: O.email, password: PASSWORD },
    must: true,
    verify: (d) => (!d.roles?.includes("ORGANIZER") ? `roles are ${JSON.stringify(d.roles)}` : undefined),
  });
  O.token = ol.data.token;
  await step("Organizer profile shows APPROVED", "GET", "/api/organizers/me", {
    token: O.token,
    verify: (d) => (d.status !== "APPROVED" ? `status is ${d.status}` : undefined),
  });

  // ------------------------------------------------------------ 4
  section("4. Event creation and approval");
  const newEvent = (title, extra = {}) => ({
    title: `${TAG} ${title}`,
    description: `Automated end-to-end test event (${TAG}). Live jazz and food.`,
    date: days(30),
    location: "Chiang Rai, Thailand",
    ...extra,
  });
  const m = await step("Create MANUAL event (capacity 3, ฿250)", "POST", "/api/events", {
    token: O.token,
    body: newEvent("Manual Jazz Night", { capacity: 3, price: 250, bookingType: "MANUAL" }),
    expect: 201,
    must: true,
    verify: (d) =>
      d.status !== "PENDING"
        ? `status is ${d.status}, expected PENDING`
        : d.bookingType !== "MANUAL"
          ? `bookingType is ${d.bookingType}`
          : undefined,
  });
  ev.manual = m.data;
  const i = await step("Create INSTANT event (capacity 2, ฿100)", "POST", "/api/events", {
    token: O.token,
    body: newEvent("Instant Market Tour", { capacity: 2, price: 100, bookingType: "INSTANT" }),
    expect: 201,
    must: true,
    verify: (d) => (d.bookingType !== "INSTANT" ? `bookingType is ${d.bookingType}` : undefined),
  });
  ev.instant = i.data;
  const dp = await step("Create free event to delete later (price 0)", "POST", "/api/events", {
    token: O.token,
    body: newEvent("Delete Me", { capacity: 10, price: 0 }),
    expect: 201,
  });
  ev.deleteMe = dp.data;

  await step("Past date is rejected", "POST", "/api/events", {
    token: O.token,
    body: newEvent("Past", { date: days(-1), capacity: 5, price: 10 }),
    expect: 400,
  });
  await step("Negative price is rejected", "POST", "/api/events", {
    token: O.token,
    body: newEvent("Negative", { capacity: 5, price: -5 }),
    expect: 400,
  });
  await step("Invalid mood is rejected", "POST", "/api/events", {
    token: O.token,
    body: newEvent("Bad mood", { capacity: 5, price: 10, mood: "NOT_A_MOOD" }),
    expect: 400,
  });
  await step("Invalid bookingType is rejected with 400", "POST", "/api/events", {
    token: O.token,
    body: newEvent("Bad type", { capacity: 5, price: 10, bookingType: "SOMETIMES" }),
    expect: 400,
    onFail: "BUG",
    bugText: "bookingType is not validated",
  });
  await step("Attendee cannot create events", "POST", "/api/events", {
    token: A.token,
    body: newEvent("Attendee", { capacity: 5, price: 10 }),
    expect: 403,
  });
  await step("Pending event is hidden from public", "GET", `/api/events/${ev.manual.id}`, { expect: 404 });
  await step("Pending event cannot be booked", "POST", "/api/bookings", {
    token: A.token,
    body: { eventId: ev.manual.id, ticketCounts: 1 },
    expect: 400,
  });
  await step("Organizer sees own events (GET /api/events/mine)", "GET", "/api/events/mine", {
    token: O.token,
    verify: (d) =>
      [ev.manual, ev.instant, ev.deleteMe].filter(Boolean).every((e) => byId(d, e.id))
        ? undefined
        : "not all test events listed",
  });
  await step("Admin approves MANUAL event", "POST", `/api/admin/events/${ev.manual.id}/approve`, {
    token: admin.token,
    must: true,
  });
  await step("Admin approves INSTANT event", "POST", `/api/admin/events/${ev.instant.id}/approve`, {
    token: admin.token,
    must: true,
  });
  await step("Approved event is public", "GET", `/api/events/${ev.manual.id}`, {
    verify: (d) => (d.status !== "CONFIRMED" ? `status is ${d.status}` : undefined),
  });
  await step("Search finds the events", "GET", `/api/events/search?keyword=${encodeURIComponent(TAG)}`, {
    verify: (d) => (!byId(d, ev.manual.id) || !byId(d, ev.instant.id) ? "test events not in search results" : undefined),
  });
  await step("Upcoming events list", "GET", "/api/events/upcoming?limit=5");
  await step("Ticket availability list", "GET", "/api/events/tickets/availability");
  await step("Organizer edits own event", "PATCH", `/api/events/${ev.manual.id}`, {
    token: O.token,
    body: { description: `Updated by ${TAG}. Live jazz, food and drinks.` },
    verify: (d) => (!d.description?.startsWith("Updated by") ? "description not updated" : undefined),
  });
  await step("Attendee cannot edit the event", "PATCH", `/api/events/${ev.manual.id}`, {
    token: A.token,
    body: { title: "hacked" },
    expect: 403,
  });

  // ------------------------------------------------------------ 5
  section("5. Booking a MANUAL event (organizer confirms)");
  const b1 = await step("A books 2 tickets → PENDING, ฿500", "POST", "/api/bookings", {
    token: A.token,
    body: { eventId: ev.manual.id, ticketCounts: 2 },
    expect: 201,
    must: true,
    verify: (d) =>
      d.booking?.status !== "PENDING"
        ? `status is ${d.booking?.status}`
        : d.booking?.totalPrice !== 500
          ? `totalPrice is ${d.booking?.totalPrice}`
          : undefined,
  });
  const A1 = b1.data.booking;
  await step("B cannot book 2 more (only 1 left)", "POST", "/api/bookings", {
    token: B.token,
    body: { eventId: ev.manual.id, ticketCounts: 2 },
    expect: 400,
    onFail: "BUG",
    bugText: "capacity not enforced",
  });
  const up = await step("A changes own pending booking 2 → 3 tickets", "PATCH", `/api/bookings/${A1.id}`, {
    token: A.token,
    body: { ticketCounts: 3 },
    onFail: "BUG",
    bugText: "a PENDING booking's own tickets are counted twice in updateBooking, so a valid change is refused",
  });
  let a1Total = 500;
  if (up.status === 200) a1Total = up.data.totalPrice ?? 750;
  await step("B cannot view A's booking", "GET", `/api/bookings/${A1.id}`, { token: B.token, expect: 403 });
  await step("Attendee cannot confirm a booking", "PATCH", `/api/bookings/${A1.id}/confirm`, {
    token: A.token,
    expect: 403,
  });
  await step("Organizer sees the booking", "GET", "/api/bookings/organizer", {
    token: O.token,
    verify: (d) => (!byId(d, A1.id) ? "booking not in organizer list" : undefined),
  });
  const c1 = await step("Organizer confirms the booking", "PATCH", `/api/bookings/${A1.id}/confirm`, {
    token: O.token,
    must: true,
    verify: (d) => (d.status !== "CONFIRMED" ? `status is ${d.status}` : undefined),
  });
  confirmed.set(A1.id, c1.data.totalPrice ?? a1Total);
  await step("A sees booking as CONFIRMED", "GET", "/api/bookings/me", {
    token: A.token,
    verify: (d) => (byId(d, A1.id)?.status !== "CONFIRMED" ? "not CONFIRMED in A's list" : undefined),
  });

  // ------------------------------------------------------------ 6
  section("6. Booking an INSTANT event, cancelling, capacity");
  const b2 = await step("B books 1 ticket → CONFIRMED immediately", "POST", "/api/bookings", {
    token: B.token,
    body: { eventId: ev.instant.id, ticketCounts: 1 },
    expect: 201,
    must: true,
    verify: (d) => (d.booking?.status !== "CONFIRMED" ? `status is ${d.booking?.status}` : undefined),
  });
  const B1 = b2.data.booking;
  const instantRoomId = b2.data.chatRoomId;
  await step("A cannot book 2 (only 1 left)", "POST", "/api/bookings", {
    token: A.token,
    body: { eventId: ev.instant.id, ticketCounts: 2 },
    expect: 400,
    onFail: "BUG",
    bugText: "capacity not enforced",
  });
  await step("B cancels own booking", "PATCH", `/api/bookings/${B1.id}/cancel`, {
    token: B.token,
    verify: (d) => (d.status !== "CANCELLED" ? `status is ${d.status}` : undefined),
  });
  const b3 = await step("A books 2 now that seats are free", "POST", "/api/bookings", {
    token: A.token,
    body: { eventId: ev.instant.id, ticketCounts: 2 },
    expect: 201,
    verify: (d) => (d.booking?.status !== "CONFIRMED" ? `status is ${d.booking?.status}` : undefined),
  });
  if (b3.status === 201) confirmed.set(b3.data.booking.id, b3.data.booking.totalPrice ?? 200);
  if (instantRoomId) {
    await step("B lost chat access after cancelling", "GET", `/api/chat/rooms/${instantRoomId}/messages`, {
      token: B.token,
      expect: 403,
      onFail: "BUG",
      bugText: "cancelling a booking does not remove the user from the event chat",
    });
  }
  const rc = await step("Cancelled booking cannot be re-confirmed", "PATCH", `/api/bookings/${B1.id}/confirm`, {
    token: O.token,
    expect: 400,
    onFail: "BUG",
    bugText: "confirmBooking has no status or capacity check, so a CANCELLED booking can be confirmed again",
  });
  if (rc.status === 200 && rc.data?.status === "CONFIRMED") confirmed.set(B1.id, rc.data.totalPrice ?? 100);
  // Count confirmed tickets from the organizer's booking list. (The
  // availability endpoint drops bookedTickets for fully booked events.)
  await step("INSTANT event is not overbooked", "GET", "/api/bookings/organizer?status=CONFIRMED", {
    token: O.token,
    onFail: "BUG",
    bugText: "event has more confirmed tickets than capacity",
    verify: (d) => {
      const tickets = d
        .filter((b) => b.event?.id === ev.instant.id)
        .reduce((sum, b) => sum + b.ticketCounts, 0);
      return tickets > ev.instant.capacity
        ? `${tickets} tickets confirmed, capacity ${ev.instant.capacity}`
        : undefined;
    },
  });

  // ------------------------------------------------------------ 7
  section("7. Event chat");
  await step("A's chat rooms include the MANUAL event", "GET", "/api/chat/rooms", {
    token: A.token,
    verify: (d) => (!d.rooms?.some((r) => r.eventId === ev.manual.id) ? "no room for the manual event" : undefined),
  });
  const j = await step("A joins the MANUAL event chat", "POST", `/api/chat/events/${ev.manual.id}/join`, {
    token: A.token,
    must: true,
  });
  const roomId = j.data.room.id;
  const msg = `Hello from ${TAG}`;
  await step("A sends a message", "POST", `/api/chat/rooms/${roomId}/messages`, {
    token: A.token,
    body: { content: msg },
    expect: 201,
  });
  await step("Organizer reads the message", "GET", `/api/chat/rooms/${roomId}/messages`, {
    token: O.token,
    verify: (d) => (!d.messages?.some((x) => x.content === msg) ? "message not found" : undefined),
  });
  await step("Organizer replies", "POST", `/api/chat/rooms/${roomId}/messages`, {
    token: O.token,
    body: { content: `Organizer reply ${TAG}` },
    expect: 201,
  });
  await step("Members list has A and organizer", "GET", `/api/chat/rooms/${roomId}/members`, {
    token: A.token,
    verify: (d) => {
      const ids = (d.members ?? []).map((x) => x.userId);
      return ids.includes(A.id) && ids.includes(O.id) ? undefined : "A or organizer missing";
    },
  });
  await step("B (no booking) cannot read the chat", "GET", `/api/chat/rooms/${roomId}/messages`, {
    token: B.token,
    expect: 403,
  });
  await step("B (no booking) cannot join the chat", "POST", `/api/chat/events/${ev.manual.id}/join`, {
    token: B.token,
    expect: 403,
  });

  // ------------------------------------------------------------ 8
  section("8. Reviews and sentiment");
  await step("B (no booking) cannot review", "POST", "/api/reviews", {
    token: B.token,
    body: { eventId: ev.manual.id, rating: 4, comment: "Nice" },
    expect: 403,
  });
  const rv = await step("A reviews the MANUAL event (5 stars)", "POST", "/api/reviews", {
    token: A.token,
    body: { eventId: ev.manual.id, rating: 5, comment: "Amazing night! Great music and very friendly staff." },
    expect: 201,
  });
  const reviewId = rv.data?.id;
  await step("Second review on same event is rejected", "POST", "/api/reviews", {
    token: A.token,
    body: { eventId: ev.manual.id, rating: 4, comment: "again" },
    expect: 409,
  });
  await step("Rating 6 is rejected", "POST", "/api/reviews", {
    token: A.token,
    body: { eventId: ev.instant.id, rating: 6, comment: "too high" },
    expect: 400,
  });
  await step("Review without rating returns 400", "POST", "/api/reviews", {
    token: A.token,
    body: { eventId: ev.instant.id, comment: "no rating" },
    expect: 400,
    onFail: "BUG",
    bugText: "missing rating passes validation (undefined < 1 is false)",
  });
  await step("Public sees the review", "GET", `/api/reviews/event/${ev.manual.id}`, {
    verify: (d) => (reviewId && !byId(d, reviewId) ? "review not listed" : undefined),
  });
  await step("Average rating is 5", "GET", `/api/reviews/event/${ev.manual.id}/rating`, {
    verify: (d) => (Number(d.averageRating) !== 5 ? `averageRating is ${d.averageRating}` : undefined),
  });

  if (reviewId) {
    // The sentiment worker polls every 5s and calls AI_API.
    let analyzed = false;
    let last;
    for (let t = 0; t < 10 && !analyzed; t++) {
      await sleep(3000);
      last = await api("GET", `/api/sentiment/organizer/events/${ev.manual.id}/summary`, { token: O.token });
      analyzed = last.status === 200 && last.data?.analyzedCount >= 1;
      if (last.status !== 200) break;
    }
    if (analyzed) record("PASS", "Sentiment worker analyzed the review", short(last.data));
    else if (last?.status !== 200) record("FAIL", "Sentiment summary", `got ${last?.status}: ${short(last?.data)}`);
    else
      record(
        "WARN",
        "Review not analyzed within 30s",
        "the worker needs the AI_API service from .env to be running; check the server terminal for 'Custom AI API error'",
      );
    await step("Organizer gets per-review sentiments", "GET", `/api/sentiment/organizer/events/${ev.manual.id}/reviews`, {
      token: O.token,
    });
  }

  // ------------------------------------------------------------ 9
  section("9. Organizer dashboard");
  const expectedRevenue = [...confirmed.values()].reduce((s, v) => s + v, 0);
  await step(`Dashboard summary (expect revenue ฿${expectedRevenue})`, "GET", "/api/dashboard/summary", {
    token: O.token,
    verify: (d) =>
      d.totalRevenue !== expectedRevenue
        ? `totalRevenue ${d.totalRevenue}, expected ${expectedRevenue}`
        : d.totalBookings !== confirmed.size
          ? `totalBookings ${d.totalBookings}, expected ${confirmed.size}`
          : undefined,
  });
  await step("Revenue totals", "GET", "/api/dashboard/revenue", {
    token: O.token,
    verify: (d) => (d.totalRevenue !== expectedRevenue ? `totalRevenue ${d.totalRevenue}` : undefined),
  });
  await step("Revenue per event", "GET", "/api/dashboard/events", { token: O.token });
  await step("Attendee has no organizer dashboard", "GET", "/api/dashboard/summary", {
    token: A.token,
    expect: [400, 403],
  });

  // ------------------------------------------------------------ 10
  section("10. Admin panel");
  await step("Admin dashboard stats", "GET", "/api/admin/dashboard/stats", { token: admin.token });
  await step("Admin user list", "GET", "/api/admin/users?limit=100", { token: admin.token });
  await step("Admin event detail", "GET", `/api/admin/events/${ev.manual.id}/detail`, { token: admin.token });
  await step("Admin organizer detail", "GET", `/api/admin/organizers/${O.orgId}/detail`, { token: admin.token });
  await step("Moderation log", "GET", "/api/admin/logs/moderation?limit=20", { token: admin.token });
  await step("Attendee cannot open admin panel", "GET", "/api/admin/dashboard/stats", {
    token: A.token,
    expect: 403,
  });
  await step("Admin bans B", "POST", `/api/admin/users/${B.id}/ban`, {
    token: admin.token,
    body: { reason: `E2E test ${TAG}` },
  });
  await step("Banned B cannot log in", "POST", "/api/auth/login", {
    body: { email: B.email, password: PASSWORD },
    expect: 403,
  });
  await step("Banned B's old token stops working", "GET", "/api/bookings/me", {
    token: B.token,
    expect: [401, 403],
    onFail: "BUG",
    bugText: "ban only blocks login; existing tokens keep working for up to 7 days",
  });
  await step("Admin unbans B", "POST", `/api/admin/users/${B.id}/unban`, { token: admin.token });

  // ------------------------------------------------------------ 11
  section("11. Access control on organizer profiles");
  await step("Attendee cannot edit someone else's organizer profile", "PATCH", `/api/organizers/${O.orgId}`, {
    token: A.token,
    body: { organizationName: `E2E Org ${RUN}` }, // same value, so nothing changes
    expect: 403,
    onFail: "BUG",
    bugText: "PATCH /api/organizers/:id has no owner/admin check",
  });

  // ------------------------------------------------------------ 12
  section("12. Delete and cancel events");
  if (ev.deleteMe) {
    await step("Organizer deletes the free event", "DELETE", `/api/events/${ev.deleteMe.id}`, { token: O.token });
    await step("Deleted event is really gone", "GET", "/api/events/mine", {
      token: O.token,
      onFail: "BUG",
      bugText: "DELETE returns success but the row is still there (its chat room blocks the delete and the error is swallowed)",
      verify: (d) => (byId(d, ev.deleteMe.id) ? "event still exists" : undefined),
    });
  }
  await step("Admin cancels MANUAL event", "POST", `/api/admin/events/${ev.manual.id}/cancel`, {
    token: admin.token,
    body: { reason: `E2E cleanup ${TAG}` },
  });
  await step("Admin cancels INSTANT event", "POST", `/api/admin/events/${ev.instant.id}/cancel`, {
    token: admin.token,
    body: { reason: `E2E cleanup ${TAG}` },
  });
  await step("Cancelled event is hidden from public", "GET", `/api/events/${ev.manual.id}`, { expect: 404 });
  await step("Cancelled event cannot be booked", "POST", "/api/bookings", {
    token: B.token,
    body: { eventId: ev.instant.id, ticketCounts: 1 },
    expect: 400,
  });

  // ------------------------------------------------------------ 13
  section("13. Logout");
  await step("A logs out", "POST", "/api/auth/logout", { token: A.token });
  await step("A's token no longer works", "GET", "/api/bookings/me", { token: A.token, expect: 401 });
}

// ---------------------------------------------------------------- summary

function summary(abortMessage) {
  const count = (t) => results.filter((r) => r.type === t).length;
  console.log(`\n${C.b}Summary${C.x}  (run ${TAG}, server ${BASE})`);
  console.log(
    `  ${C.g}${count("PASS")} passed${C.x}, ${C.r}${count("FAIL")} failed${C.x}, ` +
      `${C.m}${count("BUG")} business-rule bugs${C.x}, ${C.y}${count("WARN")} warnings${C.x}`,
  );
  if (abortMessage) console.log(`  ${C.r}${abortMessage}${C.x}`);
  for (const type of ["FAIL", "BUG", "WARN"]) {
    const list = results.filter((r) => r.type === type);
    if (!list.length) continue;
    console.log(`\n  ${type}:`);
    for (const r of list) console.log(`   - [${r.section}] ${r.name}: ${r.detail}`);
  }
  if (timings.length) {
    const sorted = [...timings].sort((a, b) => b.ms - a.ms);
    const avg = Math.round(timings.reduce((s, t) => s + t.ms, 0) / timings.length);
    console.log(`\n  Requests: ${timings.length}, average ${avg}ms, slowest ${sorted[0].ms}ms (${sorted[0].label})`);
  }
  console.log(`\n  Test accounts use @${TEST_DOMAIN}. Remove test data with: node scripts/e2e-test.mjs --cleanup`);
}

// ---------------------------------------------------------------- cleanup

async function cleanup(confirm) {
  const { default: pg } = await import("pg");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set (.env)");
  const client = new pg.Client({
    connectionString: url,
    ssl: url.includes("sslmode=require") ? { rejectUnauthorized: false } : undefined,
  });
  await client.connect();
  const q = async (sql, params) => (await client.query(sql, params)).rows;

  const pattern = `%@${TEST_DOMAIN}`;
  const users = (await q(`SELECT id FROM "User" WHERE email LIKE $1`, [pattern])).map((r) => r.id);
  const orgs = users.length
    ? (await q(`SELECT id FROM "OrganizerProfile" WHERE "userId" = ANY($1)`, [users])).map((r) => r.id)
    : [];
  const events = orgs.length
    ? (await q(`SELECT id FROM "Event" WHERE "organizerId" = ANY($1)`, [orgs])).map((r) => r.id)
    : [];
  const reviews = (
    await q(`SELECT id FROM "Review" WHERE "userId" = ANY($1) OR "eventId" = ANY($2)`, [users, events])
  ).map((r) => r.id);
  const rooms = (await q(`SELECT id FROM "ChatRoom" WHERE "eventId" = ANY($1)`, [events])).map((r) => r.id);

  console.log(
    `E2E data found: ${users.length} users, ${orgs.length} organizer profiles, ${events.length} events, ` +
      `${reviews.length} reviews, ${rooms.length} chat rooms (plus their bookings, messages, logs).`,
  );
  if (!users.length) {
    await client.end();
    return;
  }
  if (!confirm) {
    console.log("Nothing deleted. Run again with --cleanup --yes to delete it permanently.");
    await client.end();
    return;
  }

  const entityIds = [...users, ...orgs, ...events, ...reviews];
  const steps = [
    [`DELETE FROM "SentimentResult" WHERE "reviewId" = ANY($1)`, [reviews]],
    [`DELETE FROM "SentimentJob" WHERE "reviewId" = ANY($1)`, [reviews]],
    [`DELETE FROM "Review" WHERE id = ANY($1)`, [reviews]],
    [`DELETE FROM "ChatMessage" WHERE "chatRoomId" = ANY($1) OR "senderId" = ANY($2)`, [rooms, users]],
    [`DELETE FROM "ChatMember" WHERE "chatRoomId" = ANY($1) OR "userId" = ANY($2)`, [rooms, users]],
    [`DELETE FROM "ChatRoom" WHERE id = ANY($1)`, [rooms]],
    [`DELETE FROM "Booking" WHERE "eventId" = ANY($1) OR "userId" = ANY($2)`, [events, users]],
    [`DELETE FROM "EventImages" WHERE "eventId" = ANY($1)`, [events]],
    [`DELETE FROM "Event" WHERE id = ANY($1)`, [events]],
    [`DELETE FROM "ModerationLog" WHERE "entityId" = ANY($1)`, [entityIds]],
    [`DELETE FROM "UserMoodPreference" WHERE "userId" = ANY($1)`, [users]],
    [`DELETE FROM "UserProfile" WHERE "userId" = ANY($1)`, [users]],
    [`DELETE FROM "PasswordResetToken" WHERE email LIKE $1`, [pattern]],
    [`DELETE FROM "OrganizerProfile" WHERE id = ANY($1)`, [orgs]],
    [`DELETE FROM "UserRole" WHERE "userId" = ANY($1)`, [users]],
    [`DELETE FROM "User" WHERE id = ANY($1)`, [users]],
  ];
  try {
    await client.query("BEGIN");
    for (const [sql, params] of steps) {
      const r = await client.query(sql, params);
      const table = sql.match(/FROM "(\w+)"/)[1];
      if (r.rowCount) console.log(`  deleted ${r.rowCount} from ${table}`);
    }
    await client.query("COMMIT");
    console.log("E2E test data deleted.");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    await client.end();
  }
}

// ---------------------------------------------------------------- entry

const args = process.argv.slice(2);
if (args.includes("--cleanup")) {
  cleanup(args.includes("--yes")).catch((e) => {
    console.error("Cleanup failed:", e.message);
    process.exit(1);
  });
} else if (!ADMIN_PASSWORD) {
  console.error(
    "Set the admin password first, e.g. add this line to .env:\n  E2E_ADMIN_PASSWORD=your-admin-password",
  );
  process.exitCode = 1;
} else {
  const started = Date.now();
  run()
    .then(() => summary())
    .catch((e) => {
      if (!(e instanceof Abort)) record("FAIL", "Test script crashed", e.stack || e.message);
      summary(e instanceof Abort ? e.message : undefined);
    })
    .finally(() => {
      console.log(`  Finished in ${((Date.now() - started) / 1000).toFixed(1)}s`);
      process.exitCode = results.some((r) => r.type === "FAIL") ? 1 : 0;
    });
}
