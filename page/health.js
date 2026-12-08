/* ==========================================================================
   SYSTEM HEALTH: a card at the foot of Settings, not a popup. It shows the bank
   feed, the mail watch and mail reading: what is failing or behind, or that
   all is clear, and when the bank last synced. Problems are worked out by the
   database on every load (norns_problems) and clear themselves; alerts.js
   passes in the ones tagged Bank, Watch and Extract and counts them toward
   the home-screen badge.
   ========================================================================== */
var TEHEALTH = (function(){
  var probs = [], synced = '', body = null, sub = null;

  function mk(tag, cls, text){
    var e = document.createElement(tag);
    if(cls){ e.className = cls; }
    if(text != null){ e.textContent = text; }
    return e;
  }

  function draw(){
    if(!body){ return; }
    sub.textContent = probs.length ? probs.length + (probs.length === 1 ? ' problem' : ' problems') : 'All clear';
    body.textContent = '';
    var ul = mk('ul', 'act');
    probs.forEach(function(p){
      var li = mk('li', 'act-problem');
      li.appendChild(mk('span', 'tag', p.tag));
      var w = mk('span', 'act-body');
      w.appendChild(mk('span', 'todo-text', p.txt));
      if(p.detail){ w.appendChild(mk('span', 'txn-meta', p.detail)); }
      li.appendChild(w);
      ul.appendChild(li);
    });
    if(probs.length){ body.appendChild(ul); }
    else { body.appendChild(mk('p', 'all-clear', 'The bank feed, the mail watch and mail reading are all running.')); }
    if(synced){ body.appendChild(mk('p', 'health-line', 'Bank last synced ' + synced)); }
  }

  return {
    /* the card, built once for Settings */
    card: function(){
      var s = mk('section', 'card plain set-card');
      var head = mk('div', 'card-head');
      head.appendChild(mk('h2', null, 'System health'));
      sub = mk('span', 'count');
      head.appendChild(sub);
      body = mk('div', 'card-body set-body');
      s.appendChild(head);
      s.appendChild(body);
      draw();
      return s;
    },
    count: function(){ return probs.length; },
    /* the problems tagged Bank, Watch or Extract, every load */
    set: function(list){ probs = (list || []).slice(); draw(); },
    synced: function(s){ synced = s || ''; draw(); }
  };
})();
