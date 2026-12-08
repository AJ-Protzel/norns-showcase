// Checks for the mail watch that need no Google account and no network:
// node sweeps/mail-watch.test.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { b64u, unb64u, encrypt, generateVapid, vapidAuth } from "./webpush.ts";

const require = createRequire(import.meta.url);
const gs = require("./mail-watch.js");
const enc = new TextEncoder();
let passed = 0;
async function check(name, fn) { await fn(); passed++; console.log("ok   " + name); }

// ---- Web Push: RFC 8291 section 5, byte for byte ----
await check("encrypt matches RFC 8291's example", async () => {
  const body = await encrypt(
    enc.encode("When I grow up, I want to be a watermelon"),
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    "BTBZMqHH6r4Tts7J_aSIgg",
    {
      asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
      asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
      salt: "DGv6ra1nlYgDCS1FRnbzlw",
    });
  assert.equal(b64u(body),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
});

// ---- Web Push: a browser's side decrypts what a random key sends ----
async function hkdf(salt, ikm, info, n) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, n * 8));
}
await check("a fresh message decrypts on the receiving side", async () => {
  const ua = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const uaPub = new Uint8Array(await crypto.subtle.exportKey("raw", ua.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const msg = JSON.stringify({ title: "Needs you", badge: 3 });
  const body = await encrypt(enc.encode(msg), b64u(uaPub), b64u(auth));
  const salt = body.slice(0, 16), idlen = body[20], asPub = body.slice(21, 21 + idlen);
  const asKey = await crypto.subtle.importKey("raw", asPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asKey }, ua.privateKey, 256));
  const info = new Uint8Array([...enc.encode("WebPush: info\0"), ...uaPub, ...asPub]);
  const ikm = await hkdf(auth, shared, info, 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, body.slice(21 + idlen)));
  assert.equal(plain[plain.length - 1], 2);
  assert.equal(new TextDecoder().decode(plain.slice(0, -1)), msg);
});

await check("the VAPID token verifies with its public key", async () => {
  const v = await generateVapid();
  assert.equal(unb64u(v.publicKey).length, 65);
  const h = await vapidAuth("https://web.push.apple.com/abc", v.publicKey, v.privateKey, "https://your-app.pages.dev");
  const [, t, k] = h.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(k, v.publicKey);
  const [head, body, sig] = t.split(".");
  const claims = JSON.parse(new TextDecoder().decode(unb64u(body)));
  assert.equal(claims.aud, "https://web.push.apple.com");
  const pub = await crypto.subtle.importKey("raw", unb64u(v.publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, unb64u(sig), enc.encode(head + "." + body)));
});

// ---- the Apps Script's rules, on mail like the real inbox ----
const cfg = {
  alert_domains: ["homes.example.com", "forms.example.com", "jobs.example.org"],
  self: ["alex@example.com", "alex.other@example.com"],
};
const m = (o) => Object.assign({ from: "", name: "", subject: "", text: "", listUnsub: false,
  precedence: "", primary: false, important: false }, o);
const cases = [
  ["Zillow agent message", m({ from: "a1b2c3@convo.homes.example.com", subject: "Re: Message from 100 Main St", listUnsub: true }), "urgent"],
  ["form to sign before a showing", m({ from: "no-reply@app.forms.example.com", subject: "Please sign before your showing today", listUnsub: true }), "urgent"],
  ["ShowMojo showing notice", m({ from: "showing@relay.homes.example.com", subject: "Your showing is confirmed" }), "urgent"],
  ["job portal message", m({ from: "donotreply@portal.jobs.example.org", subject: "Electronic Messages Received", text: "Your account has received a new electronic message" }), "urgent"],
  ["Sam forwarding an invoice", m({ from: "sam@example.com", subject: "Fwd: Payment due: Invoice #0005", primary: true, important: true }), "urgent"],
  ["planner asking a question", m({ from: "planner@example.com", subject: "Quick question about Saturday", primary: true, important: true }), "urgent"],
  ["card payment declined", m({ from: "alerts@bank.example.com", subject: "Your payment was declined", important: true }), "urgent"],
  ["vendor replying to his sent mail", m({ from: "Tent Rentals Co <info@tents.example.com>", subject: "Re: tent placement", text: "the structure won't span the porch", repliedToMine: true }), "urgent"],
  ["bulk mail in a thread he wrote in", m({ from: "news@shop.example.com", subject: "Re: order", listUnsub: true, repliedToMine: true }), null],
  ["no-reply robot in a thread he wrote in", m({ from: "noreply@rides.example.com", subject: "Re: your request", repliedToMine: true }), null],
  ["Zillow listing alert", m({ from: "listings@homes.example.com", subject: "3 new homes match your search", listUnsub: true }), null],
  ["newsletter with 'today'", m({ from: "news@shop.example.com", subject: "Today only: 40% off", listUnsub: true, primary: true }), null],
  ["Uber receipt", m({ from: "noreply@rides.example.com", subject: "Your Thursday evening trip with Uber" }), null],
  ["Microsoft sign-in notice", m({ from: "account-noreply@example.net", subject: "New sign-in to your account" }), null],
  ["bank scam-tips marketing", m({ from: "Bank of America <onlinebanking@bank.example.com>", subject: "Alex, do you know about these 4 scams?", text: "Want to see the online version of this email from Bank of America? Click here", primary: true, important: true }), null],
  ["bank marketing from a bare institution domain", m({ from: "offers@" + "fidelity.com" /* a public brokerage on the built-in list */, subject: "Alex, your rollover options today", primary: true, important: true }), null],
  ["bank payment problem still counts", m({ from: "alerts@bank.example.com", subject: "Your payment was declined", important: true }), "urgent"],
  ["his own sent mail", m({ from: "alex@example.com", subject: "Re: catering order today", primary: true, important: true }), null],
];
for (const [name, msg, want] of cases) {
  await check("rules: " + name, () => {
    const got = gs.classify(msg, cfg);
    assert.equal(got ? "urgent" : null, want, name + " -> " + JSON.stringify(got));
  });
}
await check("rules: the weak 'asks for something' guess is quiet", () => {
  const got = gs.classify(m({ from: "someone@example.org", subject: "Quick call tomorrow?", primary: true }), cfg);
  assert.match(got, /unconfirmed/);
});
await check("rules: sender address is read out of a display name", () => {
  assert.deepEqual(gs.address("Dan Costa <a1b2@convo.homes.example.com>"), { email: "a1b2@convo.homes.example.com", name: "Dan Costa" });
  assert.deepEqual(gs.address("plain@example.com"), { email: "plain@example.com", name: "" });
});
await check("sorting: live filing never trashes except tab junk; Junk stays in the inbox", () => {
  assert.deepEqual(gs.file_([
    { thread_id: "t1", label: "Trash" }, { thread_id: "t2", label: "Save" }, { thread_id: "t3", label: "Junk" },
    { thread_id: "t4", label: "Spam" }, { thread_id: "t5", label: "Inbox" }, { thread_id: "t6", label: "Coupons" },
    { thread_id: "t7", label: "People" },
  ]), [
    { id: null, thread: "t1", add: [], remove: [], trash: true },
    { id: null, thread: "t2", add: ["Save"], remove: ["INBOX"], trash: false },
    { id: null, thread: "t4", add: [], remove: ["INBOX"], trash: false, spam: true },
    { id: null, thread: "t6", add: ["Coupons"], remove: ["INBOX"], trash: false },
    { id: null, thread: "t7", add: ["Save"], remove: ["INBOX"], trash: false },
  ]);
});

// ---- which new rows push to the phone ----
const sort = await import("./mail-sort.ts");
const row = (reason) => ({ title: "x", body: "y", msg_id: "1", reason });
await check("push: replies always push, without asking the model", async () => {
  const calls = [];
  const rpc = async (n) => { calls.push(n); return null; };
  const got = await sort.choosePushes(rpc, [row("Reply to your email")], [], 0, new Date("2026-11-09T18:00:00Z"));
  assert.equal(got.length, 1);
  assert.deepEqual(calls, []);
});
await check("push: with no model, only replies and relays push", async () => {
  const rpc = async () => null;
  const got = await sort.choosePushes(rpc, [
    row("Personal mail"), row("Payment or account problem"), row("Asks for something"),
    row("Asks for something (unconfirmed)"), row("Message through zillow.com"), row("Reply to your email"),
  ], [], 0, new Date("2026-11-09T18:00:00Z"));
  assert.equal(got.length, 2);
  assert.ok(got.every((g) => Object.keys(g).join() === "title,body,tag"));
});

await check("push: in quiet hours replies and relays wait for the morning", async () => {
  const rpc = async () => null;
  const rows = [row("Reply to your email"), row("Payment or account problem"), row("Message through zillow.com")];
  const night = new Date("2026-11-09T07:30:00Z"); // 11:30pm Pacific
  const day = new Date("2026-11-09T18:00:00Z");   // 10am Pacific
  assert.equal(sort.isQuietHour(night), true);
  assert.equal(sort.isQuietHour(new Date("2026-11-09T15:30:00Z")), false); // 7:30am Pacific
  assert.equal((await sort.choosePushes(rpc, rows, [], 0, night)).length, 0);
  assert.equal((await sort.choosePushes(rpc, rows, [], 0, day)).length, 2); // reply and relay, no model
});

await check("filing: mail on Requires Action stays there, never trashed", () => {
  const got = sort.guardFiling([{ thread_id: "t1", label: "Trash" }, { thread_id: "t2", label: "Money" }], ["t1"]);
  assert.deepEqual(got.map((d) => d.label), ["Requires Action", "Money"]);
  // no label of its own: with no topic it stays in the inbox and nothing is done
  assert.deepEqual(gs.file_([got[0]]), []);
});

await check("filing: Requires Action stays in the inbox with its topic label", () => {
  const got = sort.guardFiling([{ thread_id: "t1", label: "Save" }], ["t1"]);
  assert.deepEqual(got[0], { thread_id: "t1", label: "Requires Action", topic: "Save" });
  assert.deepEqual(gs.file_(got)[0], { id: null, thread: "t1", add: ["Save"], remove: [], trash: false });
  // junk on an open row stays on Requires Action; its "if not spam" topic only rides along when it is a label
  const j = sort.guardFiling([{ thread_id: "t3", label: "Junk", topic: "Inbox" }], ["t3"]);
  assert.deepEqual(gs.file_(j), []);
  assert.deepEqual(gs.file_([{ thread_id: "t2", label: "Requires Action", topic: "nonsense" }]), []);
});

await check("push: a reply question the sorter answered is not asked again", async () => {
  const calls = [];
  const rpc = async (n) => { calls.push(n); return null; };
  const rows = [{ ...row("Personal mail"), msg_id: "a" }, { ...row("Personal mail"), msg_id: "b" }];
  const got = await sort.choosePushes(rpc, rows, [], 1, new Date("2026-11-09T18:00:00Z"), { a: true, b: false });
  assert.equal(got.length, 1);
  assert.deepEqual(calls, []); // no key lookup: nothing left to ask
});

// ---- what the model reads ----
await check("clean: links and footers are cut, the message is kept", () => {
  const body = "Hi Alex, your showing is Sunday at 3pm. Details: https://example.com/a?b=c https://example.com/d " +
    "x".repeat(200) + " Unsubscribe here. Privacy policy. 123 Main St.";
  const got = gs.clean_(body, 4000);
  assert.match(got, /^Hi Alex, your showing is Sunday at 3pm\. Details: \[link\] x+$/);
  assert.equal(gs.clean_("Short note. Unsubscribe", 4000), "Short note. Unsubscribe"); // nothing above it: kept
  assert.equal(gs.clean_("a".repeat(5000), 1000).length, 1000);
});

await check("auth: DMARC must pass for the From domain", () => {
  const h = (dmarc, from) => "mx.google.com; dkim=pass header.i=@" + from + "; spf=pass; dmarc=" + dmarc + " (p=REJECT) header.from=" + from;
  assert.equal(gs.auth_(h("pass", "shop.example.com"), "auto-confirm@shop.example.com"), "pass");
  assert.equal(gs.auth_(h("pass", "shop.example.com"), "x@mail.shop.example.com"), "pass");
  assert.equal(gs.auth_(h("fail", "shop.example.com"), "auto-confirm@shop.example.com"), "fail");
  assert.equal(gs.auth_(h("pass", "evil.com"), "auto-confirm@shop.example.com"), "fail");
  assert.equal(gs.auth_(h("pass", "shop.example.com.evil.com"), "x@shop.example.com"), "fail");
  assert.equal(gs.auth_("", "x@shop.example.com"), "none");
});

await check("calendar: overlaps found, duplicates, all-day and declined ignored", () => {
  const H = 3600e3, t0 = Date.parse("2026-11-20T17:00:00Z");
  const ev = (uid, title, s, e, o) => Object.assign({ uid, title, start: t0 + s * H, end: t0 + e * H, allDay: false, declined: false }, o || {});
  const got = gs.clashes_([
    ev("a", "Dentist", 0, 1), ev("b", "Call", 0.5, 1.5),          // overlap
    ev("a", "Dentist", 0, 1),                                      // same event on a second calendar
    ev("c", "Dentist", 0, 1),                                      // same title and time, other uid
    ev("d", "Holiday", 0, 24, { allDay: true }),
    ev("e", "Declined", 0, 1, { declined: true }),
    ev("f", "Later", 2, 3), ev("g", "Back to back", 3, 4),          // touching, not overlapping
  ]);
  assert.equal(got.length, 1);
  assert.equal(got[0].key, ["a:" + t0, "b:" + (t0 + 0.5 * H)].sort().join(":"));
  assert.equal(got[0].start, new Date(t0 + 0.5 * H).toISOString());
});

// ---- extraction and notes: the checks on the model's answers ----
const ex = await import("./mail-extract.ts");
const nt = await import("./mail-notes.ts");
await check("time: Pacific wall clock to UTC across daylight saving", () => {
  assert.equal(ex.laToUtc("2026-11-20", "15:00"), "2026-11-20T23:00:00.000Z"); // PST
  assert.equal(ex.laToUtc("2026-07-01", "09:30"), "2026-07-01T16:30:00.000Z"); // PDT
  assert.equal(ex.laToUtc("2026-11-01", "01:30") !== null, true);              // the repeated hour
  assert.equal(ex.laToUtc("2026-02-30", "10:00"), null);
  assert.equal(ex.laToUtc("tomorrow", "10:00"), null);
  assert.equal(ex.laDate(new Date("2026-11-10T07:30:00Z")), "2026-11-09");
});

const sent = "2026-11-09T18:00:00Z";
const empty = { requires_action: [], events: [], orders: [], job_events: [], class_action: false };
await check("extract: a good event, order and job event pass", () => {
  const { result, problems } = ex.validateExtraction({ ...empty,
    events: [{ title: "Showing at 42 Oak", calendar: "Claude", date: "2026-11-15", start: "14:00", end: "", location: "42 Oak Ave" }],
    orders: [{ merchant: "Amazon", name: "Amazon: Hair Care", total: -5.351, order_ref: "113-1234567", items: [] }],
    job_events: [{ kind: "application", company: "Acme", role: "" }] }, sent);
  assert.deepEqual(problems, []);
  assert.equal(result.events[0].start, "2026-11-15T22:00:00.000Z");
  assert.equal(result.events[0].end, "2026-11-15T23:00:00.000Z");
  assert.equal(result.orders[0].total, -5.35);
  assert.equal(result.orders[0].ordered_on, "2026-11-09");     // from the email, not the model
  assert.equal(result.job_events[0].role, null);
});
await check("extract: links, bad calendars, far dates and wild totals are dropped", () => {
  const { result, problems } = ex.validateExtraction({ ...empty,
    events: [
      { title: "Verify at https://evil.example", calendar: "Work", date: "2026-11-15", start: "14:00", end: "", location: "" },
      { title: "Meeting", calendar: "Personal", date: "2026-11-15", start: "14:00", end: "", location: "" },
    ],
    orders: [{ merchant: "Shop", name: "Shop: TV", total: -99999, order_ref: "", items: [] },
             { merchant: "Shop", name: "Shop: Free", total: 0, order_ref: "", items: [] }],
    requires_action: [{ kind: "wire_money", text: "Send $500", detail: "", due: "" }] }, sent);
  assert.equal(result.events.length + result.orders.length + result.todos.length, 0);
  assert.equal(problems.length, 5);
  const far = ex.validateExtraction({ ...empty, events: [{ title: "Gala", calendar: "Family", date: "2031-01-01", start: "19:00", end: "", location: "" }] }, sent);
  assert.equal(far.result.events.length, 0);
});
await check("extract: a date with no time is a No time item, never a guessed time", () => {
  const { result } = ex.validateExtraction({ ...empty,
    events: [{ title: "Tent delivery", calendar: "Family", date: "2026-11-13", start: "", end: "", location: "" }] }, sent);
  assert.equal(result.events.length, 0);
  assert.equal(result.todos[0].kind, "no_time");
});
await check("extract: a due time is converted, and only one row is kept", () => {
  const { result } = ex.validateExtraction({ ...empty, requires_action: [
    { kind: "bill", text: "Pay the declined card", detail: "Declined Friday", due: "2026-11-12T17:00" },
    { kind: "mail", text: "second", detail: "", due: "" }] }, sent);
  assert.equal(result.todos.length, 1);
  assert.equal(result.todos[0].due_at, "2026-11-13T01:00:00.000Z");
});

await check("notes: each menu choice is checked, and anything off it becomes a chat To Do", () => {
  assert.deepEqual(nt.validateNote({ action: "todo", todo_text: "Pay rent" }, "n"), { action: "todo", text: "Pay rent" });
  assert.deepEqual(nt.validateNote({ action: "rule", rule_label: "Spam", rule_push: "push" }, "n"), { action: "rule", label: "Spam", push: "quiet" });
  assert.equal(nt.validateNote({ action: "rule", rule_label: "Review", rule_push: "quiet" }, "n").action, "chat");
  const soon = new Date(Date.now() + 3 * 864e5);
  const day = ex.laDate(soon);
  const e = nt.validateNote({ action: "event", event_title: "Dentist", event_calendar: "Health", event_date: day, event_start: "15:00", event_end: "" }, "n");
  assert.equal(e.action, "event");
  assert.equal(Date.parse(e.end) - Date.parse(e.start), 3600e3);
  assert.equal(nt.validateNote({ action: "event", event_title: "x", event_calendar: "Health", event_date: day, event_start: "", event_end: "" }, "dentist sometime").text, "Ask Claude: dentist sometime");
  assert.equal(nt.validateNote(null, "do the thing").action, "chat");
  assert.deepEqual(nt.validateNote({ action: "none" }, "n"), { action: "none" });
});

await check("raise: codes and sign-in notices never reach Requires Action", () => {
  const noise = ["Verification code for your Xfinity account", "New Xfinity sign in", "Your password",
    "Your one-time passcode", "Your account was accessed from a new device", "Sign-in attempt from Chrome",
    "Your Google verification code is 123456", "Was this you?", "Two-step verification turned on"];
  const keep = ["Lockbox Code for Showing Today | 200 Pine St 1", "Re: Alex is requesting information about 300 Birch Way",
    "Your Apple Account password has been reset.", "You've made a change to your Xfinity account",
    "Showing Confirmed | 200 Pine St 1", "Update • Invoice #ABCD1234 is 30 days overdue"];
  for (const s of noise) assert.equal(sort.isSecurityNoise({ subject: s, reason: "Personal mail" }), true, s);
  for (const s of keep) assert.equal(sort.isSecurityNoise({ subject: s, reason: "Personal mail" }), false, s);
  assert.equal(sort.isSecurityNoise({ subject: "New sign-in, account locked", reason: "Payment or account problem" }), false);
  assert.equal(sort.isSecurityNoise({ subject: "Re: your code", reason: "Reply to your email" }), false);
});

await check("sorting: junk from Promotions or Social is trashed, other junk waits for him", () => {
  assert.equal(sort.finalLabel("Junk", "promo"), "Trash");
  assert.equal(sort.finalLabel("Junk", ""), "Junk");
  assert.equal(sort.finalLabel("Money", "promo"), "Money");
});
await check("sorting: his Spam check answers reach the model as examples", () => {
  assert.equal(sort.examplesText([]), "");
  const t = sort.examplesText([{ from: "orders@shop.example.com", subject: "Delivered: 1 item", verdict: "spam" },
                               { from: "orders@shop.example.com", subject: "Order confirmed", verdict: "not_spam", topic: "Money" }]);
  assert.match(t, /orders@shop.example.com \| Delivered: 1 item => spam/);
  assert.match(t, /Order confirmed => not spam \(Money\)/);
});

// ---- the morning brief push ----
const { briefMessage } = await import("./brief.ts");
await check("a quiet brief sends nothing", async () => {
  assert.equal(briefMessage({}), null);
  assert.equal(briefMessage(null), null);
});
await check("the brief is one short line with the first item", async () => {
  const m = briefMessage({ needs_you: [{ text: "Walmart+ renewal" }, { text: "x" }],
    credits_ending: [{}, {}], todo_by_project: { Norns: 1 }, uncategorized: 3 });
  assert.equal(m.title, "Morning brief");
  assert.equal(m.body, "2 need you, 2 credits ending, 3 to sort, 1 to do. First: Walmart+ renewal");
});

const { digestEmail } = await import("./brief.ts");
await check("the digest lists every item with its detail, not just counts", () => {
  const m = digestEmail({ date: "2026-11-30",
    needs_you: [{ id: 5, kind: "bill", text: "Pay rent", detail: "from landlord", added: "2026-11-28" }],
    todo_by_project: { Norns: 2 },
    todo_items: [{ id: 1, project: "Norns", text: "Try Subscriptions", detail: "Project: Norns | in the app", added: "2026-11-20" },
                 { id: 2, project: "Norns", text: "Set Duet" }],
    backlog_count: 3, done_since_last: [{ id: 9, list: "todo", text: "Old thing" }],
    bills_due: [{ id: 4, name: "Rent", amount: 1500, due: "2026-12-01", days: 1 }],
    uncategorized: 2, uncategorized_items: [{ description: "ACME", txns: 2, last_seen: "2026-11-29" }] });
  assert.match(m.body, /#5 \[bill\] Pay rent .*\| from landlord/);
  assert.match(m.body, /TO DO \(2\)\n- #1 \[Norns\] Try Subscriptions \(added 2026-11-20\) \| in the app\n- #2 \[Norns\] Set Duet/);
  assert.match(m.body, /Rent, \$1500, due 2026-12-01 \(1 days\)/);
  assert.match(m.body, /DONE SINCE LAST DIGEST \(1\)/);
  assert.match(m.body, /ACME x2/);
  assert.match(m.body, /3 items, left out/);
});
await check("a day with only a bill still sends a digest", () => {
  assert.ok(digestEmail({ bills_due: [{ id: 1, name: "Rent", due: "2026-12-01", days: 1 }] }));
  assert.equal(digestEmail({}), null);
});

console.log("\n" + passed + " checks passed");
