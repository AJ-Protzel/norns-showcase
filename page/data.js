/* ==========================================================================
   DATA: the transaction store, sign-in, and the one call. Pages and
   cards are drawn by layout.js.

   This file is shared by every page, so it is the one to leave alone when
   working on a single card. It loads first: TE has to exist before the
   page modules subscribe to it, and draw() runs only after page_data()
   answers, by which time they are all defined.
   ========================================================================== */
window.NORNS_VERSION = '1.0.0';
/* ---- the transaction rows ----
   TE holds the rows page_data() returned and hands them to everything that
   draws money: the money card and the Budget card. Transfers are dropped
   outright: a card payment is money already counted when the charges it
   settles posted. */
var TE = (function(){
  var base = [], subs = [];

  function normalize(list){
    return (list || []).map(function(r){
      return {
        id:   (r.id === undefined || r.id === null) ? '' : String(r.id),
        date: String(r.date || ''),
        desc: String(r.desc || ''),
        cat:  r.cat || 'uncategorized',
        amt:  Number(r.amt) || 0,
        manual: r.manual === true,
        card: String(r.card || ''),
        kind: String(r.kind || '')
      };
    }).filter(function(r){ return r.date.length >= 7; });
  }

  function slug(s){
    return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  /* Which row's editor is open, kept across the rebuild a reload causes. */
  function keyOf(r){ return 't:' + r.id; }

  /* How many charges carry this name, so the editor can say what "all of
     them" means before it is picked. */
  function countByName(desc){
    var k = slug(desc), n = 0;
    for(var i = 0; i < base.length; i++){
      if(slug(base[i].desc) === k){ n++; }
    }
    return n;
  }

  function rows(){
    return base.filter(function(r){ return r.cat !== 'transfer'; });
  }

  return {
    CATS: ['dining','grocery','shopping','utility','gas','travel','transfer',
           'income'],
    rows: rows,
    keyOf: keyOf,
    countByName: countByName,
    /* An empty result is ignored on purpose: the page keeps what it has
       rather than blanking. */
    setRows: function(list){
      if(!list || !list.length){ return false; }
      base = normalize(list);
      for(var i = 0; i < subs.length; i++){ subs[i](); }
      return true;
    },
    subscribe: function(fn){ subs.push(fn); }
  };
})();

/* ==========================================================================
   DEMO DATA: this copy has no sign-in and no database.

   The live site is static too, but signs in and calls page_data(): a
   security-definer Postgres function that refuses anyone without a session
   and returns every card's rows as one JSON object, with every write going
   through its own function (database/functions.sql). Here TEDEMO() in
   demo-data.js builds objects of the same shapes for an invented household,
   and TERPC below answers the same calls against them, checked the way the
   database checks them, so every card runs unchanged. Nothing is saved: a
   reload or "Reset the demo" in Settings starts over.
   ========================================================================== */
(function(){
  function $(id){ return document.getElementById(id); }

  var state = window.TEDEMO();
  var layout = null;

  function problem(text){
    $('err').textContent = text || '';
    $('err').hidden = !text;
  }
  function byId(list, id){
    for(var i = 0; i < (list || []).length; i++){
      if(String(list[i].id) === String(id)){ return list[i]; }
    }
    return null;
  }
  function copy(o){ return JSON.parse(JSON.stringify(o)); }
  function todayIso(){
    return new Date().toLocaleDateString('en-CA', {timeZone: 'America/Los_Angeles'});
  }

  /* the layout a first visit starts with: every live card on its page,
     in the order the card list gives (the live app saves one per user) */
  function startLayout(){
    var pages = {}, n = 0;
    TEDEMOPAGES.forEach(function(p){ pages[p.id] = {id: p.id, name: p.name, slots: []}; });
    state.cards.forEach(function(c){
      if(c.kind !== 'card' || c.status !== 'live' || c.sort < 0 || !pages[c.page]){ return; }
      n++;
      pages[c.page].slots.push({id: 's' + n, w: [{id: 'c' + n, t: c.id}]});
    });
    return {v: 1, pages: TEDEMOPAGES.map(function(p){ return pages[p.id]; })};
  }

  /* every call the page makes */
  var RPC = {
    page_data: function(){ return copy(state.data); },
    page_cards: function(){ return copy(state.cards); },
    page_layout_get: function(){ return layout || startLayout(); },
    page_layout_set: function(a){ layout = a.p_layout; return null; },
    page_monarch_data: function(){ return copy(state.monarch); },
    page_highlights: function(){ return copy(state.highlights); },
    page_highlight_dismiss: function(a){
      state.highlights = state.highlights.filter(function(r){ return r.sender !== a.p_sender; });
      return null;
    },
    page_push_subscribe: function(){ return null; },
    page_setting_set: function(a){ state.data.settings[a.p_key] = a.p_value; return null; },
    page_todo_add: function(a){
      var text = String(a.p_text || '').trim();
      if(!text || text.length > 200){ throw 'a to-do is 1 to 200 characters'; }
      var id = state.next_id++;
      state.data.todos.push({id: id, text: text, done: false, detail: null});
      return id;
    },
    page_todo_set: function(a){
      var d = state.data;
      var t = byId(d.actions, a.p_id) || byId(d.todos, a.p_id) || byId(d.backlog, a.p_id);
      if(t){ t.done = !!a.p_done; if(a.p_file_to){ t.file_to = a.p_file_to; } }
      return null;
    },
    page_todo_feedback: function(a){
      var t = byId(state.data.actions, a.p_id);
      if(t){ t.verdict = a.p_verdict || null; t.note = a.p_note || null; }
      return null;
    },
    page_settlement_set: function(a){
      if(state.data.settlement_statuses.indexOf(a.p_status) === -1){ throw 'invalid status'; }
      var r = byId(state.data.settlements, a.p_id);
      if(r){ r.status = a.p_status; }
      return null;
    },
    page_rename: function(a){
      var name = String(a.p_name || '').trim();
      if(!name || name.length > 80){ throw 'a name is 1 to 80 characters'; }
      var list = state.data.transactions, t = byId(list, a.p_txn_id);
      if(!t){ throw 'no transaction ' + a.p_txn_id; }
      var from = t.desc, n = 0;
      list.forEach(function(x){
        if(x === t || (a.p_whole_merchant && x.desc === from)){
          x.desc = name; x.cat = a.p_category; n++;
        }
      });
      return n;
    },
    page_txn_delete: function(a){
      var t = byId(state.data.transactions, a.p_id);
      if(!t || !t.manual){ throw 'only a charge typed in by hand can be deleted'; }
      state.data.transactions = state.data.transactions.filter(function(x){ return x !== t; });
      return null;
    },
    page_subscription_set: function(a){
      if(a.p_value != null && a.p_value !== 'yes' && a.p_value !== 'no'){
        throw 'subscription is yes, no or null';
      }
      if(a.p_value == null){ delete state.data.sub_flags[a.p_name]; }
      else { state.data.sub_flags[a.p_name] = a.p_value; }
      return null;
    },
    page_bills: function(){
      return copy(state.bills.filter(function(b){ return !b.paid; })
        .sort(function(x, y){ return x.due < y.due ? -1 : x.due > y.due ? 1 : x.id - y.id; }));
    },
    page_bill_add: function(a){
      var name = String(a.p_name || '').trim();
      if(!name){ throw 'a bill needs a name'; }
      if(!a.p_due){ throw 'a bill needs a due date'; }
      state.bills.push({id: state.next_id++, name: name, amt: a.p_amount == null ? null : Number(a.p_amount),
                        due: a.p_due, repeat: a.p_repeat || null});
      return null;
    },
    page_bill_paid: function(a){
      var b = byId(state.bills, a.p_id);
      if(!b){ return null; }
      /* a repeating bill rolls to its next due date, as the database does */
      if(b.repeat === 'monthly' || b.repeat === 'yearly'){
        var p = b.due.split('-').map(Number);
        var d = new Date(p[0] + (b.repeat === 'yearly' ? 1 : 0), p[1] - 1 + (b.repeat === 'monthly' ? 1 : 0), p[2]);
        b.due = d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
      } else { b.paid = true; }
      return null;
    },
    page_bill_remove: function(a){
      state.bills = state.bills.filter(function(b){ return String(b.id) !== String(a.p_id); });
      return null;
    },
    page_mailcheck: function(){ return copy(state.mailcheck); },
    page_mailcheck_ok: function(a){
      var ids = (a.p_ids || []).map(String);
      state.mailcheck = state.mailcheck.filter(function(r){ return ids.indexOf(String(r.id)) === -1; });
      return null;
    },
    page_mailcheck_flag: function(a){
      state.mailcheck = state.mailcheck.filter(function(r){ return String(r.id) !== String(a.p_id); });
      return null;
    }
  };

  window.TERPC = function(name, args, done){
    setTimeout(function(){
      if(!RPC[name]){ done('the demo has no ' + name); return; }
      try { done(null, RPC[name](args || {})); }
      catch(e){ done(String(e)); }
    }, 120);
  };

  window.TESAVE = function(d, done){
    window.TERPC('page_rename', {
      p_txn_id: Number(d.txn_id), p_name: d.name,
      p_category: d.cat, p_whole_merchant: d.whole
    }, function(err){
      done(err);
      if(!err){ load(); }
    });
  };

  function draw(d){
    problem('');
    var txns = d.transactions || [], accounts = d.accounts || {};
    var kinds = d.account_kinds || {};
    txns.forEach(function(t){
      t.card = accounts[String(t.acct)] || '';
      t.kind = kinds[String(t.acct)] || '';
    });
    if(window.TEREC){ TEREC.setFlags(d.sub_flags); }
    TE.setRows(txns);

    if(window.TEBUDGET){ TEBUDGET.set(d.settings); }
    TEJOBS.set(d.jobs);
    TEHIGH.load();
    TEMC.load();
    TESETTLE.set(d.settlements, d.settlement_statuses);
    TECRED.set(d.credits, d.credit_postings);
    TETODO.set(d.todos, d.backlog);

    TEACT.setItems(d.actions, d.problems);
    TEUSAGE.set(d.usage);
    if(window.TEHEALTH){ TEHEALTH.synced(d.synced); }
    if(window.TEBILLS){ TEBILLS.load(); }
    TEBADGE.push(d.push_key);
    if(window.TECARDS){ TECARDS.load(); }
  }
  function load(done){
    window.TERPC('page_data', {}, function(err, d){
      if(err){ problem(err); } else { draw(d); }
      if(done){ done(); }
    });
  }

  document.addEventListener('gesturestart', function(ev){ ev.preventDefault(); });

  window.TEDEV = {start: function(userId, d){ TELAYOUT.start(userId); draw(d); }};

  /* what Settings needs: there is no account to change, and signing out
     starts the demo over */
  window.TEAPP = {
    sb: {auth: {updateUser: function(){
      return Promise.resolve({error: {message: 'The demo has no account; nothing was changed.'}});
    }}},
    url: '', key: '', reload: load,
    isOwner: function(){ return true; },
    signOut: function(){
      state = window.TEDEMO();
      layout = null;
      try { localStorage.removeItem('te.cards'); } catch(e){}
      TELAYOUT.start('demo');
      load();
      window.scrollTo({top: 0});
    }
  };

  /* after every script has run, so the layout and the cards exist first */
  function begin(){
    $('signin').hidden = true;
    $('app').hidden = false;
    TELAYOUT.start('demo');
    load();
  }
  if(document.readyState === 'loading'){
    document.addEventListener('DOMContentLoaded', begin);
  } else {
    begin();
  }
})();
