// The morning brief: duet_brief()'s result as a short push or a digest email.
// Pure, so node can check it without a database.

export type BriefIn = {
  date?: string;
  needs_you?: { id?: number | string; kind?: string; text?: string; due?: string; new?: boolean; detail?: string; added?: string }[];
  todo_by_project?: Record<string, number>;
  todo_items?: { id?: number | string; project?: string; text?: string; detail?: string; added?: string }[];
  backlog_count?: number;
  done_since_last?: { id?: number | string; list?: string; text?: string }[];
  bills_due?: { id?: number | string; name?: string; amount?: number; due?: string; days?: number; repeat?: string }[];
  applications_sent?: number;
  uncategorized_items?: { description?: string; txns?: number; first_seen?: string; last_seen?: string }[];
  credits_ending?: { name?: string; card?: string; left?: number; ends?: string; days?: number }[];
  claim_deadlines?: { id?: number | string; title?: string; deadline?: string; payout?: unknown; status?: string }[];
  settlement_notices?: { subject?: string; sender?: string; sent?: string }[];
  job_replies?: { kind?: string; company?: string; role?: string }[];
  uncategorized?: number;
  problems?: { tag?: string; txt?: string; detail?: string }[];
  settlement_search_due?: boolean;
} | null | undefined;

const n = (x: unknown) => (Array.isArray(x) ? x.length : 0);
const plural = (c: number, one: string, many: string) => c + " " + (c === 1 ? one : many);

// null on a quiet day, so nothing is sent
export function briefMessage(b: BriefIn): { title: string; body: string } | null {
  if (!b) return null;
  const needs = b.needs_you ?? [];
  const todo = Object.values(b.todo_by_project ?? {}).reduce((a, c) => a + (Number(c) || 0), 0);
  const bits: string[] = [];
  if (needs.length) bits.push(needs.length + (needs.length === 1 ? " needs you" : " need you"));
  if (n(b.problems)) bits.push(plural(n(b.problems), "problem", "problems"));
  if (n(b.credits_ending)) bits.push(plural(n(b.credits_ending), "credit ending", "credits ending"));
  if (n(b.claim_deadlines)) bits.push(plural(n(b.claim_deadlines), "claim deadline", "claim deadlines"));
  if (n(b.job_replies)) bits.push(plural(n(b.job_replies), "job reply", "job replies"));
  if (b.uncategorized) bits.push(b.uncategorized + " to sort");
  if (todo) bits.push(todo + " to do");
  if (!bits.length) return null;
  const first = needs[0]?.text ? ". First: " + needs[0].text.slice(0, 80) : "";
  return { title: "Morning brief", body: (bits.join(", ") + first).slice(0, 160) };
}

// The same brief as a plain-text email to himself, with the row ids, so Duet's
// scheduled run can read it from Gmail (a read-only tool) and message him. Null
// on a quiet day. The subject starts "Norns digest" and the script files it under
// the Gmail label Digest.
export function digestEmail(b: BriefIn): { subject: string; body: string } | null {
  if (!briefMessage(b) && !b?.settlement_search_due && !n(b?.bills_due)) return null;
  const x = b ?? {};
  // detail text is "Project: X | ..." on To Do rows; the project is already its own field
  const rest = (d: unknown) => String(d ?? "").replace(/^Project:[^|]*\|?\s*/, "");
  const out: string[] = [];
  const section = (title: string, lines: string[]) => {
    if (lines.length) out.push("", title + " (" + lines.length + ")", ...lines);
  };
  const clip = (s: unknown, n: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
  section("NEEDS YOU", (x.needs_you ?? []).map((r) =>
    "- #" + r.id + " [" + (r.kind ?? "item") + "] " + clip(r.text, 240) +
    (r.due ? " (due " + r.due + ")" : "") + (r.added ? " (added " + r.added + ")" : "") +
    (r.new ? " NEW" : "") + (r.detail ? " | " + clip(r.detail, 300) : "")));
  section("BILLS DUE WITHIN 30 DAYS", (x.bills_due ?? []).map((b) =>
    "- #" + b.id + " " + clip(b.name, 80) + (b.amount != null ? ", $" + b.amount : "") +
    ", due " + b.due + " (" + (Number(b.days) < 0 ? -Number(b.days) + " days overdue" : b.days + " days") + ")" +
    (b.repeat && b.repeat !== "once" ? ", repeats " + b.repeat : "")));
  section("TO DO", (x.todo_items ?? []).map((t) =>
    "- #" + t.id + " [" + (t.project ?? "Other") + "] " + clip(t.text, 240) +
    (t.added ? " (added " + t.added + ")" : "") + (rest(t.detail) ? " | " + clip(rest(t.detail), 300) : "")));
  if (x.backlog_count) out.push("", "PARKED IN BACKLOG", x.backlog_count + " items, left out of the counts");
  section("PROBLEMS", (x.problems ?? []).map((p) =>
    "- " + (p.tag ?? "Problem") + ": " + clip(p.txt, 120) + (p.detail ? " | " + clip(p.detail, 160) : "")));
  section("CREDITS ENDING", (x.credits_ending ?? []).map((c) =>
    "- " + clip(c.name, 60) + (c.card ? " (" + clip(c.card, 40) + ")" : "") + ": $" + c.left +
    " left, ends " + c.ends + " (" + c.days + " days)"));
  section("CLAIM DEADLINES", (x.claim_deadlines ?? []).map((c) =>
    "- #" + c.id + " " + clip(c.title, 100) + ", due " + c.deadline +
    (c.payout ? ", payout " + clip(c.payout, 30) : "") + ", status " + c.status));
  section("CLASS ACTION NOTICES NOT FILED", (x.settlement_notices ?? []).map((n) =>
    "- " + (n.sent ?? "") + " " + clip(n.subject, 100) + " (" + clip(n.sender, 60) + ")"));
  section("JOB REPLIES", (x.job_replies ?? []).map((j) =>
    "- " + clip(j.kind, 30) + ": " + clip(j.company, 60) + (j.role ? ", " + clip(j.role, 60) : "")));
  const todo = Object.entries(x.todo_by_project ?? {});
  if (todo.length) out.push("", "TO DO COUNTS BY PROJECT", todo.map(([p, c]) => p + " " + c).join(", "));
  section("DONE SINCE LAST DIGEST", (x.done_since_last ?? []).map((d) =>
    "- #" + d.id + " [" + (d.list ?? "item") + "] " + clip(d.text, 160)));
  if (x.applications_sent) out.push("", "JOB APPLICATIONS SENT SINCE LAST DIGEST", String(x.applications_sent));
  if (x.uncategorized) {
    section("UNCATEGORIZED CHARGES", (x.uncategorized_items ?? []).map((u) =>
      "- " + clip(u.description, 80) + " x" + u.txns + ", last seen " + u.last_seen));
    out.push("", String(x.uncategorized) + " merchants in all waiting to be sorted");
  }
  if (x.settlement_search_due) out.push("", "NUDGE", "No settlement search has run in 30 days.");
  const date = x.date ?? new Date().toISOString().slice(0, 10);
  return {
    subject: "Norns digest " + date,
    body: ["Norns digest " + date,
      'A snapshot of everything open in Norns at this time, with row ids for replies like "done 123". Source: duet_brief(). Written by Norns, not by Duet.',
      ...out].join("\n"),
  };
}
