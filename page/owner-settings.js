/* ==========================================================================
   SETTINGS on the owner's site (the owner only): a page like the others, opened by
   the gear tab. Cards for notifications, change password,
   Usage (free-plan headroom) and System health; then Sign out and the version
   outside any card, at the very bottom.
   The friends' site loads settings.js instead (it defines TESETTINGS first,
   so this file does nothing there).
   ========================================================================== */
(function(){
  if(window.TESETTINGS){ return; }
  var page = null, usage = null, gear = null;
  function el(tag, cls, text){
    var e = document.createElement(tag);
    if(cls){ e.className = cls; }
    if(text != null){ e.textContent = text; }
    return e;
  }
  function button(text, cls, fn){
    var b = el('button', cls || 'set-btn', text);
    b.type = 'button';
    b.addEventListener('click', fn);
    return b;
  }
  function section(title){
    var s = el('section', 'card plain set-card');
    var head = el('div', 'card-head');
    head.appendChild(el('h2', null, title));
    var body = el('div', 'card-body set-body');
    s.appendChild(head);
    s.appendChild(body);
    return {sec: s, body: body};
  }
  function strip(){ return document.getElementById('ptabs'); }
  function isOpen(){ return !!page && !page.hidden; }
  function select(on){
    Array.prototype.forEach.call(strip().querySelectorAll('.ptab[role="tab"]'), function(b){
      if(on){ b.setAttribute('aria-selected', 'false'); }
    });
    gear.setAttribute('aria-selected', String(on));
  }
  function close(){
    if(!isOpen()){ return; }
    page.hidden = true;
    document.getElementById('pages').hidden = false;
    gear.setAttribute('aria-selected', 'false');
  }
  function build(){
    page = el('div', 'set-page');
    page.hidden = true;
    var note = section('Notifications');
    /* the flip and the two ask buttons live in the page chrome (alerts.js
       finds them by id); they are moved here, not copied */
    ['notifySwitch', 'pushAsk', 'badgeAsk'].forEach(function(id){
      var n = document.getElementById(id);
      if(n){ note.body.appendChild(id === 'notifySwitch' ? n.parentNode : n); }
    });
    page.appendChild(note.sec);
    var acct = section('Change password');
    function field(label, auto){
      var f = el('label', 'set-field');
      f.appendChild(el('span', 'set-label', label));
      var i = el('input', 'set-input');
      i.type = 'password';
      i.setAttribute('autocomplete', auto);
      i.setAttribute('minlength', '8');
      f.appendChild(i);
      acct.body.appendChild(f);
      return i;
    }
    var pw = field('New password', 'new-password');
    var pw2 = field('Confirm new password', 'new-password');
    var msg = el('p', 'set-msg');
    msg.hidden = true;
    function say(t, bad){ msg.textContent = t; msg.hidden = !t; msg.classList.toggle('bad', !!bad); }
    var save = button('Update password', 'set-btn go', function(){
      if(pw.value.length < 8){ say('Use at least 8 characters.', true); return; }
      if(pw.value !== pw2.value){ say('The two passwords do not match.', true); return; }
      save.disabled = true;
      TEAPP.sb.auth.updateUser({password: pw.value}).then(function(res){
        if(res.error){ say(res.error.message, true); return; }
        pw.value = ''; pw2.value = '';
        say('Password updated.');
      }).then(function(){ save.disabled = false; });
    });
    acct.body.appendChild(save);
    acct.body.appendChild(msg);
    page.appendChild(acct.sec);
    usage = section('Usage');
    page.appendChild(usage.sec);
    if(window.TEHEALTH){ page.appendChild(TEHEALTH.card()); }
    /* outside any card, at the very bottom */
    var foot = el('div', 'set-foot');
    foot.appendChild(button('Reset the demo', 'set-btn', function(){
      close();
      TEAPP.signOut();
    }));
    foot.appendChild(el('p', 'set-ver', 'Version ' + window.NORNS_VERSION));
    page.appendChild(foot);
    document.getElementById('pages').parentNode.insertBefore(page, document.getElementById('pages'));
  }
  function open(){
    if(!page){ build(); }
    /* Cloudflare builds left and database space left, read at each open */
    usage.body.textContent = '';
    var lines = window.TEUSAGE ? TEUSAGE.lines() : [];
    lines.forEach(function(t){ usage.body.appendChild(el('p', 'set-status', t)); });
    usage.sec.hidden = !lines.length;
    document.getElementById('pages').hidden = true;
    page.hidden = false;
    select(true);
    window.scrollTo(0, 0);
  }
  /* opening any page tab leaves Settings; the layout redrawing keeps it open */
  document.addEventListener('tepage', close);
  document.addEventListener('telayout', function(){ if(isOpen()){ select(true); } });
  gear = el('button', 'ptab ptab-settings');
  gear.type = 'button';
  gear.setAttribute('role', 'tab');
  gear.setAttribute('aria-label', 'Settings');
  gear.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>';
  gear.addEventListener('click', function(){
    if(window.TEEDIT && document.body.classList.contains('editing')){ return; }
    open();
  });
  document.getElementById('ptabs').appendChild(gear);
})();
