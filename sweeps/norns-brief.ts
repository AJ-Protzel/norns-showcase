// norns-brief: the morning brief. With {op: "digest"} it returns duet_brief()
// as an email body for the mail-watch Apps Script to send to himself (see
// digest() in mail-watch.js). Any other body works the brief down to one short
// push and sends it to every phone; nothing calls that since the pg_cron job
// was removed on 2026-11-27, and it is kept for rollback.
//
// Deployed with verify_jwt off. The lock is the x-watch-key header, checked
// against the Vault secret mail_watch_key by engine_watch_key_ok(), the same
// as mail-watch.

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { generateVapid, sendPush, type Subscription } from "./webpush.ts";
import { type BriefIn, briefMessage, digestEmail } from "./brief.ts";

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

async function vapid() {
  const v = await rpc("engine_vapid");
  if (v?.public && v?.private) return { publicKey: v.public, privateKey: v.private, subject: SUBJECT };
  const made = await generateVapid();
  await rpc("engine_vapid_set", { p_public: made.publicKey, p_private: made.privateKey });
  return { ...made, subject: SUBJECT };
}

async function pushAll(messages: { title: string; body: string; tag?: string }[]) {
  if (!messages.length) return { sent: 0, dropped: 0, failed: 0 };
  const keys = await vapid();
  const { data: subs, error } = await db.from("norns_app_push_subs").select("endpoint, p256dh, auth");
  if (error) throw new Error("norns_app_push_subs: " + error.message);
  let sent = 0, dropped = 0, failed = 0;
  for (const sub of (subs ?? []) as Subscription[]) {
    for (const m of messages) {
      let status = 0;
      try {
        status = await sendPush(sub, { ...m, url: "/" }, keys);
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

Deno.serve(async (req) => {
  if (req.method !== "POST") return reply(405, { error: "POST only" });
  const ok = await rpc("engine_watch_key_ok", { p_key: req.headers.get("x-watch-key") ?? "" })
    .catch(() => false);
  if (!ok) return reply(403, { error: "forbidden" });
  const body = await req.json().catch(() => ({})) as { op?: string };
  try {
    // {op: "digest"}: the Apps Script asks for the brief as an email body (it
    // sends and files the email itself); nothing is pushed. Any other body is
    // the unscheduled push.
    if (body?.op === "digest") {
      const mail = digestEmail(await rpc("duet_brief") as BriefIn);
      return reply(200, mail ? { quiet: false, ...mail } : { quiet: true });
    }
    const msg = briefMessage(await rpc("duet_brief") as BriefIn);
    if (!msg) return reply(200, { sent: 0, quiet: true });
    return reply(200, await pushAll([{ ...msg, tag: "brief" }]));
  } catch (e) {
    return reply(500, { error: String((e as Error)?.message ?? e).slice(0, 300) });
  }
});
