// mail-watch: the Apps Script's one door into the database, and the only
// thing that sends push.
//
// Deployed as a Supabase edge function with verify_jwt off: the Apps Script
// has no Supabase session. The lock is the x-watch-key header, checked against
// the Vault secret mail_watch_key by engine_watch_key_ok().
//
// Ops (POST JSON)
//   pull : engine_watch_pull(): queued Gmail work, the rules' lists
//   push : engine_watch_push(): what the script did and found; each urgent
//           message becomes a Requires Action row. mail-sort.ts decides where
//           each new message goes (returned as `sort`) and which new rows push:
//           a reply to his mail, or a person asking him to answer
//   unspam: engine_watch_unspam(): threads he moved out of Gmail Spam
//   test : push "Mail watch is connected" to every phone, to check the chain
//   extract : (pg_cron, every 5 minutes while any is waiting) reads queued mail
//           for rows, events, orders and job events (mail-extract.ts)
//   notes : (pg_cron, every 10 minutes while any is waiting) acts on the notes
//           he leaves on crossed-off rows (mail-notes.ts)

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { generateVapid, sendPush, type Subscription } from "./webpush.ts";
import { choosePushes, guardFiling, IN_RATE, isFamily, isSecurityNoise, OUT_RATE, pushWithoutModel, type Raised, sortMail } from "./mail-sort.ts";
import { EXTRACT_MODEL, EXTRACT_SCHEMA, EXTRACT_SYSTEM, extractPrompt, type ExtractRow, laDate, validateExtraction } from "./mail-extract.ts";
import { NOTE_MODEL, NOTE_SCHEMA, NOTE_SYSTEM, notePrompt, type NoteRow, validateNote } from "./mail-notes.ts";

const SUBJECT = "https://your-app.pages.dev";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

function reply(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json" },
  });
}

async function rpc(name: string, args?: Record<string, unknown>) {
  const { data, error } = await db.rpc(name, args);
  if (error) throw new Error(name + ": " + error.message);
  return data;
}

// Made on first use and kept in Vault, so no person ever handles the private key.
async function vapid() {
  const v = await rpc("engine_vapid");
  if (v?.public && v?.private) return { publicKey: v.public, privateKey: v.private, subject: SUBJECT };
  const made = await generateVapid();
  await rpc("engine_vapid_set", { p_public: made.publicKey, p_private: made.privateKey });
  return { ...made, subject: SUBJECT };
}

// badge left out leaves the icon's number as it is
async function pushAll(messages: { title: string; body: string; tag?: string }[], badge?: number) {
  if (!messages.length) return { sent: 0, dropped: 0, failed: 0 };
  const keys = await vapid();
  const { data: subs, error } = await db.from("norns_app_push_subs").select("endpoint, p256dh, auth");
  if (error) throw new Error("norns_app_push_subs: " + error.message);
  let sent = 0, dropped = 0, failed = 0;
  for (const sub of (subs ?? []) as Subscription[]) {
    for (const m of messages) {
      let status = 0;
      try {
        status = await sendPush(sub, { ...m, badge, url: "/" }, keys);
      } catch (_) { status = 0; }
      if (status === 404 || status === 410) {
        await db.from("norns_app_push_subs").delete().eq("endpoint", sub.endpoint);
        dropped++;
        break;
      }
      if (status >= 200 && status < 300) {
        sent++;
        await db.from("norns_app_push_subs").update({ last_ok: new Date().toISOString() })
          .eq("endpoint", sub.endpoint);
      } else {
        failed++;
      }
    }
  }
  return { sent, dropped, failed };
}

// deno-lint-ignore no-explicit-any
async function claude(): Promise<any> {
  const key: string | null = await rpc("engine_anthropic_key").catch(() => null);
  if (!key) return null;
  const { default: Anthropic } = await import("npm:@anthropic-ai/sdk");
  return new Anthropic({ apiKey: key });
}

// deno-lint-ignore no-explicit-any
async function ask(client: any, model: string, system: string, schema: unknown, text: string, maxTokens: number) {
  // deno-lint-ignore no-explicit-any
  const res: any = await client.messages.create({
    model, max_tokens: maxTokens,
    thinking: { type: "disabled" },
    output_config: { effort: "low", format: { type: "json_schema", schema } },
    system, messages: [{ role: "user", content: text }],
  // deno-lint-ignore no-explicit-any
  } as any);
  const usage = {
    model, input_tokens: res.usage.input_tokens, output_tokens: res.usage.output_tokens,
    cost_usd: res.usage.input_tokens * IN_RATE + res.usage.output_tokens * OUT_RATE,
  };
  if (res.stop_reason === "refusal") return { out: null, usage };
  const block = res.content.find((b: { type: string }) => b.type === "text");
  return { out: JSON.parse(block.text), usage };
}

// Queued mail, read for what the 10am sweep used to find in it. Shadow mode
// only records; live mode writes (engine_extract_record decides which).
async function extractQueued() {
  const c = await rpc("engine_extract_claim", { p_limit: 10 });
  const rows: ExtractRow[] = c?.rows ?? [];
  if (!rows.length || Number(c.budget) <= 0.01) return { extracted: 0, waiting: rows.length };
  const client = await claude();
  if (!client) return { extracted: 0, error: "no API key" };
  const results: unknown[] = [], usage: unknown[] = [];
  for (let i = 0; i < rows.length; i += 5) {
    await Promise.all(rows.slice(i, i + 5).map(async (r) => {
      try {
        const a = await ask(client, EXTRACT_MODEL, EXTRACT_SYSTEM, EXTRACT_SCHEMA, extractPrompt(r), 700);
        usage.push({ ...a.usage, msg_id: r.msg_id, purpose: "extract" });
        if (!a.out) { results.push({ msg_id: r.msg_id, ok: true, result: null, problems: ["refused"] }); return; }
        const v = validateExtraction(a.out, r.sent_at ?? new Date().toISOString());
        // the family's mail keeps its events but never becomes a row to reply to
        if (isFamily(r.sender) || r.label === "Family") v.result.todos = v.result.todos.filter((t) => t.kind === "no_time");
        results.push({ msg_id: r.msg_id, ok: true, result: v.result, problems: v.problems });
      } catch (e) {
        results.push({ msg_id: r.msg_id, ok: false, error: String((e as Error)?.message ?? e).slice(0, 300) });
      }
    }));
  }
  return await rpc("engine_extract_record", { p: { results, usage } });
}

async function actOnNotes() {
  const rows: NoteRow[] = (await rpc("engine_notes_claim", { p_limit: 5 })) ?? [];
  if (!rows.length) return { notes: 0 };
  const client = await claude();
  const today = laDate(new Date());
  const done: unknown[] = [];
  for (const r of rows) {
    if (!client) { done.push({ id: r.id, ok: false, error: "no API key" }); continue; }
    try {
      const a = await ask(client, NOTE_MODEL, NOTE_SYSTEM, NOTE_SCHEMA, notePrompt(r, today), 300);
      done.push({ id: r.id, ok: true, act: a.out ? validateNote(a.out, r.note) : validateNote(null, r.note),
                  usage: { ...a.usage, msg_id: null, purpose: "note" } });
    } catch (e) {
      done.push({ id: r.id, ok: false, error: String((e as Error)?.message ?? e).slice(0, 300) });
    }
  }
  return await rpc("engine_note_done", { p: { done } });
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return reply(405, { error: "POST only" });
  const ok = await rpc("engine_watch_key_ok", { p_key: req.headers.get("x-watch-key") ?? "" })
    .catch(() => false);
  if (!ok) return reply(403, { error: "forbidden" });

  try {
    const body = await req.json();
    if (body.op === "pull") {
      await vapid(); // so the page has a key to subscribe with from the first run
      return reply(200, await rpc("engine_watch_pull"));
    }
    if (body.op === "push") {
      // codes and sign-in notices never reach Requires Action, nor does the family's mail
      body.items = (body.items ?? []).filter((i: { reason?: string; subject?: string; from?: string }) =>
        !isSecurityNoise(i) && !isFamily(i.from));
      const res = await rpc("engine_watch_push", { p: body });
      // Where each new message goes. In shadow mode this is only recorded;
      // the script files by it once norns_mail_watch.mode is 'live'.
      // deno-lint-ignore no-explicit-any
      let sort: any = null;
      try {
        sort = await sortMail(rpc, body.messages ?? []);
        sort.decided = guardFiling(sort.decided ?? [], res.open_threads ?? []);
      } catch (e) {
        sort = { error: String((e as Error)?.message ?? e).slice(0, 300), decided: [] };
      }
      // Queue what was filed outside Junk, Spam, Trash and Deliveries to be read for rows,
      // events and orders. Never waits on the model: pg_cron does the reading.
      try {
        // deno-lint-ignore no-explicit-any
        const label = Object.fromEntries((sort.decided ?? []).map((d: any) => [d.msg_id, d.label]));
        // deno-lint-ignore no-explicit-any
        const queue = (body.messages ?? []).filter((m: any) => label[m.msg_id] && m.body)
          // deno-lint-ignore no-explicit-any
          .map((m: any) => ({ ...m, label: label[m.msg_id] }));
        if (queue.length) await rpc("engine_extract_enqueue", { p: { messages: queue } });
      } catch (_) { /* reading for rows is never worth failing the run */ }
      // Every new row is on Requires Action; only replies and people asking
      // for an answer reach the phone. Past the month's cap, the plain rule.
      const raised = res.pushes ?? [];
      let chosen;
      try {
        chosen = await choosePushes(rpc, raised, body.messages ?? [], Number(sort?.left ?? 0), new Date(), sort?.asks ?? {});
      } catch (_) {
        chosen = raised.filter(pushWithoutModel)
          .map(({ title, body, tag }: Raised) => ({ title, body, tag }));
      }
      const push = await pushAll(chosen, Number(res.badge) || 0);
      return reply(200, { raised: raised.length, pushed: chosen.length, ...push, sort });
    }
    if (body.op === "extract") return reply(200, await extractQueued());
    if (body.op === "notes") return reply(200, await actOnNotes());
    // threads he moved out of Gmail Spam: the sender's Spam rule goes
    if (body.op === "unspam") {
      return reply(200, await rpc("engine_watch_unspam", { p: { threads: body.threads ?? [] } }));
    }
    if (body.op === "test") {
      return reply(200, await pushAll([{ title: "Mail watch", body: "Mail watch is connected", tag: "test" }]));
    }
    return reply(400, { error: "unknown op" });
  } catch (e) {
    return reply(500, { error: String((e as Error)?.message ?? e).slice(0, 300) });
  }
});
