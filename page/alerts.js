/* ==========================================================================
   ALERTS: requires action, to do, settlements and job tracking, each a
   widget (layout.js), and the badge and push buttons over the first page.

   The first two are both norns_alerts_todos, told apart by list. Writes go
   through TERPC, which data.js owns.
   ========================================================================== */

/* ---- a link to one email ----
   On an iPhone or iPad the Gmail app opens on the thread (its googlegmail://
   scheme; an id it cannot find still opens the app). Anywhere else, Gmail on
   the web. */
function gmailLink(thread){
  var ios = /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return ios ? 'googlegmail:///cv=' + encodeURIComponent(thread)
             : 'https://mail.google.com/mail/#all/' + encodeURIComponent(thread);
}

/* ---- the home-screen badge ----
   The red number on the icon: open Requires Action items only, the same count
   that card shows. To-dos count toward nothing here.
   iOS draws it only for the home-screen
   app, and only once notifications are allowed, so the button above the cards
   has a button for it, tapped as iOS requires. The number changes when the app is
   open, and with every push from the mail watch while it is closed.

   Push: once the database has a push key, the home-screen app registers
   sw.js and, the first time on each phone, shows one button to subscribe;
   iOS wants that from a tap. An existing subscription is sent again on each
   launch, so one the database dropped comes back by itself. */
var TEBADGE = (function(){
  var parts = {}, lastKey = null;
  var sw = document.getElementById('notifySwitch');
  function isOff(){ try { return localStorage.getItem('te_notify') === 'off'; } catch(e){ return false; } }
  function remember(off){ try { localStorage.setItem('te_notify', off ? 'off' : 'on'); } catch(e){} }
  var ask = document.getElementById('badgeAsk');
  var pushAsk = document.getElementById('pushAsk');
  var pushTried = false;
  var home = window.navigator.standalone === true ||
    (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
  var able = home && 'setAppBadge' in navigator && 'Notification' in window;

  function paint(){
    if(!able){ return; }
    var n = 0;
    if(!isOff()){ for(var k in parts){ n += parts[k]; } }
    try {
      (n ? navigator.setAppBadge(n) : navigator.clearAppBadge())
        .catch(function(){});
    } catch(e){}
  }

  /* Two buttons in Settings, each showing where it stands: the icon count
     (needs notification permission) and push alerts (needs permission and a
     subscription). Both are always there; once on they read as on. */
  var pushable = home && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  var regP = null, subbed = false;
  function perm(){ return 'Notification' in window ? Notification.permission : 'denied'; }
  function setBtn(b, text, on, disabled){
    b.textContent = text;
    b.disabled = !!disabled;
    b.classList.toggle('is-on', !!on);
  }
  function refresh(){
    var off = isOff();
    if(!able){ setBtn(ask, 'Icon count needs the Home Screen app', false, true); }
    else if(off){ setBtn(ask, 'Show count on app icon', false, true); }
    else if(perm() === 'granted'){ setBtn(ask, 'Icon count is on', true, true); }
    else if(perm() === 'denied'){ setBtn(ask, 'Icon count is blocked in iOS Settings', false, true); }
    else { setBtn(ask, 'Show count on app icon', false, false); }
    if(!pushable){ setBtn(pushAsk, 'Push notifications need the Home Screen app', false, true); }
    else if(off){ setBtn(pushAsk, 'Enable push notifications', false, true); }
    else if(subbed){ setBtn(pushAsk, 'Push notifications are on', true, true); }
    else if(perm() === 'denied'){ setBtn(pushAsk, 'Push notifications are blocked in iOS Settings', false, true); }
    else if(!regP || !lastKey){ setBtn(pushAsk, 'Enable push notifications', false, true); }
    else { setBtn(pushAsk, 'Enable push notifications', false, false); }
  }

  ask.addEventListener('click', function(){
    Notification.requestPermission().then(function(){ paint(); refresh(); }, refresh);
  });

  function keyBytes(s){
    var b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
    var out = new Uint8Array(b.length);
    for(var i = 0; i < b.length; i++){ out[i] = b.charCodeAt(i); }
    return out;
  }
  function save(sub){
    var j = sub.toJSON();
    window.TERPC('page_push_subscribe', {
      p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth
    }, function(){});
  }
  function push(key){
    if(key){ lastKey = key; }
    if(isOff()){ return; }
    if(pushTried || !key || !home || !('serviceWorker' in navigator) || !('PushManager' in window)){
      return;
    }
    pushTried = true;
    navigator.serviceWorker.register('sw.js').catch(function(){});
    navigator.serviceWorker.ready.then(function(reg){
      regP = reg;
      return reg.pushManager.getSubscription().then(function(sub){
        if(sub){ save(sub); subbed = true; }
        refresh();
      });
    }).catch(function(){});
  }
  /* a tap, as iOS requires */
  pushAsk.addEventListener('click', function(){
    if(!regP || !lastKey){ return; }
    Notification.requestPermission().then(function(p){
      if(p !== 'granted'){ refresh(); return; }
      return regP.pushManager.subscribe({
        userVisibleOnly: true, applicationServerKey: keyBytes(lastKey)
      }).then(function(s){ save(s); subbed = true; paint(); refresh(); });
    }).catch(function(){
      pushAsk.textContent = 'Could not turn on. Tap to try again.';
    });
  });

  /* The switch: off clears the icon number and drops this phone's push
     subscription (the database forgets it on the next send); on brings the
     buttons back. Kept on this device only. */
  function flip(off){
    remember(off);
    sw.setAttribute('aria-checked', String(!off));
    if(off){
      subbed = false;
      paint();
      if('serviceWorker' in navigator){
        navigator.serviceWorker.getRegistration().then(function(reg){
          return reg && reg.pushManager.getSubscription();
        }).then(function(sub){ return sub && sub.unsubscribe(); }).catch(function(){});
      }
    } else {
      pushTried = false;
      push(lastKey);
      paint();
    }
    refresh();
  }
  if(sw){
    sw.setAttribute('aria-checked', String(!isOff()));
    sw.addEventListener('click', function(){ flip(sw.getAttribute('aria-checked') === 'true'); });
  }
  refresh();

  return {
    set: function(part, n){ parts[part] = n; paint(); },
    push: push
  };
})();

/* ---- free-plan headroom ----
   Two quiet lines, shown at the foot of Settings (settings.js): Cloudflare Pages builds left this month and
   database space left, both against the free plans. The build count comes
   from the newest bank sweep; the size is read live. No history is kept. */
var TEUSAGE = (function(){
  var lines = [];
  return {
    set: function(u){
      if(!u){ lines = []; return; }
      var bits = [], cf = u.cloudflare;
      if(cf && cf.limit != null){
        bits.push('Cloudflare ' + (cf.limit - cf.used) + '/' + cf.limit + ' builds left');
      } else {
        bits.push('Cloudflare builds unknown' + (cf && cf.error ? ' (' + cf.error + ')' : ''));
      }
      if(u.db_bytes != null){
        var mb = function(b){ return Math.round(b / 1048576); };
        bits.push('Supabase ' + mb(u.db_limit - u.db_bytes) + '/' + mb(u.db_limit) + ' MB left');
      }
      lines = bits;
    },
    lines: function(){ return lines.slice(); }
  };
})();

/* ---- requires action ----
   Claude's list for him, in norns_alerts_todos. The 10am sweep and the mail
   watch raise the items; a tap crosses one off; within about 10 minutes the
   mail watch does what crossing it means (files the email, moves a bill to
   Money) and clears it. Items with a deadline come first. Problems sit above the
   items, then charges with no category. Both are worked out on every load
   and clear themselves once fixed, so they cannot be crossed off. */
var TEACT = (function(){
  var I = TEW.list();
  var data = {actions: [], problems: [], credits: [], uncats: []};
  var TAGS = { draft: 'Draft', mail: 'Mail', no_time: 'No time', bill: 'Bill',
               interview: 'Interview', invite: 'Invite', event_added: 'Added',
               double_booking: 'Clash', subscription: 'Subscription', followup: 'Follow up' };
  /* The bank feed, the mail watch and mail reading are System Health: a
     card at the foot of Settings (health.js), not rows here. */
  var HEALTH = {Extract: true, Bank: true, Watch: true};
  /* A crossed-off email that wanted a reply goes to Save unless he picks
     Spam; everything else already knows where it goes. */
  var CHOOSE = { mail: true, draft: true };

  /* Claude's items and problems are raised only by a Requires Action card on
     a page. Categorize never depends on a card: it comes up whenever there
     is something to sort. */
  function active(){ return I.size() > 0; }
  function creditsOn(){ return TECRED.active() ? data.credits : []; }

  /* what the card itself lists: problems and Claude's open items */
  function actCount(){
    if(!active()){ return 0; }
    return data.problems.length
      + data.actions.filter(function(a){ return !a.done; }).length;
  }

  /* The badge counts only what a card shows, so it is the card's count.
     Uncategorized charges and Credits Ending stay off it, and
     with no Requires Action card on the page there is no badge at all. */
  function openCount(){ return I.size() ? actCount() : 0; }

  function tag(text){
    var t = document.createElement('span');
    t.className = 'tag';
    t.textContent = text;
    return t;
  }

  function words(text, detail){
    var body = document.createElement('span');
    body.className = 'act-body';
    var main = document.createElement('span');
    main.className = 'todo-text';
    main.textContent = text;
    body.appendChild(main);
    if(detail){
      var sm = document.createElement('span');
      sm.className = 'txn-meta';
      sm.textContent = detail;
      body.appendChild(sm);
    }
    return body;
  }

  function problem(p){
    var li = document.createElement('li');
    li.className = 'act-problem';
    li.appendChild(tag(p.tag));
    li.appendChild(words(p.txt, p.detail));
    return li;
  }

  /* One of Claude's items. Its state lives on the row itself, so a tap in
     one copy of the card shows in every copy. */
  function item(a){
    var li = document.createElement('li');
    var b = document.createElement('button');
    b.type = 'button';
    var box = document.createElement('span');
    box.className = 'todo-box';
    box.setAttribute('aria-hidden', 'true');
    box.textContent = '\u2713';
    var main = document.createElement('span');
    main.className = 'act-main';
    /* the mail watch's own rows say New until the 10am sweep reads them */
    main.appendChild(tag(a.watch ? 'New' : (TAGS[a.kind] || a.kind)));
    var body = words(a.text, a.detail);
    if(a.due){
      var due = new Date(a.due);
      var when = document.createElement('span');
      when.className = 'act-due' + (due - Date.now() < 864e5 ? ' soon' : '');
      when.textContent = 'Due ' + due.toLocaleString('en-US', {
        weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
      });
      body.insertBefore(when, body.children[1] || null);
    }
    main.appendChild(body);
    b.appendChild(box);
    b.appendChild(main);
    li.appendChild(b);

    b.className = 'todo-item' + (a.done ? ' done' : '');
    b.setAttribute('aria-pressed', String(!!a.done));
    function fileTo(){ return a.file_to === 'Spam' || a.file_to === 'Trash' ? 'Spam' : 'Save'; }

    /* back() undoes the change on screen if the write fails */
    function send(back){
      window.TERPC('page_todo_set', {
        p_id: Number(a.id), p_done: !!a.done, p_file_to: CHOOSE[a.kind] ? fileTo() : null
      }, function(err){ if(err){ back(); drawAll(); } });
    }

    if(CHOOSE[a.kind]){
      var pick = document.createElement('div');
      pick.className = 'file-pick';
      pick.hidden = !a.done;
      var lab = document.createElement('span');
      lab.className = 'file-lab';
      lab.textContent = 'Then to';
      pick.appendChild(lab);
      ['Save', 'Spam'].forEach(function(where){
        var c = document.createElement('button');
        c.type = 'button';
        c.className = 'file-opt';
        c.textContent = where;
        c.setAttribute('aria-pressed', String(where === fileTo()));
        c.addEventListener('click', function(){
          if(where === fileTo()){ return; }
          var was = a.file_to;
          a.file_to = where;
          drawAll();
          send(function(){ a.file_to = was; });
        });
        pick.appendChild(c);
      });
      li.appendChild(pick);

      /* Teaching the mail sorter: a verdict on the sender (Spam also moves it
         to Gmail Spam) and a free note Claude reads, for what it should do with it. */
      var teach = document.createElement('div');
      teach.className = 'file-pick teach';
      teach.hidden = !a.done;
      [['spam', 'Spam'], ['quiet', 'Ignore'], ['important', 'Important']].forEach(function(o){
        var c = document.createElement('button');
        c.type = 'button';
        c.className = 'file-opt';
        c.textContent = o[1];
        c.setAttribute('aria-pressed', String(a.verdict === o[0]));
        c.addEventListener('click', function(){
          var was = a.verdict, wasTo = a.file_to;
          a.verdict = was === o[0] ? null : o[0];
          if(a.verdict === 'spam'){ a.file_to = 'Spam'; }
          else if(fileTo() === 'Spam' && a.verdict){ a.file_to = 'Save'; }
          drawAll();
          window.TERPC('page_todo_feedback', {p_id: Number(a.id), p_verdict: a.verdict || '', p_note: a.note || null},
            function(err){ if(err){ a.verdict = was; a.file_to = wasTo; drawAll(); } });
        });
        teach.appendChild(c);
      });
      li.appendChild(teach);

      var nb = document.createElement('div');
      nb.className = 'teach-note';
      nb.hidden = !a.done;
      var box2 = document.createElement('input');
      box2.type = 'text';
      box2.maxLength = 500;
      box2.autocomplete = 'off';
      box2.placeholder = 'Tell Claude: what it is, how much it matters, what to do';
      box2.value = a.note || '';
      box2.setAttribute('aria-label', 'Note to Claude about ' + a.text);
      var sv = document.createElement('button');
      sv.type = 'button';
      sv.className = 'file-opt';
      sv.textContent = a.note ? 'Saved' : 'Send';
      function saveNote(){
        var txt = box2.value.replace(/^\s+|\s+$/g, '');
        if(txt === (a.note || '')){ return; }
        var was = a.note;
        a.note = txt || null;
        sv.textContent = txt ? 'Saved' : 'Send';
        window.TERPC('page_todo_feedback', {p_id: Number(a.id), p_verdict: a.verdict || '', p_note: txt || null},
          function(err){ if(err){ a.note = was; sv.textContent = 'Failed'; } });
      }
      sv.addEventListener('click', saveNote);
      box2.addEventListener('blur', saveNote);
      box2.addEventListener('input', function(){ sv.textContent = 'Send'; });
      nb.appendChild(box2);
      nb.appendChild(sv);
      li.appendChild(nb);
    }

    b.addEventListener('click', function(){
      a.done = !a.done;
      drawAll();
      send(function(){ a.done = !a.done; });
    });
    return li;
  }

  /* A settled charge with no category. The name field starts as the bank's
     name and can be changed first; a tap picks a category, and Save writes
     the name and category for the whole merchant so its future
     charges arrive categorized and never land here again. TESAVE reads every
     row again afterwards, which redraws this list without the row. */
  var SPEND = ['dining','grocery','shopping','utility','gas','travel','transfer'];
  var MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

  function chip(text, on, click){
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'file-opt';
    b.textContent = text;
    b.setAttribute('aria-pressed', String(!!on));
    b.addEventListener('click', click);
    return b;
  }

  function uncat(r){
    var li = document.createElement('li');
    li.className = 'act-uncat';
    var head = document.createElement('div');
    head.className = 'act-main';
    head.appendChild(tag('No category'));
    var p = r.date.split('-');
    head.appendChild(words(r.desc, '$' + (-r.amt).toFixed(2) + ' · '
      + MON[(+p[1]) - 1] + ' ' + (+p[2]) + (r.card ? ' · ' + r.card : '')));
    li.appendChild(head);

    var name = document.createElement('input');
    name.className = 'uncat-name';
    name.type = 'text';
    name.value = r.desc;
    name.maxLength = 80;
    name.autocomplete = 'off';
    name.setAttribute('aria-label', 'Name for ' + r.desc);
    li.appendChild(name);

    var cat = '', busy = false;
    var save = document.createElement('button');

    var pick = document.createElement('div');
    pick.className = 'file-pick cat-pick';
    var catBtns = SPEND.map(function(c){
      var b = chip(c, false, function(){
        if(busy){ return; }
        cat = c;
        catBtns.forEach(function(x){
          x.setAttribute('aria-pressed', String(x === b));
        });
        save.disabled = false;
      });
      pick.appendChild(b);
      return b;
    });
    li.appendChild(pick);

    var acts = document.createElement('div');
    acts.className = 'uncat-acts';
    save.type = 'button';
    save.className = 'uncat-save';
    save.textContent = 'Save';
    save.disabled = true;
    var msg = document.createElement('span');
    msg.className = 'file-lab';
    acts.appendChild(save);
    acts.appendChild(msg);
    li.appendChild(acts);

    save.addEventListener('click', function(){
      if(busy || !cat){ return; }
      busy = true;
      save.disabled = true;
      li.setAttribute('aria-busy', 'true');
      msg.textContent = 'Saving…';
      var clean = name.value.replace(/^\s+|\s+$/g, '') || r.desc;
      window.TESAVE({ txn_id: r.id, name: clean, cat: cat, whole: true }, function(err){
        if(!err){ return; }
        busy = false;
        save.disabled = false;
        li.removeAttribute('aria-busy');
        msg.textContent = 'Could not save.';
      });
    });
    return li;
  }

  /* The card never hides itself. An empty card cannot be told from one that
     failed to load, so the all-clear line stands in its place instead. */
  function draw(v){
    v.list.textContent = '';
    data.problems.forEach(function(p){ v.list.appendChild(problem(p)); });
    data.actions.forEach(function(x){ v.list.appendChild(item(x)); });
    var open = actCount(), any = v.list.children.length;
    v.count.textContent = String(open);
    v.count.hidden = open === 0;   /* the all-clear line says it, so no pill reads "clear" */
    v.list.hidden = any === 0;
    v.clear.hidden = any !== 0;
  }
  function drawAll(){
    I.each(draw);
    var n = openCount();
    TEW.signal('alerts.action', {dot: n > 0, badge: n});
    sheets.sync();
  }
  /* a card added or taken off a page changes what counts */
  document.addEventListener('telayout', function(){ drawAll(); });

  /* ---- the two sheets ----
     Credits Ending drops from the top and Categorize rises from the bottom, both
     when the app opens and only if there is something in them. Each has an x
     that closes it until the next open; nothing is lost, the badge still counts
     the charges in Categorize. They are the page's, not cards: one of each however many
     cards there are, and edit mode hides them. A charge saved from Categorize
     reads every row again, which brings the next one up. Categorize also rises
     again each time the app is brought back to the front; otherwise they do not
     open by themselves, and a small button says how many charges are left to
     sort, so one that arrives later is not missed. */
  function mk(tag, cls, text){
    var e = document.createElement(tag);
    if(cls){ e.className = cls; }
    if(text != null){ e.textContent = text; }
    return e;
  }

  var sheets = (function(){
    var st = {auto: false, top: false, bot: false, idx: 0, shown: null};
    var back = mk('div', 'sheet-back');
    var top = mk('section', 'sheet sheet-top away');
    var bot = mk('section', 'sheet sheet-bot away');
    var pill = mk('button', 'sheet-pill');
    back.hidden = top.hidden = bot.hidden = pill.hidden = true;
    pill.type = 'button';

    function head(title, sub){
      var h = mk('div', 'sheet-head');
      var t = mk('div', 'sheet-title');
      t.appendChild(mk('h2', null, title));
      var n = mk('span', 'sheet-sub', sub);
      t.appendChild(n);
      var x = mk('button', 'sheet-x', '×');
      x.type = 'button';
      x.setAttribute('aria-label', 'Close until the next time the app opens');
      h.appendChild(t);
      h.appendChild(x);
      return {el: h, sub: n, x: x};
    }
    var th = head('Credits ending', ''), tb = mk('div', 'sheet-body');
    top.appendChild(th.el); top.appendChild(tb);
    var bh = head('Categorize', ''), bb = mk('div', 'sheet-body');
    var bTitle = bh.el.querySelector('h2');
    var skip = mk('button', 'file-opt sheet-skip', 'Skip');
    skip.type = 'button';
    bh.el.insertBefore(skip, bh.x);
    bot.appendChild(bh.el); bot.appendChild(bb);
    [back, top, bot, pill].forEach(function(e){ document.body.appendChild(e); });

    function slide(el, on){
      if(on){
        el.hidden = false;
        void el.offsetWidth;   /* so the slide starts from where it was drawn */
        el.classList.remove('away');
      } else {
        el.classList.add('away');
        setTimeout(function(){ if(el.classList.contains('away')){ el.hidden = true; } }, 220);
      }
    }
    function chrome(){
      back.hidden = !(st.top || st.bot);
      pill.hidden = st.bot || !queue().length;
    }
    function openTop(){ st.top = true; slide(top, true); chrome(); drawTop(); }
    function closeTop(){ st.top = false; slide(top, false); chrome(); }
    function openBot(){ st.bot = true; st.shown = null; slide(bot, true); chrome(); drawBot(); }
    function closeBot(){ st.bot = false; slide(bot, false); chrome(); }

    /* a tap on a credit goes to the first page holding the Credits card */
    function toCredits(){
      var L = window.TELAYOUT && TELAYOUT.get();
      var p = L && L.pages.filter(function(pg){
        return (pg.slots || []).some(function(s){
          return s.w.some(function(w){ return w.t === 'balance.credits'; });
        });
      })[0];
      closeTop();
      if(p){ TELAYOUT.show(p.id); }
    }

    function drawTop(){
      var list = creditsOn();
      th.sub.textContent = list.length + (list.length === 1 ? ' to use' : ' to use');
      tb.textContent = '';
      list.forEach(function(c){
        var b = mk('button', 'sheet-credit');
        b.type = 'button';
        b.appendChild(words(c.name, '$' + (c.left % 1 ? c.left.toFixed(2) : c.left) + ' left · '
          + c.card + ' · ' + (c.days === 1 ? '1 day' : c.days + ' days') + ', ends ' + c.ends));
        b.addEventListener('click', toCredits);
        tb.appendChild(b);
      });
    }

    /* the bottom sheet's queue: charges with no category */
    function queue(){
      return data.uncats.map(function(r){ return {k: 'c' + r.id, r: r}; });
    }
    function drawBot(){
      var list = queue();
      if(st.idx >= list.length){ st.idx = 0; }
      var q = list[st.idx];
      bTitle.textContent = 'Categorize';
      bh.sub.textContent = (st.idx + 1) + ' of ' + list.length;
      skip.hidden = list.length < 2;
      /* the same row stays as it is, so a half-typed name survives a refresh */
      if(st.shown === q.k && bb.firstChild){ return; }
      st.shown = q.k;
      bb.textContent = '';
      bb.appendChild(uncat(q.r));
    }

    /* Coming back to the app counts as opening it: the Categorize sheet rises
       again once the fresh read lands, if charges are left. The flag lapses
       after a few seconds so a charge that arrives later gets only the pill. */
    var again = 0;
    document.addEventListener('visibilitychange', function(){
      again = document.hidden ? 0 : Date.now() + 8000;
    });

    th.x.addEventListener('click', closeTop);
    bh.x.addEventListener('click', closeBot);
    skip.addEventListener('click', function(){ st.idx++; st.shown = null; drawBot(); });
    pill.addEventListener('click', openBot);

    return {
      /* spam arrives just after the page opened: bring the bottom sheet up for it */
      reopen: function(){ if(!st.bot && queue().length && !document.body.classList.contains("editing")){ openBot(); } },
      sync: function(){
        var editing = document.body.classList.contains('editing');
        /* wait for the layout: which sheets may open depends on the cards */
        if(!st.auto && window.TELAYOUT && TELAYOUT.get()){
          st.auto = true;
          if(!editing){
            if(creditsOn().length){ openTop(); }
            if(queue().length){ openBot(); }
          }
        }
        if(again && Date.now() > again){ again = 0; }
        if(again && st.auto && !editing && !st.bot && queue().length){
          again = 0;
          openBot();
        }
        if(st.top){ creditsOn().length ? drawTop() : closeTop(); }
        if(st.bot){ queue().length ? drawBot() : closeBot(); }
        pill.textContent = queue().length + ' to sort';
        chrome();
      }
    };
  })();

  function setItems(actions, problems){
    data.actions = (actions || []).slice();
    var all = (problems || []).slice();
    data.problems = all.filter(function(p){ return !HEALTH[p.tag]; });
    if(window.TEHEALTH){ TEHEALTH.set(all.filter(function(p){ return HEALTH[p.tag]; })); }
    /* called after TECRED.set, so the credits are already worked out */
    data.credits = TECRED.due();
    data.uncats = TE.rows().filter(function(r){
      return r.cat === 'uncategorized' && r.amt < 0;
    });
    drawAll();
    document.dispatchEvent(new Event('teactions'));
  }
  document.addEventListener('tebills', function(){ drawAll(); });

  var SAMPLE = {problems: [], uncats: [],
    credits: [{name: 'Dining', card: 'Gold', left: 10, days: 3, ends: 'soon'}],
    actions: [{id: 0, kind: 'bill', text: 'Pay the water bill', detail: '$42'},
              {id: 0, kind: 'mail', text: 'Reply to Sam about Saturday'}]};

  TEW.define('alerts.action', {type: 'Requires Action', version: 'List', title: 'Action Items: Mail, Bills and Jobs', tab: 'Requires Action', push: true,
    mount: function(root, c){
      var v = {list: c.r('list'), count: c.r('count'), clear: c.r('clear')};
      if(c.sample){
        TEW.swap(function(){ return data; }, function(o){ data = o; }, SAMPLE, function(){ draw(v); });
        return;
      }
      draw(v);
      return I.add(v);
    }});
  return { setItems: setItems,
           /* the open bill items the mail raised, for the Bills Due card */
           bills: function(){ return data.actions.filter(function(a){ return a.kind === 'bill' && !a.done; }); } };
})();

/* One to-do row, shared by To Do and Backlog. A tap crosses it off on screen
   at once and writes after; a failed write puts it back. The state is kept
   on the row, and after() redraws every copy of the card. */
function todoRow(t, after){
  var li = document.createElement('li');
  var b = document.createElement('button');
  b.type = 'button';
  var box = document.createElement('span');
  box.className = 'todo-box';
  box.setAttribute('aria-hidden', 'true');
  box.textContent = '\u2713';
  var text = document.createElement('span');
  text.className = 'todo-text';
  text.textContent = t.text;
  b.appendChild(box);
  if(t.detail){
    /* the line under it: where he left off, numbers, steps */
    var body = document.createElement('span');
    body.className = 'act-body';
    var sm = document.createElement('span');
    sm.className = 'txn-meta';
    sm.textContent = t.detail;
    body.appendChild(text);
    body.appendChild(sm);
    b.appendChild(body);
  } else {
    b.appendChild(text);
  }

  b.className = 'todo-item' + (t.done ? ' done' : '');
  b.setAttribute('aria-pressed', String(!!t.done));
  b.addEventListener('click', function(){
    var done = !t.done;
    t.done = done;
    after();
    window.TERPC('page_todo_set', { p_id: Number(t.id), p_done: done, p_file_to: null }, function(err){
      if(err){ t.done = !done; after(); }
    });
  });
  li.appendChild(b);
  return li;
}

/* ---- to do ----
   norns_alerts_todos (list = 'todo'), through page_todo_add and page_todo_set. */
var TETODO = (function(){
  var I = TEW.list();
  var rows = [], parked = [];

  /* The header count is To Do only, and stays off the icon badge; the Backlog
     tab carries its own number and counts toward nothing. Which tab shows is
     each card's own. */
  function draw(v){
    v.list.textContent = '';
    v.back.textContent = '';
    rows.forEach(function(t){ v.list.appendChild(todoRow(t, drawAll)); });
    parked.forEach(function(t){ v.back.appendChild(todoRow(t, drawAll)); });
    var open = rows.filter(function(t){ return !t.done; }).length;
    var later = parked.filter(function(t){ return !t.done; }).length;
    v.count.textContent = String(open);
    v.count.className = open ? 'count act' : 'count';
    v.tabTodo.textContent = 'To Do' + (open ? ' ' + open : '');
    v.tabBack.textContent = 'Backlog' + (later ? ' ' + later : '');
    v.tabs.hidden = parked.length === 0;
    if(v.tabs.hidden){ v.onBack = false; }
    v.pane.hidden = v.onBack;
    v.back.hidden = !v.onBack;
    v.tabTodo.setAttribute('aria-pressed', String(!v.onBack));
    v.tabBack.setAttribute('aria-pressed', String(v.onBack));
  }
  function drawAll(){ I.each(draw); }

  function set(r, p){
    rows = (r || []).slice();
    parked = (p || []).slice();
    drawAll();
  }

  TEW.define('alerts.todo', {type: 'To Do', version: 'List', title: 'My To-Do List', tab: 'To Do',
    mount: function(root, c){
      var v = {list: c.r('list'), back: c.r('back'), pane: c.r('pane'), tabs: c.r('tabs'),
        tabTodo: c.r('tabTodo'), tabBack: c.r('tabBack'), count: c.r('count'),
        form: c.r('form'), input: c.r('input'), onBack: false};
      if(c.sample){
        TEW.swap(function(){ return [rows, parked]; }, function(o){ rows = o[0]; parked = o[1]; },
          [[{id: 0, text: 'Book the movers'}, {id: 0, text: 'Renew passport', done: true}], []],
          function(){ draw(v); });
        return;
      }
      var addBtn = v.form.querySelector('button');
      v.tabTodo.addEventListener('click', function(){ v.onBack = false; draw(v); });
      v.tabBack.addEventListener('click', function(){ v.onBack = true; draw(v); });
      /* The text stays in the field until the write succeeds, so a failed add
         can simply be tried again. */
      v.form.addEventListener('submit', function(ev){
        ev.preventDefault();
        var text = v.input.value.replace(/^\s+|\s+$/g, '');
        if(!text || addBtn.disabled){ return; }
        addBtn.disabled = true;
        window.TERPC('page_todo_add', { p_text: text }, function(err, id){
          addBtn.disabled = false;
          if(err){ return; }
          v.input.value = '';
          rows.push({ id: id, text: text, done: false });
          drawAll();
        });
      });
      draw(v);
      return I.add(v);
    }});
  return { set: set };
})();

/* ---- settlements ----
   norns_alerts_settlements, through page_settlement_set. page_data() sends only
   the rows still his to act on. Each status gets its own buttons, and the
   status a button writes is checked against settlement_statuses — the enum,
   as page_data() read it — so a renamed value drops the button rather than
   sending a value the database would reject. A tap moves the row on at once;
   a failed write puts it back. */
var TESETTLE = (function(){
  var I = TEW.list();
  var MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  var rows = [], known = [];

  /* status -> the buttons it offers: [label, status it writes] */
  var NEXT = {
    ask:     [['I have it', 'new'], ['No', 'skipped']],
    'new':   [['Filed', 'ongoing'], ['Skip', 'skipped']],
    ongoing: [['Paid', 'done']]
  };

  function el(tag, cls, text){
    var e = document.createElement(tag);
    if(cls){ e.className = cls; }
    if(text !== undefined && text !== null){ e.textContent = text; }
    return e;
  }
  function safe(u){ return /^https:\/\//i.test(String(u || '')) ? String(u) : ''; }

  function daysTo(iso){
    var p = String(iso).split('-'), d = new Date(+p[0], (+p[1]) - 1, +p[2]);
    var t = new Date(); t.setHours(0, 0, 0, 0);
    return { n: Math.round((d - t) / 86400000), label: MON[d.getMonth()] + ' ' + d.getDate() };
  }

  function row(r){
    var li = el('li', 'set');
    var head = el('div', 'set-head');
    head.appendChild(el('span', 'set-title', r.title));
    if(r.status === 'ongoing'){ head.appendChild(el('span', 'tag', 'Filed')); }
    li.appendChild(head);

    var meta = el('p', 'txn-meta set-meta');
    var bits = [];
    if(r.payout){ bits.push(r.payout); }
    if(r.proof === true){ bits.push('proof needed'); }
    if(r.proof === false){ bits.push('no proof needed'); }
    meta.textContent = bits.join(' · ');
    if(r.deadline && r.status !== 'ongoing'){
      var d = daysTo(r.deadline);
      var when = el('span', d.n <= 14 ? 'soon' : '',
        (bits.length ? ' · ' : '') + 'closes ' + d.label
        + (d.n <= 14 ? ' (' + (d.n === 0 ? 'today' : d.n === 1 ? '1 day' : d.n + ' days') + ')' : ''));
      meta.appendChild(when);
    }
    if(meta.textContent){ li.appendChild(meta); }

    if(r.status === 'ask' && r.asks_about){
      li.appendChild(el('p', 'set-ask', 'Do you have, or did you ever have, ' + r.asks_about + '?'));
    }
    li.appendChild(el('p', 'set-why', r.evidence));
    if(r.claim_id){ li.appendChild(el('p', 'set-why', 'Claim ID ' + r.claim_id)); }
    if(r.notes){ li.appendChild(el('p', 'set-why', r.notes)); }

    var acts = el('div', 'set-acts');
    if(r.status === 'new' && safe(r.url)){
      var go = el('a', 'set-go', 'File the claim');
      go.href = safe(r.url);
      go.target = '_blank';
      go.rel = 'noopener';
      acts.appendChild(go);
    }
    (NEXT[r.status] || []).forEach(function(n){
      if(known.indexOf(n[1]) === -1){ return; }
      var b = el('button', 'file-opt', n[0]);
      b.type = 'button';
      b.addEventListener('click', function(){
        var was = r.status;
        r.status = n[1];
        render();
        window.TERPC('page_settlement_set', { p_id: Number(r.id), p_status: n[1] }, function(err){
          if(err){ r.status = was; render(); }
        });
      });
      acts.appendChild(b);
    });
    li.appendChild(acts);
    return li;
  }

  function draw(v){
    v.list.textContent = '';
    var shown = rows.filter(function(r){ return NEXT[r.status]; });
    shown.forEach(function(r){ v.list.appendChild(row(r)); });
    var open = shown.filter(function(r){ return r.status !== 'ongoing'; }).length;
    v.count.textContent = String(open);
    v.count.className = open ? 'count act' : 'count';
    v.empty.hidden = shown.length !== 0;
  }
  function render(){ I.each(draw); }

  TEW.define('alerts.settlements', {type: 'Settlements', version: 'List', title: 'Class Action Claims', tab: 'Settlements',
    mount: function(root, c){
      var v = {list: c.r('list'), count: c.r('count'), empty: c.r('empty')};
      if(c.sample){
        TEW.swap(function(){ return [rows, known]; }, function(o){ rows = o[0]; known = o[1]; },
          [[{id: 0, title: 'Example Co data breach', status: 'new', payout: '$50', proof: false,
             deadline: TEW.ago(-20), evidence: 'You had an account with them.'}], ['new', 'ongoing', 'skipped']],
          function(){ draw(v); });
        return;
      }
      draw(v);
      return I.add(v);
    }});
  return {
    set: function(r, s){ rows = (r || []).slice(); known = (s || []).slice(); render(); }
  };
})();

/* ---- highlights from the mail sorter ----
   One row per sender: the newest note, how many there were, when. Tap the
   note to open the thread in Gmail; the cross dismisses every note from that
   sender. Read from page_highlights, not page_data. */
var TEHIGH = (function(){
  var I = TEW.list(), rows = [];
  var MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  function el(tag, cls, text){
    var e = document.createElement(tag);
    if(cls){ e.className = cls; }
    if(text !== undefined && text !== null){ e.textContent = text; }
    return e;
  }
  function when(iso){
    var d = new Date(iso), t = new Date();
    if(d.toDateString() === t.toDateString()){
      return d.toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'});
    }
    return MON[d.getMonth()] + ' ' + d.getDate();
  }
  function row(r){
    var li = el('li', 'hl');
    var a = el('a', 'hl-note', r.note);
    a.href = gmailLink(r.thread);
    if(/^https:/.test(a.href)){ a.target = '_blank'; }   /* the app scheme opens in place */
    a.rel = 'noopener';
    li.appendChild(a);
    li.appendChild(el('span', 'hl-when', (r.n > 1 ? r.n + ' notes · ' : '') + when(r.at)));
    var x = el('button', 'hl-x', '×');
    x.type = 'button';
    x.setAttribute('aria-label', 'Dismiss');
    x.addEventListener('click', function(){
      var was = rows.slice();
      rows = rows.filter(function(o){ return o.sender !== r.sender; });
      render();
      window.TERPC('page_highlight_dismiss', {p_sender: r.sender}, function(err){
        if(err){ rows = was; render(); }
      });
    });
    li.appendChild(x);
    return li;
  }
  function draw(v){
    v.list.textContent = '';
    rows.forEach(function(r){ v.list.appendChild(row(r)); });
    v.count.textContent = String(rows.length);
    v.empty.hidden = rows.length !== 0;
  }
  function render(){ I.each(draw); }
  TEW.define('alerts.highlights', {type: 'Highlights', version: 'List', title: 'Mail Highlights', tab: 'Highlights',
    mount: function(root, c){
      var v = {list: c.r('list'), count: c.r('count'), empty: c.r('empty')};
      if(c.sample){
        TEW.swap(function(){ return rows; }, function(o){ rows = o; },
          [{sender: 'x@example.com', note: 'Zillow: Lori replied about 1400 Elm, free Sunday evening',
            thread: '', n: 2, at: new Date().toISOString()}], function(){ draw(v); });
        return;
      }
      draw(v);
      return I.add(v);
    }});
  return {
    load: function(){
      window.TERPC('page_highlights', {}, function(err, r){
        rows = err ? [] : (r || []).slice();
        render();
      });
    }
  };
})();

/* ---- mail check ----
   What the mail sweep labeled in the last 7 days, for him to check. Each row's
   label is a dropdown: leave it and the row is right, change it (or pick Not sure)
   and the row is a correction, with a note field under it. Save, at the top right,
   saves the rows in the view he is in and they leave the list: the unchanged ones are
   approved, the changed ones are corrections, and the Gmail watch files each one under
   the label he chose. Other labels are untouched.
   Read from page_mailcheck, written by page_mailcheck_ok and page_mailcheck_flag. */
var TEMC = (function(){
  var I = TEW.list(), rows = [], pend = {}, pick = 'all';
  /* the colours the labels have in Gmail; a label with none there stays plain */
  var COLOR = {'Requires Action': ['#fb4c2f', '#fff'], 'Jobs': ['#4a86e8', '#fff'], 'Deliveries': ['#2da2bb', '#fff'],
               'Save': ['#666666', '#fff'], 'Coupons': ['#16a765', '#fff'], 'Family': ['#f691b2', '#000'], 'Junk': ['#fad165', '#000']};
  function paint(e, label){
    var c = COLOR[label];
    if(c){ e.style.backgroundColor = c[0]; e.style.color = c[1]; }
    else { e.style.backgroundColor = ''; e.style.color = ''; }
  }
  var LABELS = ['Coupons', 'Deliveries', 'Digest', 'Inbox', 'Jobs', 'Junk', 'Family', 'Money', 'Requires Action', 'Save', 'Spam', 'Trash'];
  var NOT_SURE = 'Not sure';
  var MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  function el(tag, cls, text){
    var e = document.createElement(tag);
    if(cls){ e.className = cls; }
    if(text !== undefined && text !== null){ e.textContent = text; }
    return e;
  }
  function when(iso){
    var d = new Date(iso), t = new Date();
    if(d.toDateString() === t.toDateString()){
      return d.toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'});
    }
    return MON[d.getMonth()] + ' ' + d.getDate();
  }
  function shown(){ return rows.filter(function(r){ return pick === 'all' || r.label === pick; }); }
  /* the rows Save would write: every row in the view */
  function todo(){ return shown(); }
  function select(r){
    var cur = pend[r.id] ? pend[r.id].label : r.label;
    var sel = el('select', 'mc-pick');
    sel.setAttribute('aria-label', 'Label for ' + (r.subject || 'this email'));
    var opts = LABELS.slice();
    if(opts.indexOf(r.label) < 0){ opts.push(r.label); }
    opts.sort(function(x, y){ return x.localeCompare(y); });
    opts.push(NOT_SURE);
    opts.forEach(function(l){
      var o = el('option', null, l);
      o.value = l;
      if(l === cur){ o.selected = true; }
      sel.appendChild(o);
    });
    paint(sel, cur === NOT_SURE ? null : cur);
    sel.addEventListener('change', function(){
      if(sel.value === r.label){ delete pend[r.id]; }
      else { pend[r.id] = {label: sel.value, note: pend[r.id] ? pend[r.id].note : (r.note || '')}; }
      render();
    });
    return sel;
  }
  function row(r){
    var li = el('li', 'mc-row' + (pend[r.id] ? ' changed' : '')), top = el('div', 'mc-top');
    var main = el('span', 'mc-main');
    var subj = el('a', 'todo-text mc-open', r.subject || '(no subject)');
    subj.href = gmailLink(r.thread);
    if(/^https:/.test(subj.href)){ subj.target = '_blank'; }
    subj.rel = 'noopener';
    main.appendChild(subj);
    main.appendChild(el('span', 'txn-meta', (r.name || r.from) + ' · ' + when(r.at)));
    if(r.body){ main.appendChild(el('span', 'mc-body', r.body)); }
    top.appendChild(main);
    top.appendChild(select(r));
    li.appendChild(top);
    if(pend[r.id]){
      var inp = el('input', 'mc-note');
      inp.type = 'text'; inp.maxLength = 500; inp.autocomplete = 'off';
      inp.placeholder = 'Why (optional)';
      inp.setAttribute('aria-label', 'Note about ' + (r.subject || 'this email'));
      inp.value = pend[r.id].note;
      inp.addEventListener('input', function(){ pend[r.id].note = inp.value; });
      li.appendChild(inp);
    } else if(r.flag){
      var f = el('div', 'mc-flag', 'Marked ' + (r.should ? 'should be ' + r.should : 'not sure') + (r.note ? ': ' + r.note : ''));
      var clear = el('button', 'file-opt', 'Clear');
      clear.type = 'button';
      clear.addEventListener('click', function(){
        r.flag = false; r.should = null; r.note = null;
        render();
        window.TERPC('page_mailcheck_flag', {p_id: r.id, p_label: null, p_note: null}, function(err){ if(err){ TEMC.load(); } });
      });
      f.appendChild(document.createTextNode(' '));
      f.appendChild(clear);
      li.appendChild(f);
    }
    return li;
  }
  function draw(v){
    var seen = {}, order = [];
    rows.forEach(function(r){ if(!seen[r.label]){ seen[r.label] = 0; order.push(r.label); } seen[r.label]++; });
    if(pick !== 'all' && !seen[pick]){ pick = 'all'; }
    v.tabs.textContent = '';
    [['all', 'All', rows.length]].concat(order.map(function(l){ return [l, l, seen[l]]; })).forEach(function(t){
      var b = el('button', 'tab mc-tab', t[1] + ' ' + t[2]);
      b.type = 'button';
      b.setAttribute('aria-pressed', String(pick === t[0]));
      if(t[0] !== 'all'){ var d = el('i', 'mc-dot'); paint(d, t[0]); b.insertBefore(d, b.firstChild); }
      b.addEventListener('click', function(){ pick = t[0]; render(); });
      v.tabs.appendChild(b);
    });
    v.list.textContent = '';
    shown().forEach(function(r){ v.list.appendChild(row(r)); });
    var n = todo().length;
    v.save.textContent = n ? 'Save ' + n : 'Save';
    v.save.disabled = n === 0;
    v.empty.hidden = rows.length !== 0;
  }
  function render(){ I.each(draw); }
  function save(){
    var list = todo();
    if(!list.length){ return; }
    var okIds = [], calls = [], left = {};
    list.forEach(function(r){
      var p = pend[r.id];
      if(p){
        var label = p.label === NOT_SURE ? null : p.label;
        var note = (p.note || '').trim() || (label ? null : NOT_SURE);
        calls.push({p_id: r.id, p_label: label, p_note: note});
        delete pend[r.id];
      } else { okIds.push(r.id); }
    });
    /* saved rows leave the list: approved ones are done, corrected ones are filed by the watch */
    var gone = list.map(function(r){ return r.id; });
    rows = rows.filter(function(r){ return gone.indexOf(r.id) < 0; });
    render();
    var failed = false;
    function next(i){
      if(i >= calls.length){
        if(okIds.length){ window.TERPC('page_mailcheck_ok', {p_ids: okIds}, function(err){ if(err){ failed = true; } if(failed){ TEMC.load(); } }); }
        else if(failed){ TEMC.load(); }
        return;
      }
      window.TERPC('page_mailcheck_flag', calls[i], function(err){ if(err){ failed = true; } next(i + 1); });
    }
    next(0);
  }
  TEW.define('alerts.mailcheck', {type: 'Mail Check', version: 'List', title: 'Mail Sorting Review', tab: 'Mail Check',
    mount: function(root, c){
      var v = {list: c.r('list'), save: c.r('save'), tabs: c.r('tabs'), empty: c.r('empty')};
      if(c.sample){
        var now = new Date().toISOString();
        TEW.swap(function(){ return [rows, pend, pick]; }, function(o){ rows = o[0]; pend = o[1]; pick = o[2]; },
          [[{id: 'a', thread: '', from: 'billing@example.com', name: 'Example Bank', subject: 'Your statement is ready', body: 'Your November statement is now available. Sign in to view your balance, recent activity and payment due date.', label: 'Money', at: now, flag: false},
            {id: 'b', thread: '', from: 'sam@example.com', name: 'Sam', subject: 'Saturday?', body: 'Are you free Saturday afternoon? We were thinking of the lake, bring the dog if you want.', label: 'Save', at: now, flag: false},
            {id: 'c', thread: '', from: 'orders@example.com', name: 'Example Shop', subject: 'Your order has shipped', body: 'Good news, your order is on its way. Track your package with the link below.', label: 'Deliveries', at: now, flag: false}],
           {b: {label: 'People', note: 'A friend, not a keeper'}}, 'all'],
          function(){ draw(v); });
        return;
      }
      v.save.addEventListener('click', save);
      draw(v);
      return I.add(v);
    }});
  return {
    load: function(){
      window.TERPC('page_mailcheck', {}, function(err, r){
        rows = err ? [] : (r || []).slice();
        render();
      });
    }
  };
})();

/* ---- job tracking, all-time ----
   Counted from norns_alerts_job_events, which the 3am sweep fills from job mail.
   All-time on purpose: the tally runs until the search ends. */
var TEJOBS = (function(){
  var I = TEW.list(), n = null;
  function draw(v){
    if(!n){ return; }
    v.apps.textContent = n.application || 0;
    v.rej.textContent = n.rejection || 0;
    v.int.textContent = n.interview || 0;
  }
  TEW.define('alerts.jobs', {type: 'Job Tracking', version: 'Counts', title: 'Job Applications Tally', tab: 'Job Tracking',
    mount: function(root, c){
      var v = {apps: c.r('apps'), rej: c.r('rej'), int: c.r('int')};
      if(c.sample){
        TEW.swap(function(){ return n; }, function(o){ n = o; },
          {application: 12, rejection: 5, interview: 2}, function(){ draw(v); });
        return;
      }
      draw(v);
      return I.add(v);
    }});
  return {
    set: function(j){
      n = (j && j.counts) || {};
      I.each(draw);
    }
  };
})();
