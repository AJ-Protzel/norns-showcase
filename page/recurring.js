/* ==========================================================================
   RECURRING: what comes back on its own. The detector reads the charges the
   page already has (TE.rows()) and finds the paycheck and the subscriptions;
   Bills Due adds the bills he types in (norns_alerts_bills) and the bill items
   the mail raised. Three cards: balance.paycheck, alerts.subs, alerts.bills.

   Each card tells the layout what it has waiting with TEW.signal, so the red
   dot and the tab dot come from here and nowhere else. Bills due within three
   days only light the Bills Due card's dot; they are not rows in Requires Action.
   ========================================================================== */
var TEREC = (function(){
  var MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  /* food and fuel come back all the time and are not subscriptions */
  var SKIP = {grocery: 1, gas: 1, dining: 1, income: 1, transfer: 1, uncategorized: 1};
  var cache = {subs: [], pay: null}, flags = {};

  function parse(s){ var p = String(s).split('-'); return new Date(+p[0], +p[1] - 1, +p[2], 12); }
  function key(d){ return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2); }
  function days(a, b){ return Math.round((b - a) / 864e5); }
  function addDays(d, n){ var x = new Date(d); x.setDate(x.getDate() + n); return x; }
  function addMonths(d, n){
    var x = new Date(d), day = x.getDate();
    x.setDate(1); x.setMonth(x.getMonth() + n);
    x.setDate(Math.min(day, new Date(x.getFullYear(), x.getMonth() + 1, 0).getDate()));
    return x;
  }
  function today(){ var d = new Date(); d.setHours(12, 0, 0, 0); return d; }
  function median(a){
    var s = a.slice().sort(function(x, y){ return x - y; }), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }
  function money(v, cents){
    return '$' + Math.abs(v).toLocaleString('en-US', {minimumFractionDigits: cents === false ? 0 : 2,
      maximumFractionDigits: cents === false ? 0 : 2});
  }
  function short(d){ return MON[d.getMonth()] + ' ' + d.getDate(); }
  function el(tag, cls, text){
    var e = document.createElement(tag);
    if(cls){ e.className = cls; }
    if(text != null){ e.textContent = text; }
    return e;
  }

  function groups(rows, keep){
    var g = {};
    rows.forEach(function(r){
      if(!keep(r)){ return; }
      var k = r.desc.toLowerCase();
      (g[k] = g[k] || {name: r.desc, cat: r.cat, list: []}).list.push({d: r.date, a: Math.abs(r.amt)});
    });
    Object.keys(g).forEach(function(k){
      g[k].list.sort(function(a, b){ return a.d < b.d ? -1 : a.d > b.d ? 1 : 0; });
    });
    return g;
  }
  function gapsOf(L){
    var out = [];
    for(var i = 1; i < L.length; i++){ out.push(days(parse(L[i - 1].d), parse(L[i].d))); }
    return out;
  }

  /* A charge that lands about monthly (or once a year) at about the same
     amount, and has not stopped. A merchant he confirmed ('yes' in flags, by
     lower-case name) always counts, from one charge, at any amount, in any
     category; one he dismissed ('no') never does. */
  function findSubs(rows, now, flags){
    flags = flags || {};
    var g = groups(rows, function(r){
      var f = flags[r.desc.toLowerCase()];
      return r.amt < 0 && f !== 'no' && (f === 'yes' || !SKIP[r.cat]);
    }), out = [];
    Object.keys(g).forEach(function(k){
      var x = g[k], L = x.list, n = L.length, sure = flags[k] === 'yes';
      if(n < 2 && !sure){ return; }
      var gaps = gapsOf(L), last = L[n - 1], since = days(parse(last.d), now);
      var recent = L.slice(-3).map(function(c){ return c.a; });
      var spread = Math.max.apply(null, recent) / Math.max(0.01, Math.min.apply(null, recent));
      var monthly = gaps.filter(function(d){ return d >= 26 && d <= 35; }).length;
      var cad = null;
      if(sure){ cad = n > 1 && median(gaps) >= 300 ? 'yearly' : 'monthly'; }
      else if(n >= 3 && monthly >= Math.ceil(gaps.length * 0.7) && spread <= 1.3 && since <= 45){ cad = 'monthly'; }
      else if(gaps[gaps.length - 1] >= 350 && gaps[gaps.length - 1] <= 380 && spread <= 1.3 && since <= 400){ cad = 'yearly'; }
      if(!cad){ return; }
      var months = [];
      for(var i = 5; i >= 0; i--){
        var m = addMonths(now, -i), t = 0;
        L.forEach(function(c){ if(c.d.slice(0, 7) === key(m)){ t += c.a; } });
        months.push({m: MON[m.getMonth()], t: t});
      }
      out.push({name: x.name, cat: x.cat, amt: last.a, cad: cad, last: last.d, sure: sure,
                next: addMonths(parse(last.d), cad === 'monthly' ? 1 : 12),
                months: months, mo: cad === 'monthly' ? last.a : last.a / 12});
    });
    return out.sort(function(a, b){ return b.mo - a.mo; });
  }

  /* The income that comes most often and adds up to the most over the last
     200 days, at least three deposits. */
  function findPay(rows, now){
    var from = key(addDays(now, -200)) + '-01';
    var g = groups(rows, function(r){ return r.amt > 0 && r.cat === 'income' && r.date >= from; });
    var best = null;
    Object.keys(g).forEach(function(k){
      var L = g[k].list;
      if(L.length < 3){ return; }
      var sum = L.reduce(function(s, c){ return s + c.a; }, 0);
      if(!best || sum > best.sum){ best = {sum: sum, name: g[k].name, L: L}; }
    });
    if(!best){ return null; }
    var L = best.L, gap = median(gapsOf(L)), last = L[L.length - 1];
    var prior = median(L.slice(0, -1).slice(-4).map(function(c){ return c.a; }));
    var next = gap <= 17 ? addDays(parse(last.d), gap <= 8 ? 7 : 14) : addMonths(parse(last.d), 1);
    return {name: best.name, cad: gap <= 8 ? 'every week' : gap <= 17 ? 'every two weeks' : 'every month',
            last: last, prior: prior, next: next,
            late: days(next, now) > 3, short: last.a < prior * 0.9,
            recent: L.slice(-4).reverse()};
  }

  function refresh(){
    var rows = TE.rows(), now = today();
    cache = {subs: findSubs(rows, now, flags), pay: findPay(rows, now)};
    document.dispatchEvent(new Event('terec'));
  }
  TE.subscribe(refresh);

  return {
    subs: function(){ return cache.subs; }, pay: function(){ return cache.pay; },
    /* page_data's sub_flags, set before the rows so the first draw already has them */
    setFlags: function(f){
      flags = {};
      Object.keys(f || {}).forEach(function(k){ flags[k.toLowerCase()] = f[k]; });
    },
    findSubs: findSubs, findPay: findPay,
    parse: parse, days: days, today: today, addDays: addDays, short: short,
    money: money, el: el, MON: MON
  };
})();

/* ---- paycheck ---- */
(function(){
  var I = TEW.list();
  function draw(v, p){
    v.body.textContent = '';
    if(!p){
      v.body.appendChild(TEREC.el('p', 'all-clear', 'No regular paycheck found yet. It shows once three deposits of the same income have come in.'));
      v.state.hidden = true;
      return;
    }
    var big = TEREC.el('div', 'rec-big', TEREC.money(p.last.a));
    var meta = TEREC.el('div', 'rec-sub', p.name + ' · ' + TEREC.short(TEREC.parse(p.last.d)) + ' · ' + p.cad);
    var nxt = TEREC.el('div', 'rec-sub', 'Next about ' + TEREC.short(p.next));
    v.body.appendChild(big); v.body.appendChild(meta); v.body.appendChild(nxt);
    var list = TEREC.el('ul', 'rec-list');
    p.recent.forEach(function(c){
      var li = TEREC.el('li', 'rec-row');
      li.appendChild(TEREC.el('span', 'rec-name', TEREC.short(TEREC.parse(c.d))));
      li.appendChild(TEREC.el('span', 'rec-amt', TEREC.money(c.a)));
      list.appendChild(li);
    });
    v.body.appendChild(list);
    var bad = p.late || p.short;
    v.state.hidden = false;
    v.state.className = 'count' + (bad ? ' act' : '');
    v.state.textContent = p.late ? 'Late' : p.short ? 'Short' : 'On time';
    if(p.short){ nxt.textContent += ' · last was ' + TEREC.money(p.prior - p.last.a) + ' under the usual ' + TEREC.money(p.prior); }
  }
  function drawAll(){
    I.each(function(v){ draw(v, TEREC.pay()); });
    var p = TEREC.pay();
    TEW.signal('balance.paycheck', {dot: !!(p && (p.late || p.short))});
  }
  document.addEventListener('terec', drawAll);

  TEW.define('balance.paycheck', {type: 'Paycheck', version: 'Last and next', title: 'Paycheck Last and Next', tab: 'Paycheck',
    mount: function(root, c){
      var v = {body: c.r('body'), state: c.r('state')};
      if(c.sample){
        var rows = [];
        [0, 14, 28, 42].forEach(function(n){ rows.push({date: TEW.ago(n + 6), desc: 'Payroll', cat: 'income', amt: 2400}); });
        draw(v, TEREC.findPay(rows, TEREC.today()));
        return;
      }
      draw(v, TEREC.pay());
      return I.add(v);
    }});
})();

/* ---- subscriptions ---- */
(function(){
  var I = TEW.list();
  function draw(v, subs){
    v.body.textContent = '';
    var total = subs.reduce(function(s, x){ return s + x.mo; }, 0);
    v.count.textContent = subs.length ? TEREC.money(total, false) + '/mo' : '';
    v.count.hidden = !subs.length;
    if(!subs.length){
      v.body.appendChild(TEREC.el('p', 'all-clear', 'No recurring charges found yet.'));
      return;
    }
    var ul = TEREC.el('ul', 'rec-list');
    subs.forEach(function(s){
      var li = TEREC.el('li', 'rec-sub-li');
      var b = TEREC.el('button', 'rec-row rec-tap');
      b.type = 'button';
      b.setAttribute('aria-expanded', 'false');
      var main = TEREC.el('span', 'rec-main');
      main.appendChild(TEREC.el('span', 'todo-text', s.name));
      main.appendChild(TEREC.el('span', 'txn-meta', (s.cad === 'yearly' ? 'Yearly' : 'Monthly')
        + ' · next about ' + TEREC.short(s.next) + (s.sure ? ' · confirmed' : '')));
      b.appendChild(main);
      b.appendChild(TEREC.el('span', 'rec-amt', TEREC.money(s.amt)));
      var strip = TEREC.el('div', 'rec-months');
      strip.hidden = true;
      s.months.forEach(function(m){
        var c = TEREC.el('span', 'rec-month');
        c.appendChild(TEREC.el('span', 'txn-meta', m.m));
        c.appendChild(TEREC.el('span', null, m.t ? TEREC.money(m.t, false) : '—'));
        strip.appendChild(c);
      });
      /* Confirm keeps it on the card whatever the detector thinks; Remove
         hides it for good. Both are stored on the merchant. */
      var acts = TEREC.el('div', 'rec-acts');
      acts.hidden = true;
      function flag(value, label){
        var a = TEREC.el('button', 'file-opt', label);
        a.type = 'button';
        a.addEventListener('click', function(){
          a.disabled = true;
          window.TERPC('page_subscription_set', {p_name: s.name, p_value: value}, function(err){
            if(err){ a.disabled = false; v.msg.textContent = 'Could not save.'; return; }
            v.msg.textContent = '';
            window.TEAPP.reload();
          });
        });
        acts.appendChild(a);
      }
      if(!s.sure){ flag('yes', 'Confirm'); }
      flag('no', 'Remove');
      b.addEventListener('click', function(){
        strip.hidden = acts.hidden = !strip.hidden;
        b.setAttribute('aria-expanded', String(!strip.hidden));
      });
      li.appendChild(b); li.appendChild(strip); li.appendChild(acts);
      ul.appendChild(li);
    });
    v.body.appendChild(ul);
  }
  document.addEventListener('terec', function(){ I.each(function(v){ draw(v, TEREC.subs()); }); });

  TEW.define('alerts.subs', {type: 'Subscriptions', version: 'List', title: 'Subscriptions and Monthly Cost', tab: 'Subscriptions',
    mount: function(root, c){
      var v = {body: c.r('body'), count: c.r('count'), msg: c.r('msg')};
      if(c.sample){
        var rows = [];
        [0, 1, 2, 3].forEach(function(n){
          rows.push({date: TEW.ago(n * 30 + 3), desc: 'Streaming', cat: 'shopping', amt: -15.49});
          rows.push({date: TEW.ago(n * 30 + 9), desc: 'Cloud Storage', cat: 'utility', amt: -2.99});
        });
        rows.push({date: TEW.ago(2), desc: 'Music', cat: 'utility', amt: -6.99});
        draw(v, TEREC.findSubs(rows, TEREC.today(), {music: 'yes'}));
        c.r('form').hidden = true;
        return;
      }
      /* a subscription the detector cannot see: type the name the charges carry */
      var f = c.r('form'), name = c.r('name'), names = c.r('names');
      name.addEventListener('focus', function(){
        var seen = {};
        TE.rows().forEach(function(r){ if(r.amt < 0){ seen[r.desc] = 1; } });
        names.textContent = '';
        Object.keys(seen).sort().forEach(function(d){
          var o = document.createElement('option'); o.value = d; names.appendChild(o);
        });
      });
      f.addEventListener('submit', function(ev){
        ev.preventDefault();
        var n = name.value.replace(/^\s+|\s+$/g, '').toLowerCase(), hit = null;
        TE.rows().forEach(function(r){ if(r.amt < 0 && r.desc.toLowerCase() === n){ hit = r.desc; } });
        if(!hit){ v.msg.textContent = 'No charge has that name.'; return; }
        window.TERPC('page_subscription_set', {p_name: hit, p_value: 'yes'}, function(err){
          if(err){ v.msg.textContent = 'Could not save.'; return; }
          v.msg.textContent = '';
          name.value = '';
          window.TEAPP.reload();
        });
      });
      draw(v, TEREC.subs());
      return I.add(v);
    }});
})();

/* ---- bills due ---- */
var TEBILLS = (function(){
  var I = TEW.list(), manual = [], SOON = 3;

  function amount(text){
    var m = /\$\s?([\d,]+(?:\.\d\d)?)/.exec(text || '');
    return m ? Number(m[1].replace(/,/g, '')) : null;
  }

  /* what is owed, soonest first: the ones he typed in, the monthly utility
     charges the detector found, and the bills the mail raised */
  function items(){
    var out = [], have = {};
    manual.forEach(function(m){
      have[m.name.toLowerCase()] = true;
      out.push({src: 'You', id: m.id, name: m.name, amt: m.amt, due: TEREC.parse(m.due)});
    });
    TEREC.subs().filter(function(s){ return s.cat === 'utility' && s.cad === 'monthly'; }).forEach(function(s){
      if(!have[s.name.toLowerCase()]){ out.push({src: 'Auto', name: s.name, amt: s.amt, due: s.next, est: true}); }
    });
    TEACT.bills().forEach(function(a){
      out.push({src: 'Mail', name: a.text, amt: amount(a.detail), due: a.due ? new Date(a.due) : null});
    });
    return out.sort(function(a, b){
      return (a.due ? a.due.getTime() : Infinity) - (b.due ? b.due.getTime() : Infinity);
    });
  }
  function until(it){ return it.due ? TEREC.days(TEREC.today(), it.due) : null; }
  function when(it){
    var d = until(it);
    if(d === null){ return 'no date'; }
    return d < 0 ? 'overdue ' + (-d) + (d === -1 ? ' day' : ' days')
      : d === 0 ? 'due today' : d === 1 ? 'due tomorrow' : TEREC.short(it.due) + ' · in ' + d + ' days';
  }

  /* due within three days, or late; the mail's own items sit in Requires Action and are left out */
  function soon(){
    return items().filter(function(it){
      var d = until(it);
      return it.src !== 'Mail' && d !== null && d <= SOON;
    });
  }

  function reload(){
    window.TERPC('page_bills', {}, function(err, rows){
      if(err){ return; }
      manual = (rows || []).map(function(r){
        return {id: r.id, name: String(r.name), amt: r.amt === null ? null : Number(r.amt), due: String(r.due), repeat: r.repeat};
      });
      drawAll();
    });
  }
  function write(fn, args, v){
    window.TERPC(fn, args, function(err){
      if(err){ v.msg.textContent = 'Could not save.'; return; }
      v.msg.textContent = '';
      reload();
    });
  }

  function draw(v, list){
    v.list.textContent = '';
    list.forEach(function(it){
      var li = TEREC.el('li', 'rec-row');
      li.appendChild(TEREC.el('span', 'tag', it.src));
      var main = TEREC.el('span', 'rec-main');
      main.appendChild(TEREC.el('span', 'todo-text', it.name));
      var d = until(it);
      var meta = TEREC.el('span', 'txn-meta' + (d !== null && d <= SOON ? ' rec-soon' : ''),
        (it.amt != null ? (it.est ? '~' : '') + TEREC.money(it.amt) + ' · ' : '') + when(it));
      main.appendChild(meta);
      li.appendChild(main);
      if(it.src === 'You'){
        var paid = TEREC.el('button', 'file-opt', 'Paid');
        paid.type = 'button';
        paid.addEventListener('click', function(){ write('page_bill_paid', {p_id: it.id}, v); });
        var x = TEREC.el('button', 'hl-x', '×');
        x.type = 'button';
        x.setAttribute('aria-label', 'Remove ' + it.name);
        x.addEventListener('click', function(){ write('page_bill_remove', {p_id: it.id}, v); });
        li.appendChild(paid); li.appendChild(x);
      }
      v.list.appendChild(li);
    });
    v.list.hidden = !list.length;
    v.empty.hidden = !!list.length;
    v.count.textContent = String(list.length);
    v.count.hidden = !list.length;
  }

  function drawAll(){
    var list = items();
    I.each(function(v){ draw(v, list); });
    TEW.signal('alerts.bills', {dot: soon().length > 0});
    document.dispatchEvent(new Event('tebills'));
  }
  document.addEventListener('terec', drawAll);
  document.addEventListener('teactions', drawAll);

  TEW.define('alerts.bills', {type: 'Bills Due', version: 'List', title: 'Bills Due Soon', tab: 'Bills Due',
    mount: function(root, c){
      var v = {list: c.r('list'), empty: c.r('empty'), count: c.r('count'), msg: c.r('msg')};
      if(c.sample){
        draw(v, [{src: 'You', name: 'Rent', amt: 1800, due: TEREC.addDays(TEREC.today(), 2)},
                 {src: 'Auto', name: 'Water', amt: 42, est: true, due: TEREC.addDays(TEREC.today(), 9)}]);
        c.r('form').hidden = true;
        return;
      }
      var f = c.r('form'), name = c.r('name'), amt = c.r('amt'), due = c.r('due'), rep = c.r('repeat');
      f.addEventListener('submit', function(ev){
        ev.preventDefault();
        var n = name.value.replace(/^\s+|\s+$/g, '');
        if(!n || !due.value){ v.msg.textContent = 'A name and a due date.'; return; }
        write('page_bill_add', {p_name: n, p_amount: amt.value === '' ? null : Number(amt.value),
          p_due: due.value, p_repeat: rep.value}, v);
        name.value = amt.value = due.value = '';
      });
      draw(v, items());
      return I.add(v);
    }});

  return {
    load: reload,
    /* the bills Requires Action shows as read-only rows */
    soon: function(){
      return soon().map(function(it){
        var d = until(it);
        return {name: it.name, detail: (it.amt != null ? (it.est ? '~' : '') + TEREC.money(it.amt) + ' · ' : '') + when(it), days: d};
      });
    },
    active: function(){ return I.size() > 0; }
  };
})();
