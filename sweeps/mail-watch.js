/* Mail Watch: a Google Apps Script that lives in the hub Gmail and runs every
   5 minutes. Paste this whole file into a script.google.com project, set the
   two Script Properties, and run setup() once (steps in the README).

   Each run:
     1. asks the mail-watch edge function for Gmail work the database has
        queued (the 10am sweep's filing, items crossed off on the page) and
        does it: labels, archive, Spam;
     2. finds mail he moved out of Gmail Spam, so that sender's Spam rule goes;
     3. reads mail that arrived since the last run and reports what looks
        urgent, which the edge function raises on Requires Action and pushes
        to the phone;
     4. sends every new message to be sorted (rules, then Claude Haiku for
        unknown senders). In shadow mode that is only recorded; in live mode
        (norns_mail_watch.mode) the script files each one where it was sorted.
        Mail on Requires Action stays in the inbox, with its topic label if
        it has one, until he crosses the row off. Mail the sorter thinks is
        junk stays in the inbox too, for him to answer in Mail Check; only
        junk in the Promotions or Social tab is trashed;
     5. creates the calendar events the database queued (from his notes, and
        from mail once extraction is live), each tagged so it is never made
        twice;
     6. once an hour: clears rows whose thread he filed himself or whose draft
        is gone, and checks the five calendars for invites waiting on him and
        double bookings. No model is involved.

   It judges nothing beyond the rules in classify(). It never sends, replies or
   deletes for good. It notices when he takes something it moved to Spam back
   out by looking for those threads (the database lists them) in the inbox.
   The same project also sends the daily digest email (see digest() below),
   from its own daily trigger, which setup() installs.
   Set the project's time zone to America/Los_Angeles (Project Settings). */

var MAX_THREADS = 100;
var CALENDARS = ['Work', 'Holiday', 'Health', 'Claude', 'Family'];
var TOPICS = ['Jobs', 'Money', 'Coupons', 'Save', 'Deliveries'];
/* People was folded into Save; an old queued row may still say it */
function name_(n){ return n === 'People' ? 'Save' : n; }

/* ---- the rules ----
   A message is urgent when it came through a platform's person-to-person
   relay (an agent writing on Zillow), when a watched sender (rentals, job
   portals) asks for something, when a payment went wrong, or when Gmail
   itself files it as personal and important. A person's reply in a thread he
   wrote in (his own sent mail earlier in it) is always urgent: it may undo
   what he sent, like a vendor flagging a problem with his plan. Bulk mail (an
   unsubscribe header) only counts through a relay or a watched sender. */
var ACTION = new RegExp('\\b(' + [
  'sign(?![- ]?(in|up|out|on)\\b)(ed|ature)?', 'e-?sign', 'docusign',
  'action (required|needed)', 'respond', 'rsvp', 'deadline',
  'due (today|tomorrow|by)', 'today', 'tonight', 'tomorrow', 'asap', 'urgent',
  'showing', 'tour', 'appointment', 'reschedul\\w*', 'cancel(l?ed|lation)?',
  'interview', 'lease', 'application', 'new (electronic )?message',
  'sent you a message', 'received a new', 'waiting for you',
  'please (confirm|reply|complete|review|sign)'
].join('|') + ')\\b', 'i');
var MONEY = new RegExp('\\b(' + [
  'payment (was |has been )?(declined|failed|returned|unsuccessful)', 'declined',
  'past due', 'overdue', 'late fee', 'insufficient funds', 'returned payment',
  'autopay (is |has been )?(off|disabled|turned off|not set up)',
  'account (is |has been )?(locked|suspended|frozen|restricted|closed)'
].join('|') + ')\\b', 'i');
var NOREPLY = /(^|[._-])(no-?reply|do-?not-?reply|notifications?|mailer-daemon|bounces?)([._-]|$)/i;
var RELAY = /(^|\.)(convo|relay)\./i;
/* Marketing wording near the top of a body, and institutions whose mail is
   marketing or statements unless it is a payment problem (the MONEY rule
   runs first, so a declined payment from them still counts). */
var BULK_TEXT = /(view (the |this |it )?(online version|in (a |your )?browser|web version)|online version of this email|unsubscribe|manage (your )?(email )?(preferences|subscriptions?))/i;
var BULK_DOMAINS = /(^|\.)(bankofamerica|ealerts\.bankofamerica|fidelity|chase|citi|citibank|wellsfargo|capitalone|discover|americanexpress|schwab|vanguard|experian|transunion|equifax|creditkarma|facebookmail|mail\.instagram|rentcast)\.(com|io)$/i;

function address(from){
  var s = String(from || '');
  var m = s.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if(m){ return { email: m[2].trim().toLowerCase(), name: m[1].trim() }; }
  return { email: s.trim().toLowerCase(), name: '' };
}

/* What the model reads: links become [link], and the footer (unsubscribe,
   legal text, "this email was sent to") is cut once there is enough above it.
   classify() still reads the raw text, since footer words are how it spots
   bulk mail. */
var FOOTER = /(unsubscribe|manage (your )?(email )?(preferences|subscriptions?)|privacy (policy|notice)|this (e-?mail|message) was sent to|you('re| are) receiving this|all rights reserved|\u00a9|\(c\) \d{4}|view (it )?(in (a |your )?browser|online))/i;
function clean_(text, max){
  var t = String(text || '').replace(/https?:\/\/\S+/g, '[link]').replace(/(\[link\]\s*){2,}/g, '[link] ')
    .replace(/\s+/g, ' ').trim();
  var m = t.slice(200).search(FOOTER);
  if(m >= 0){ t = t.slice(0, 200 + m).trim(); }
  return t.slice(0, max);
}

/* 'pass' when Gmail's Authentication-Results say DMARC passed for the domain
   in the From address (or a parent of it); 'fail' when it says otherwise;
   'none' when the header is missing. Only authenticated mail from a known
   sender may put an event on his calendar. */
function auth_(header, email){
  var h = String(header || '');
  if(!h){ return 'none'; }
  var domain = String(email || '').split('@')[1] || '';
  var m = h.match(/dmarc=(\w+)[^;]*header\.from=([^\s;]+)/i);
  if(!m || m[1].toLowerCase() !== 'pass'){ return 'fail'; }
  var from = m[2].toLowerCase();
  return (domain === from || domain.slice(-(from.length + 1)) === '.' + from) ? 'pass' : 'fail';
}

/* Pairs of timed events that overlap. Declined and all-day events do not
   count, and one event on two calendars (same iCalUID, or same title and
   times) is one event. Each pair's key is the two event keys, sorted. */
function clashes_(events){
  var seen = {}, list = [];
  events.forEach(function(e){
    if(e.allDay || e.declined){ return; }
    var dupe = e.uid + '|' + e.start;
    var same = String(e.title).toLowerCase() + '|' + e.start + '|' + e.end;
    if(seen[dupe] || seen[same]){ return; }
    seen[dupe] = seen[same] = true;
    list.push(e);
  });
  list.sort(function(a, b){ return a.start - b.start; });
  var out = [];
  for(var i = 0; i < list.length; i++){
    for(var j = i + 1; j < list.length && list[j].start < list[i].end; j++){
      var a = list[i], b = list[j];
      var ka = a.uid + ':' + a.start, kb = b.uid + ':' + b.start;
      out.push({ key: [ka, kb].sort().join(':'), a: a.title, b: b.title,
                 start: new Date(Math.max(a.start, b.start)).toISOString() });
    }
  }
  return out;
}

/* Returns why the message is urgent, or null. */
function classify(msg, cfg){
  var a = address(msg.from);
  if((cfg.self || []).indexOf(a.email) >= 0){ return null; }
  var at = a.email.lastIndexOf('@');
  var local = a.email.slice(0, at), domain = a.email.slice(at + 1);
  var bulk = !!msg.listUnsub || /bulk|list|junk/i.test(msg.precedence || '')
    || BULK_TEXT.test(msg.text || '') || BULK_DOMAINS.test(domain);
  var watched = (cfg.alert_domains || []).some(function(d){
    return domain === d || domain.slice(-(d.length + 1)) === '.' + d;
  });
  var text = (msg.subject || '') + ' ' + (msg.text || '');

  if(RELAY.test(domain)){ return 'Message through ' + domain.replace(RELAY, ''); }
  if(watched && ACTION.test(text)){ return 'Asks for something'; }
  if(MONEY.test(text) && (msg.important || !bulk)){ return 'Payment or account problem'; }
  if(bulk || NOREPLY.test(local)){ return null; }
  if(msg.repliedToMine){ return 'Reply to your email'; }
  if(msg.primary && msg.important){ return 'Personal mail'; }
  if(msg.primary && ACTION.test(text)){ return 'Asks for something (unconfirmed)'; }
  return null;
}

/* ---- Apps Script from here on ---- */

function setup(){
  ScriptApp.getProjectTriggers().forEach(function(t){
    if(t.getHandlerFunction() === 'watch'){ ScriptApp.deleteTrigger(t); }
  });
  ScriptApp.newTrigger('watch').timeBased().everyMinutes(5).create();
  digestSetup();
  watch();
  Logger.log('Mail Watch installed');
}

/* ---- the daily digest ----
   Once a day (about 6:30am Pacific) the norns-brief edge function turns
   duet_brief() into an email body; this sends it from the hub Gmail to itself
   and files it under the Digest label (out of the inbox), where Duet's 7am brief reads it. A quiet
   day sends nothing. Run digestSetup() once, or setup(), to install the
   trigger; both replace one already there, so a new time takes effect. Google
   fires it within 15 minutes of 6:30, after the 6:07 database jobs and before
   Duet at 7. */
function digestSetup(){
  ScriptApp.getProjectTriggers().forEach(function(t){
    if(t.getHandlerFunction() === 'digest'){ ScriptApp.deleteTrigger(t); }
  });
  ScriptApp.newTrigger('digest').timeBased().everyDays(1).atHour(6).nearMinute(30).create();
  Logger.log('digest trigger set for about 6:30');
}

/* Same key, and the norns-brief function sits beside mail-watch, so its
   address is WATCH_URL with the last part swapped. */
function briefCall_(){
  var p = PropertiesService.getScriptProperties();
  var url = String(p.getProperty('WATCH_URL') || '').replace(/mail-watch\/?$/, 'norns-brief');
  var key = p.getProperty('WATCH_KEY');
  if(!url || !key){ throw new Error('Set WATCH_URL and WATCH_KEY in Script Properties'); }
  var res = UrlFetchApp.fetch(url, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'x-watch-key': key }, payload: JSON.stringify({ op: 'digest' })
  });
  if(res.getResponseCode() !== 200){
    throw new Error('norns-brief answered ' + res.getResponseCode() + ': '
      + res.getContentText().slice(0, 300));
  }
  return JSON.parse(res.getContentText());
}

function digest(){
  var lock = LockService.getScriptLock();
  if(!lock.tryLock(30000)){ throw new Error('digest: another run holds the lock'); }
  try {
    var d = briefCall_();
    if(d.quiet){ return; }
    var me = Session.getEffectiveUser().getEmail();
    /* once a day: skip if today's digest is already in the Digest label */
    var sent = GmailApp.search('subject:"' + String(d.subject).replace(/"/g, '') + '" in:sent', 0, 1);
    if(sent.length){ return; }
    GmailApp.sendEmail(me, d.subject, d.body);
    /* the sent copy may not be searchable yet, so this can miss; watch() runs
       digestArchive_ every 5 minutes and files whatever is left */
    Utilities.sleep(3000);
    digestArchive_();
  } finally {
    lock.releaseLock();
  }
}

function call_(payload){
  var p = PropertiesService.getScriptProperties();
  var url = p.getProperty('WATCH_URL'), key = p.getProperty('WATCH_KEY');
  if(!url || !key){ throw new Error('Set WATCH_URL and WATCH_KEY in Script Properties'); }
  var res = UrlFetchApp.fetch(url, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'x-watch-key': key }, payload: JSON.stringify(payload)
  });
  if(res.getResponseCode() !== 200){
    throw new Error('mail-watch answered ' + res.getResponseCode() + ': '
      + res.getContentText().slice(0, 300));
  }
  return JSON.parse(res.getContentText());
}

function label_(name){
  var l = GmailApp.getUserLabelByName(name);
  if(!l){ throw new Error('no Gmail label named ' + name); }
  return l;
}

/* Queued work: add labels, then remove, then trash or Spam. INBOX is not a
   label here: adding it moves the thread to the inbox, removing it archives.
   A thread that no longer exists counts as done. */
function apply_(actions){
  return (actions || []).map(function(a){
    try {
      var t = GmailApp.getThreadById(a.thread);
      if(!t){ return { id: a.id, ok: true, note: 'thread gone' }; }
      (a.add || []).forEach(function(n){
        if(n === 'INBOX'){ t.moveToInbox(); } else { t.addLabel(label_(name_(n))); }
      });
      (a.remove || []).forEach(function(n){
        if(n === 'INBOX'){ t.moveToArchive(); }
        else { var l = GmailApp.getUserLabelByName(n); if(l){ t.removeLabel(l); } }
      });
      if(a.trash){ t.moveToTrash(); }
      else if(a.spam){ t.moveToSpam(); }
      return { id: a.id, ok: true };
    } catch(e){
      return { id: a.id, ok: false, error: String(e && e.message || e).slice(0, 300) };
    }
  });
}

function ids_(threads){
  var o = {};
  threads.forEach(function(t){ o[t.getId()] = true; });
  return o;
}

/* Everything in the inbox since an hour before the last run. The overlap
   costs nothing: the database keys each item on the message id, so a message
   seen twice is raised and pushed once. */
function scan_(cfg){
  var now = Math.floor(Date.now() / 1000);
  var since = cfg.after ? cfg.after - 3600 : now - 7200;
  var q = 'in:inbox after:' + since;
  var threads = GmailApp.search(q, 0, MAX_THREADS);
  var primary = ids_(GmailApp.search(q + ' category:primary', 0, MAX_THREADS));
  var important = ids_(GmailApp.search(q + ' is:important', 0, MAX_THREADS));
  var promo = ids_(GmailApp.search(q + ' {category:promotions category:social}', 0, MAX_THREADS));
  var items = [], messages = [], scanned = 0;

  threads.forEach(function(t){
    var id = t.getId();
    var msgs = t.getMessages();
    var wrote = false;
    for(var i = 0; i < msgs.length; i++){
      var g = msgs[i];
      var mine = (cfg.self || []).indexOf(address(g.getFrom()).email) >= 0;
      if(g.getDate().getTime() / 1000 < since){ wrote = wrote || mine; continue; }
      if(mine){ wrote = true; }
      scanned++;
      var raw = '';
      try { raw = g.getPlainBody(); } catch(e){}
      var full = raw.replace(/\s+/g, ' ').slice(0, 1000);
      var body = full.slice(0, 500);
      var msg = {
        from: g.getFrom(), subject: g.getSubject(), text: body,
        listUnsub: !!g.getHeader('List-Unsubscribe'),
        precedence: g.getHeader('Precedence'),
        primary: !!primary[id], important: !!important[id],
        repliedToMine: wrote && !mine
      };
      var who = address(msg.from);
      if((cfg.self || []).indexOf(who.email) < 0){
        messages.push({ msg_id: g.getId(), thread_id: id, from: who.email, name: who.name,
                        subject: String(msg.subject || '').slice(0, 300), snippet: clean_(raw, 1000),
                        body: clean_(raw, 4000), date: g.getDate().toISOString(),
                        auth: auth_(g.getHeader('Authentication-Results'), who.email),
                        list_unsub: msg.listUnsub, primary: msg.primary, important: msg.important,
                        tab: promo[id] ? 'promo' : '' });
      }
      var why = classify(msg, cfg);
      if(why){
        var a = address(msg.from);
        items.push({ msg_id: g.getId(), thread_id: id, from: a.email, name: a.name,
                     subject: String(msg.subject || '').slice(0, 200),
                     snippet: body.slice(0, 200), reason: why,
                     quiet: /unconfirmed/.test(why) });
      }
    }
  });
  return { after: now, scanned: scanned, items: items, messages: messages };
}

/* Live mode only: file each message where the sorter decided.
     Requires Action  stays in the inbox, with its topic label beside it if it
                      has one, until he crosses the row off
     Inbox            stays in the inbox for the 10am sweep (the model was not asked)
     Junk             nothing here: the database queues the move to the Junk label
     Spam             a sender he called spam: straight to Gmail Spam
     Trash            junk from the Promotions or Social tab, the one thing trashed
   Every other label is added and the thread leaves the inbox. */
function file_(decided){
  return (decided || []).map(function(d){
    var t = d.thread_id;
    if(d.label === 'Requires Action'){
      var add = [];
      if(TOPICS.indexOf(name_(d.topic)) >= 0){ add.push(name_(d.topic)); }
      return add.length ? { id: null, thread: t, add: add, remove: [], trash: false } : null;
    }
    if(d.label === 'Inbox'){ return null; }
    if(d.label === 'Trash'){ return { id: null, thread: t, add: [], remove: [], trash: true }; }
    if(d.label === 'Spam'){ return { id: null, thread: t, add: [], remove: ['INBOX'], trash: false, spam: true }; }
    if(d.label === 'Junk'){ return null; }
    return { id: null, thread: t, add: [name_(d.label)], remove: ['INBOX'], trash: false };
  }).filter(function(a){ return a; });
}

/* Threads he took back out of Gmail Spam. The database lists the threads it
   had moved there in the last three weeks (cfg.spammed); any of them back in
   the inbox was taken out. The database drops the sender's Spam rule and
   files the thread where the sorter would have put it. */
function unspam_(cfg){
  var spammed = {}, any = false;
  (cfg.spammed || []).forEach(function(id){ spammed[id] = true; any = true; });
  if(!any){ return []; }
  var out = [];
  GmailApp.search('in:inbox newer_than:30d', 0, 200).forEach(function(t){
    if(!spammed[t.getId()]){ return; }
    var msgs = t.getMessages(), from = '';
    for(var i = msgs.length - 1; i >= 0 && !from; i--){
      var a = address(msgs[i].getFrom()).email;
      if((cfg.self || []).indexOf(a) < 0){ from = a; }
    }
    out.push({ thread_id: t.getId(), from: from });
  });
  return out;
}

function calendar_(name){
  var c = CalendarApp.getCalendarsByName(name)[0];
  if(!c && name === 'Claude'){ c = CalendarApp.getDefaultCalendar(); }
  return c || null;
}

/* Queued events: made once each. The event carries the queue key as a tag, so
   a run that made it and then failed to report finds it next time. */
function events_(queued){
  return (queued || []).map(function(a){
    try {
      var p = a.payload || {};
      var cal = calendar_(p.calendar);
      if(!cal){ throw new Error('no calendar named ' + p.calendar); }
      var start = new Date(p.start), end = new Date(p.end || p.start);
      if(isNaN(start.getTime())){ throw new Error('bad start'); }
      var near = cal.getEvents(new Date(start.getTime() - 864e5), new Date(end.getTime() + 864e5));
      var ev = near.filter(function(e){ return e.getTag('norns_key') === a.key; })[0];
      if(!ev){
        ev = p.all_day ? cal.createAllDayEvent(p.title, start)
                       : cal.createEvent(p.title, start, end, { location: p.location || '' });
        ev.setTag('norns_key', a.key);
      }
      return { id: a.id, ok: true, event_id: ev.getId() };
    } catch(e){
      return { id: a.id, ok: false, error: String(e && e.message || e).slice(0, 300) };
    }
  });
}

/* Open rows he has dealt with outside the page: the thread no longer carries
   the inbox (he filed or archived it himself, or it is gone), or its draft is
   gone (he sent or discarded it). Only in live mode, where mail waiting on him
   stays in the inbox until the row is crossed off. */
function gone_(rows){
  var out = [];
  (rows || []).forEach(function(r){
    try {
      if(r.draft){
        try { if(!GmailApp.getDraft(r.draft)){ out.push(r.id); return; } }
        catch(e){ out.push(r.id); return; }
      }
      if(r.thread){
        var t = GmailApp.getThreadById(r.thread);
        if(!t || !t.isInInbox()){ out.push(r.id); }
      }
    } catch(e){}
  });
  return out;
}

/* Invites waiting on him (60 days) and double bookings (30 days), across the
   five calendars. */
function calendarCheck_(){
  var now = new Date(), d30 = new Date(now.getTime() + 30 * 864e5), d60 = new Date(now.getTime() + 60 * 864e5);
  var invites = {}, timed = [];
  CALENDARS.forEach(function(name){
    var cal = calendar_(name);
    if(!cal){ return; }
    cal.getEvents(now, d60).forEach(function(e){
      var status = String(e.getMyStatus());
      var start = e.getStartTime().getTime(), end = e.getEndTime().getTime();
      var key = e.getId() + ':' + start;
      if(status === 'INVITED' && !invites[key]){
        invites[key] = { key: key, title: String(e.getTitle()).slice(0, 200), start: new Date(start).toISOString(),
                         all_day: e.isAllDayEvent(), cal: name };
      }
      if(start < d30.getTime()){
        timed.push({ uid: e.getId(), title: e.getTitle(), start: start, end: end,
                     allDay: e.isAllDayEvent(), declined: status === 'NO' });
      }
    });
  });
  return { invites: Object.keys(invites).map(function(k){ return invites[k]; }), clashes: clashes_(timed) };
}

/* True once an hour (Pacific clock hour). */
function hourly_(){
  var p = PropertiesService.getScriptProperties();
  var hour = Utilities.formatDate(new Date(), 'America/Los_Angeles', 'yyyy-MM-dd HH');
  if(p.getProperty('HOURLY') === hour){ return false; }
  p.setProperty('HOURLY', hour);
  return true;
}

/* Run once by hand when going live: Money/In and Money/Out become Money, and
   Save/Jobs becomes Jobs. Every thread keeps its mail and gains the new label;
   then the old labels go. Safe to run twice. */
function mergeLabels(){
  [['Money/In', 'Money'], ['Money/Out', 'Money'], ['Save/Jobs', 'Jobs']].forEach(function(pair){
    var old = GmailApp.getUserLabelByName(pair[0]);
    if(!old){ return; }
    var to = label_(pair[1]);
    for(var t = old.getThreads(0, 100); t.length; t = old.getThreads(0, 100)){
      to.addToThreads(t);
      old.removeFromThreads(t);
    }
    old.deleteLabel();
    Logger.log(pair[0] + ' merged into ' + pair[1]);
  });
}

/* Run once by hand (2026-11-11): Housing and Wedding become Save; Reading,
   which he never reads, goes to Spam. Safe to run twice;
   run it again while it logs "more left". Then the three labels can go. */
function retireLabels(){
  var save = label_('Save');
  var more = false, start = Date.now();
  ['Housing', 'Wedding', 'Reading'].forEach(function(name){
    var old = GmailApp.getUserLabelByName(name);
    if(!old || more){ return; }
    for(var t = old.getThreads(0, 100); t.length; t = old.getThreads(0, 100)){
      if(Date.now() - start > 300000){ more = true; return; }
      if(name === 'Reading'){
        old.removeFromThreads(t);
        GmailApp.moveThreadsToSpam(t);
      } else {
        save.addToThreads(t);
        old.removeFromThreads(t);
      }
    }
    Logger.log(name + ' done');
  });
  Logger.log(more ? 'more left: run retireLabels again' : 'all done');
}

/* The digest is sent to the hub itself, and the received copy can reach the inbox
   after digest() has archived the thread. Archive any Digest thread still there. */
function digestArchive_(){
  var label = label_('Digest');
  /* by subject, not by label: a copy that arrived unlabeled is filed too */
  var t = GmailApp.search('in:anywhere subject:"Norns digest" from:me to:me newer_than:2d', 0, 20);
  t.forEach(function(th){ th.addLabel(label); });
  var inbox = t.filter(function(th){ return th.isInInbox(); });
  if(inbox.length){ GmailApp.markThreadsRead(inbox); GmailApp.moveThreadsToArchive(inbox); }
}

function watch(){
  var lock = LockService.getScriptLock();
  if(!lock.tryLock(1000)){ return; }
  var applied = [], made = [], t0 = Date.now();
  try {
    digestArchive_();
    var cfg = call_({ op: 'pull' });
    cfg.self = (cfg.self || []).concat([Session.getEffectiveUser().getEmail().toLowerCase()]);
    applied = apply_(cfg.actions);
    made = events_(cfg.events);
    var back = unspam_(cfg);
    if(back.length){ call_({ op: 'unspam', threads: back }); }
    var s = scan_(cfg);
    var extra = {};
    if(hourly_()){
      if(cfg.mode === 'live'){ extra.gone = gone_(cfg.open_rows); }
      if(cfg.calendar_checks){ try { extra.calendar = calendarCheck_(); } catch(e){ extra.calendar_error = String(e && e.message || e).slice(0, 300); } }
    }
    var res = call_({ op: 'push', after: s.after, scanned: s.scanned,
                      items: s.items, messages: s.messages, applied: applied, events: made,
                      gone: extra.gone, calendar: extra.calendar, calendar_error: extra.calendar_error,
                      ms: Date.now() - t0 });
    if(cfg.mode === 'live' && res.sort && res.sort.mode === 'live'){
      var bad = apply_(file_(res.sort.decided)).filter(function(r){ return !r.ok; });
      if(bad.length){ throw new Error('Filing failed for ' + bad.length + ': ' + bad[0].error); }
    }
  } catch(e){
    /* tell the database so the page raises it, then fail so Google emails too */
    try { call_({ op: 'push', applied: applied, events: made, error: String(e && e.message || e), ms: Date.now() - t0 }); } catch(e2){}
    throw e;
  } finally {
    lock.releaseLock();
  }
}

if(typeof module !== 'undefined'){
  module.exports = { classify: classify, address: address, file_: file_,
                     clean_: clean_, auth_: auth_, clashes_: clashes_ };
}
