/* ==========================================================================
   CARDS: the card list the Master List of Cards artifact sends the page.

   The artifact is the main source for the cards and their iterations. It decides which cards exist, what they are called,
   what the gallery says about them and which are still to come; it is synced
   into norns_app_cards (tools/cards-manifest.mjs) and read here with page_cards.
   What a card DOES stays in the app: a card's data, taps and markup live in its
   module and its template, so a card the artifact lists with no code behind it
   is a "Coming" placeholder, never a broken card.

   The last list that loaded is kept on the device and read again at start, so
   the page works offline and before the first read finishes; a failed or empty
   read keeps it. With no list at all the app behaves as it did before this
   file: every card with code is offered.

   A row: {id, kind: card|sheet, status: live|planned, page (history|now|ahead), sort, type,
   version, title, blurb, source}. A sort below zero is kept for saved layouts
   but not offered in the gallery.
   ========================================================================== */
var TECARDS = (function(){
  var KEY = 'te.cards', by = {}, list = [];

  function take(rows){
    var next = {}, ok = false;
    rows.forEach(function(r){
      if(!r || typeof r.id !== 'string' || r.kind === 'sheet'){ return; }
      next[r.id] = r;
      if(r.status === 'live'){ ok = true; }
    });
    /* a list with nothing live in it is a broken sync, not an instruction */
    if(!ok){ return false; }
    by = next;
    list = rows.filter(function(r){ return r && r.kind !== 'sheet' && typeof r.id === 'string'; });
    return true;
  }

  try {
    var saved = JSON.parse(localStorage.getItem(KEY) || 'null');
    if(Array.isArray(saved)){ take(saved); }
  } catch(e){}

  function active(){ return list.length > 0; }

  /* The three pages of the master list: History looks back, Now is what is
     current or needs you, Ahead is deadlines and windows. Rows synced before
     the rename may still carry the old keys. */
  var PAGES = [{id: 'history', name: 'History', sub: 'Looks back'},
               {id: 'now', name: 'Now', sub: 'Current and needs you'},
               {id: 'ahead', name: 'Ahead', sub: 'Deadlines and windows'}];
  var OLD = {urd: 'history', verdandi: 'now', skuld: 'ahead'};

  return {
    active: active,
    has: function(id){ return !!by[id]; },
    get: function(id){ return by[id] || null; },

    /* the ids of the cards with code that the gallery should offer, in the
       artifact's order; all of them while no list has loaded */
    offered: function(ids){
      if(!active()){ return ids; }
      var out = ids.filter(function(id){
        var r = by[id];
        return r && r.status === 'live' && r.sort >= 0;
      });
      var rank = {};
      list.forEach(function(r, i){ rank[r.id] = i; });
      return out.sort(function(a, b){ return rank[a] - rank[b]; });
    },

    /* cards the artifact lists that have no code yet */
    coming: function(){
      return list.filter(function(r){ return !TEW.defs[r.id] && r.sort >= 0; });
    },

    pages: function(){ return PAGES; },
    page: function(id){ var r = by[id]; return r ? (OLD[r.page] || r.page || '') : ''; },

    type: function(id, was){ var r = by[id]; return (r && r.type) || was; },
    version: function(id, was){ var r = by[id]; return (r && r.version) || was; },
    blurb: function(id){ var r = by[id]; return (r && r.blurb) || ''; },
    title: function(id, was){ var r = by[id]; return (r && r.title) || was; },

    load: function(){
      if(!window.TERPC){ return; }
      window.TERPC('page_cards', {}, function(err, data){
        if(err || !Array.isArray(data) || !take(data)){ return; }
        try { localStorage.setItem(KEY, JSON.stringify(data)); } catch(e){}
        document.dispatchEvent(new CustomEvent('tecards'));
      });
    }
  };
})();
