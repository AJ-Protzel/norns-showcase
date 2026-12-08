/* ==========================================================================
   BALANCES: what every linked account holds right now, in groups: checking,
   savings, credit, other. Read through page_monarch_data(), the same call the
   Net Worth cards use, when a page holding the card is opened, when the app
   comes back to the front on it and on a pull to refresh. Credit cards arrive
   negative. An account with no balance yet is left out.
   ========================================================================== */
(function(){
  /* Cash, Investments and Liabilities, as in the bank apps. Investments
     is a closed drop-down; a card owes what it holds, so it reads positive. */
  var GROUPS = [['cash', 'Cash', ['checking', 'savings']], ['investment', 'Investments', ['investment']],
                ['credit', 'Liabilities', ['credit']], ['other', 'Other', ['other']]];
  var I = TEW.list(), data = null, failed = false, busy = false;

  function $(id){ return document.getElementById(id); }
  function el(tag, cls, text){
    var e = document.createElement(tag);
    if(cls){ e.className = cls; }
    if(text != null){ e.textContent = text; }
    return e;
  }
  function money(v){
    var s = Math.abs(v).toLocaleString('en-US', {style: 'currency', currency: 'USD',
      minimumFractionDigits: 2, maximumFractionDigits: 2});
    return (v < 0 ? '−' : '') + s;
  }
  function groupOf(kind){
    for(var i = 0; i < GROUPS.length; i++){ if(GROUPS[i][2].indexOf(kind) >= 0){ return GROUPS[i][0]; } }
    return 'other';
  }
  function ago(iso){
    var t = iso ? new Date(iso).getTime() : NaN;
    if(isNaN(t)){ return ''; }
    var m = Math.max(0, Math.round((Date.now() - t) / 60000));
    if(m < 1){ return 'just now'; }
    if(m < 60){ return m + (m === 1 ? ' minute ago' : ' minutes ago'); }
    var h = Math.round(m / 60);
    if(h < 24){ return h + (h === 1 ? ' hour ago' : ' hours ago'); }
    var d = Math.round(h / 24);
    return d + (d === 1 ? ' day ago' : ' days ago');
  }

  function draw(v, accts, bad){
    v.err.hidden = !bad;
    v.err.textContent = bad ? 'Could not read the balances. Pull down to try again.' : '';
    if(!accts){ return; }
    v.body.textContent = '';
    var net = 0;
    GROUPS.forEach(function(g){
      var rows = accts.filter(function(a){ return a.balance != null && groupOf(a.kind) === g[0]; });
      if(!rows.length){ return; }
      var owed = g[0] === 'credit', cash = g[0] === 'cash';
      var total = rows.reduce(function(s, a){ return s + (Number(a.balance) || 0); }, 0);
      net += total;
      var shownTotal = owed ? Math.abs(total) : total;
      var wrap = g[0] === 'investment' ? el('details', 'bal-group') : el('div', 'bal-group');
      var head = el(g[0] === 'investment' ? 'summary' : 'div', 'bal-head');
      head.appendChild(el('span', 'cat-name', g[1]));
      head.appendChild(el('span', 'bal-sum' + (owed || total < 0 ? ' neg' : cash ? ' pos' : ''), money(shownTotal)));
      wrap.appendChild(head);
      rows.forEach(function(a){
        var bal = Number(a.balance) || 0, r = el('div', 'rec-row');
        var main = el('span', 'rec-main');
        /* the label already names the institution */
        main.appendChild(el('span', 'todo-text', a.label || a.name));
        var meta = [a.label ? '' : a.bank, a.last4 ? '···· ' + a.last4 : ''].filter(Boolean).join(' ');
        if(meta){ main.appendChild(el('span', 'txn-meta', meta)); }
        r.appendChild(main);
        var side = el('span', 'rec-side');
        side.appendChild(el('span', 'rec-amt' + (owed || bal < 0 ? ' neg' : cash ? ' pos' : ''), money(owed ? Math.abs(bal) : bal)));
        var when = ago(a.as_of);
        if(when){ side.appendChild(el('span', 'txn-meta', when)); }
        r.appendChild(side);
        wrap.appendChild(r);
      });
      v.body.appendChild(wrap);
    });
    if(!v.body.firstChild){ v.body.appendChild(el('p', 'all-clear', 'No balances yet.')); }
    v.net.textContent = money(net);
    v.net.hidden = !v.body.querySelector('.bal-head');
  }
  function drawAll(){ I.each(function(v){ draw(v, data, failed); }); }

  function load(){
    if(busy || $('app').hidden || !window.TERPC){ return; }
    if(!I.some(function(v){ return TEW.shown(v.card); })){ return; }
    busy = true;
    window.TERPC('page_monarch_data', {}, function(err, d){
      busy = false;
      failed = !!(err || !d);
      if(!failed){ data = d.accounts || []; }
      drawAll();
    });
  }

  TEW.define('balance.accounts', {type: 'Balances', version: 'By account', title: 'Account Balances', tab: 'Balances',
    mount: function(card, c){
      var v = {card: card, body: c.r('body'), net: c.r('net'), err: c.r('err')};
      if(c.sample){
        draw(v, [{name: 'Everyday', kind: 'checking', balance: 3120.5, last4: '1234'},
                 {name: 'Reserve', kind: 'savings', balance: 8400, last4: '5678'},
                 {name: 'Brokerage', kind: 'investment', balance: 734.49},
                 {name: 'Card', kind: 'credit', balance: -412.18, last4: '9012'}], false);
        return;
      }
      draw(v, data, failed);
      var remove = I.add(v);
      load();
      return remove;
    }});

  /* a card added to the page on screen is placed after it mounts, and adding
     one does not change the page, so 'tepage' alone never fires for it */
  document.addEventListener('telayout', load);
  document.addEventListener('tepage', load);
  document.addEventListener('visibilitychange', function(){ if(!document.hidden){ load(); } });
  document.addEventListener('terefresh', load);
  new MutationObserver(load).observe($('app'), {attributes: true, attributeFilter: ['hidden']});
})();
