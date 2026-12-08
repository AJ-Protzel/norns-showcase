/* ==========================================================================
   DEMO DATA: an invented household, shaped exactly like what the database
   functions return.

   Every name, merchant, claim, sender and account here is made up. Dates are
   built from today, so the page always looks like a morning in use: four
   months of charges, credits part-used in their current cycle, bills coming
   due, a settlement closing soon. The random numbers are seeded, so every
   load and every reset draws the same household.

   TEDEMO() returns {data: page_data(), cards: page_cards(), monarch:
   page_monarch_data(), highlights: page_highlights(), bills: page_bills(),
   mailcheck: page_mailcheck()}; data.js answers each call from it.
   ========================================================================== */

/* the three pages the card list places cards on */
window.TEDEMOPAGES = [{id: 'history', name: 'History'}, {id: 'now', name: 'Now'},
                      {id: 'ahead', name: 'Ahead'}];

window.TEDEMO = function(){
  var seed = 20260928;
  function rnd(){ seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }
  function pick(a){ return a[Math.floor(rnd() * a.length)]; }
  function between(lo, hi){ return Math.round((lo + rnd() * (hi - lo)) * 100) / 100; }

  var MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  var today = new Date(new Date().toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles' }));
  function ago(n){ return new Date(today.getFullYear(), today.getMonth(), today.getDate() - n); }
  function iso(d){
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
  }
  function label(d){ return MON[d.getMonth()] + ' ' + d.getDate(); }
  function hoursAgo(h){ return new Date(Date.now() - h * 3600000).toISOString(); }

  /* ---- accounts and transactions ---- */
  var accounts = { '1': 'Northwind Checking', '2': 'AmEx Gold', '3': 'AmEx Platinum',
                   '4': 'Everyday Visa', '5': 'Northwind Savings', '6': 'Contoso Brokerage' };
  var account_kinds = { '1': 'checking', '2': 'credit', '3': 'credit', '4': 'credit',
                        '5': 'savings', '6': 'investment' };
  var SPEND = {
    dining:   { acct: [2, 2, 3], per: 0.3, lo: 6, hi: 26,
                names: ['Blue Door Cafe', 'Taqueria Sol', 'Pho Garden', 'Corner Bakery',
                        'Luna Pizza', 'Sushi Kaito', 'Harbor Coffee'] },
    grocery:  { acct: [2], per: 0.22, lo: 14, hi: 60,
                names: ["Trader Joe's", 'Safeway', 'Farmers Market', "Trader Joe's", 'Safeway', 'Costco'] },
    shopping: { acct: [4, 4, 3], per: 0.12, lo: 8, hi: 40,
                names: ['Target', 'Amazon', 'REI', 'Home Depot', 'Lululemon'] },
    gas:      { acct: [4], per: 0.14, lo: 36, hi: 64, names: ['Shell', 'Chevron', 'Arco'] },
    travel:   { acct: [3], per: 0.04, lo: 18, hi: 260, names: ['Alaska Airlines', 'Hilton', 'Lyft'] }
  };
  /* monthly charges the Subscriptions and Bills cards find on their own */
  var MONTHLY = [['PG&E', 88, 3, 'utility'], ['Comcast Xfinity', 70, 8, 'utility'],
                 ['Verizon Wireless', 95, 14, 'utility'], ['Spotify', 11.99, 19, 'shopping'],
                 ['Netflix', 15.49, 22, 'shopping'], ['Equinox', 25, 2, 'shopping'],
                 ['Cloud Storage Plus', 2.99, 11, 'shopping']];

  var txns = [], id = 1000;
  function add(d, desc, cat, amt, acct, prov, manual){
    txns.push({ id: id++, date: iso(d), desc: desc, cat: cat, amt: amt, prov: !!prov,
                acct: acct, manual: !!manual });
  }
  for(var n = 120; n >= 0; n--){
    var d = ago(n), prov = n <= 1;
    Object.keys(SPEND).forEach(function(cat){
      var s = SPEND[cat];
      if(rnd() < s.per){
        var name = pick(s.names);
        var amt = name === 'Costco' ? between(95, 160) : between(s.lo, s.hi);
        add(d, name, cat, -amt, pick(s.acct), prov);
      }
    });
    MONTHLY.forEach(function(b){
      if(d.getDate() === b[2]){ add(d, b[0], b[3], -b[1], b[0] === 'Equinox' ? 3 : 4, prov); }
    });
    if(d.getDay() === 5 && Math.round((today - d) / 86400000) % 14 < 7){
      add(d, 'Payroll Direct Deposit', 'income', 2850, 1, prov);
    }
    if(d.getDate() === 25){
      add(d, 'Card Payment', 'transfer', -between(900, 1600), 1, prov);
      add(d, 'Payment Thank You', 'transfer', between(900, 1600), 2, prov);
    }
  }
  /* settled charges with no category, for the Categorize sheet */
  add(ago(3), 'Sq Mountain Muse', null, -23.5, 4, false);
  add(ago(2), 'Tst Harbor Grill', null, -41.75, 2, false);
  /* a cash purchase typed in by hand, the only kind that can be deleted */
  add(ago(4), 'Farmers Market (cash)', 'grocery', -18, 1, false, true);
  /* statement credits, which the Credits card matches by name */
  var credit_postings = [
    { card: 'Gold', d: iso(ago(today.getDate() - 1)), amt: 10, desc: 'Dining Credit' },
    { card: 'Platinum', d: iso(ago(40)), amt: 75, desc: 'Lululemon Credit' },
    { card: 'Platinum', d: iso(ago(5)), amt: 12.95, desc: 'Walmart+ Credit' }
  ].filter(function(p){ return p.d <= iso(today) && p.d.slice(0, 4) === iso(today).slice(0, 4); });
  credit_postings.forEach(function(p){
    add(new Date(p.d + 'T12:00:00'), p.desc, 'transfer', p.amt,
        p.card === 'Gold' ? 2 : 3, false);
  });
  txns.sort(function(a, b){ return a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id; });

  /* ---- credits ---- */
  var y = today.getFullYear(), m = today.getMonth();
  var cyc = {
    monthly: y + '-' + ('0' + (m + 1)).slice(-2),
    quarterly: y + '-Q' + (Math.floor(m / 3) + 1),
    semiannual: y + '-H' + (m < 6 ? 1 : 2),
    annual: String(y)
  };
  function credit(id, card, name, amt, period, match, icon, claimed, extra){
    var c = { id: id, card: card, name: name, amt: amt, amt_dec: null, period: period,
              match: match, claimed: claimed || 0, claimed_cycle: claimed ? cyc[period] : null,
              claimed_as_of: claimed ? iso(ago(4)) : null, icon: icon, remind: true,
              expected_day: null };
    for(var k in (extra || {})){ c[k] = extra[k]; }
    return c;
  }
  var credits = [
    credit(1, 'Gold', 'Resy', 50, 'semiannual', 'resy', 'resy.com', 0),
    credit(2, 'Gold', 'Dining', 10, 'monthly', 'dining', null, 0),
    credit(3, 'Gold', 'Dunkin', 7, 'monthly', 'dunkin', 'dunkindonuts.com', 0),
    credit(4, 'Gold · Platinum', 'Uber Cash', 25, 'monthly', null, 'uber.com', 15,
           { amt_dec: 45 }),
    credit(5, 'Platinum', 'Lululemon', 75, 'quarterly', 'lululemon', 'lululemon.com', 0),
    credit(6, 'Platinum', 'Equinox', 25, 'monthly', 'equinox', 'equinox.com', 0),
    credit(7, 'Platinum', 'Walmart+', 12.95, 'monthly', 'walmart', 'walmart.com', 0),
    credit(8, 'Platinum', 'CLEAR Plus', 209, 'annual', 'clear', 'clearme.com', 209),
    credit(9, 'Platinum', 'Oura Ring', 200, 'annual', 'oura', 'ouraring.com', 0,
           { remind: false })
  ];

  function act(id, kind, text, detail, file_to, due, watch){
    return { id: id, kind: kind, text: text, detail: detail, done: false, file_to: file_to,
             verdict: null, note: null, due: due, watch: !!watch };
  }
  var data = {
    transactions: txns,
    accounts: accounts,
    account_kinds: account_kinds,
    sub_flags: { 'Cloud Storage Plus': 'yes' },
    synced: label(today) + ' at 8:30 AM',
    jobs: { counts: { application: 38, rejection: 14, interview: 3 } },
    todos: [
      { id: 1, text: 'Renew car registration', done: false, detail: 'Due ' + label(ago(-12)) + ' · online, about $180' },
      { id: 2, text: 'Book a haircut', done: false, detail: null },
      { id: 3, text: 'Return the hiking boots', done: true, detail: 'REI · label printed' }
    ],
    backlog: [
      { id: 4, text: 'Scan the old tax returns', done: false, detail: null },
      { id: 5, text: 'Compare internet plans', done: false, detail: 'Current plan ends in January' }
    ],
    actions: [
      act(11, 'bill', 'Water bill payment failed', '$64.20 · retry before the due date', 'Money',
          ago(-5).toISOString()),
      act(12, 'interview', 'Interview with Fabrikam Data', 'Video call · 45 minutes', 'Jobs',
          ago(-2).toISOString()),
      act(10, 'draft', 'Reply to Jordan about Saturday',
          'Draft says: Saturday works, 9am at the trailhead?', null, null),
      act(13, 'mail', 'School pickup moved to 2:15 on Friday', 'From the front office', 'Save', null, true),
      act(14, 'invite', 'Book club', label(ago(-11)) + ', 7:00 PM · waiting on your reply', null, null),
      act(15, 'followup', 'Follow up with Contoso Analytics', 'Applied 12 days ago, no answer yet',
          'Jobs', null)
    ],
    push_key: null,
    credit_postings: credit_postings,
    credits: credits,
    settlements: [
      { id: 21, title: 'Northwind Telecom data breach', url: 'https://example.com/claims/northwind',
        deadline: iso(ago(-9)), payout: 'up to $2,500', proof: false,
        evidence: 'Northwind Wireless bills on your Visa from 2022 to 2024', claim_id: null,
        status: 'new', asks_about: null, notes: null },
      { id: 22, title: 'Contoso smart speaker defect', url: 'https://example.com/claims/contoso',
        deadline: iso(ago(-40)), payout: '$15 to $40', proof: null,
        evidence: 'A common household device; nothing on record either way', claim_id: null,
        status: 'ask', asks_about: 'a Contoso smart speaker bought 2019 to 2023', notes: null },
      { id: 23, title: 'Fabrikam Bank overdraft fees', url: 'https://example.com/claims/fabrikam',
        deadline: iso(ago(12)), payout: 'pro rata', proof: false,
        evidence: 'Notice emailed to you on ' + label(ago(30)), claim_id: 'FBK-48213-QX',
        status: 'ongoing', asks_about: null, notes: null }
    ],
    settlement_statuses: ['ask', 'new', 'ongoing', 'done', 'skipped'],
    settings: {},
    usage: { cloudflare: { limit: 500, used: 64 }, db_bytes: 31e6, db_limit: 500 * 1024 * 1024 },
    problems: [
      { tag: 'Settlement', txt: 'Northwind Telecom data breach: claim closes in 9 days',
        detail: 'up to $2,500 · File it from the Class Action Claims card.' }
    ]
  };

  /* ---- net worth: a year of daily balances that drift upward ---- */
  var ACCTS = [
    ['1', 'Checking', 'Northwind', 'checking', 6400, 3200],
    ['5', 'Savings', 'Northwind', 'savings', 18200, 9000],
    ['6', 'Brokerage', 'Contoso', 'investment', 24500, 15000],
    ['2', 'Gold', 'AmEx', 'credit', -1350, -900],
    ['3', 'Platinum', 'AmEx', 'credit', -2100, -1200],
    ['4', 'Everyday Visa', 'Northwind', 'credit', -420, -300]
  ];
  var balances = [];
  for (var k = 365; k >= 0; k--) {
    var day = iso(ago(k));
    ACCTS.forEach(function(a, i){
      var drift = a[4] - (a[4] - a[5]) * (k / 365);
      var wobble = Math.sin((k + i * 11) / 9) * Math.abs(a[4]) * 0.03;
      balances.push({ acct: a[0], d: day, bal: Math.round((drift + wobble) * 100) / 100 });
    });
  }
  var monarch = {
    accounts: ACCTS.map(function(a){
      return { id: a[0], name: a[1], label: accounts[a[0]], kind: a[3], owner: 'household',
               bank: a[2], last4: null, balance: a[4], as_of: hoursAgo(3) };
    }),
    balances: balances
  };

  /* ---- mail: highlights and what the sweep labeled this week ---- */
  var highlights = [
    { sender: 'office@school.example.com', name: 'Front Office', n: 2,
      note: 'Field trip form due Friday', at: hoursAgo(2), thread: 'demo-1' },
    { sender: 'pharmacy@example.com', name: 'Corner Pharmacy', n: 1,
      note: 'Prescription ready for pickup', at: hoursAgo(26), thread: 'demo-2' }
  ];
  var MAIL = [
    ['orders@shop.example.com', 'Example Shop', 'Your order has shipped', 'Deliveries', 'Arriving Thursday. Track your package.'],
    ['jobs@board.example.com', 'Job Board', 'New roles matching "data analyst"', 'Jobs', 'Five new roles near you this week.'],
    ['deals@coffee.example.com', 'Harbor Coffee', '20% off this weekend', 'Coupons', 'Show this email at the counter.'],
    ['billing@utility.example.com', 'City Water', 'Your statement is ready', 'Money', 'Amount due $64.20.'],
    ['news@digest.example.com', 'Morning Digest', 'Five things to know today', 'Digest', 'The day in brief.'],
    ['promo@prizes.example.net', 'Prize Center', 'You have been selected!', 'Junk', 'Claim your reward now.'],
    ['june@family.example.com', 'June', 'Photos from Sunday', 'Family', 'Here are the pictures I promised.']
  ];
  var mailcheck = MAIL.map(function(r, i){
    return { id: 'demo-msg-' + i, thread: 'demo-th-' + i, from: r[0], name: r[1], subject: r[2],
             label: r[3], at: hoursAgo(5 + i * 9), flag: false, should: null, note: null, body: r[4] };
  });

  /* ---- bills typed in on the Bills card ---- */
  var bills = [
    { id: 41, name: 'Rent', amt: 2150, due: iso(ago(-6)), repeat: 'monthly' },
    { id: 42, name: 'Car insurance', amt: 612, due: iso(ago(-2)), repeat: 'yearly' },
    { id: 43, name: 'Dentist copay', amt: 40, due: iso(ago(-19)), repeat: null }
  ];

  return { next_id: 9000, data: data, cards: window.TEDEMOCARDS(), monarch: monarch,
           highlights: highlights, mailcheck: mailcheck, bills: bills };
};

/* ==========================================================================
   The card list (page_cards). Live it comes from the Master List of Cards and
   decides which cards the gallery offers, what each is called and which page
   it starts on.
   ========================================================================== */
window.TEDEMOCARDS = function(){
  function c(id, page, sort, type, version, title, blurb, status){
    return { id: id, kind: 'card', status: status || 'live', page: page, sort: sort, type: type,
             version: version, title: title, blurb: blurb, source: null, template: null };
  }
  return [
    c('balance.spending', 'history', 1, 'Spending', 'Heatmap', 'Daily Spending, Last 4 Weeks',
      'Four weeks of days shaded by spend, with each week total.'),
    c('money.categories', 'history', 2, 'Money', 'Spend by category', 'Monthly Spend by Category',
      'Bars by category for the month, income last.'),
    c('money.transactions', 'history', 3, 'Money', 'Transactions', 'Transactions by Month and Account',
      'The ledger by day; tap a row to rename or recategorize. An account bar filters it by account.'),
    c('networth.trend', 'history', 4, 'Net Worth', 'Trend', 'Net Worth Over Time', 'Net worth over time.'),
    c('alerts.jobs', 'history', 5, 'Job Tracking', 'Counts', 'Job Applications Tally',
      'Applications, rejections and interviews, all-time.'),
    c('alerts.subs', 'history', 7, 'Subscriptions', 'List', 'Subscriptions and Monthly Cost',
      'Monthly and yearly charges found in the bank rows, plus any merchant you confirm, with what each costs per month.'),
    c('money.full', 'history', -1, 'Money', 'Whole card', 'Monthly Money Overview',
      'Month, categories and ledger in one card. Hidden from the gallery; kept for saved layouts.'),
    c('alerts.action', 'now', 1, 'Requires Action', 'List', 'Action Items: Mail, Bills and Jobs',
      'Mail items, bills, interviews, job follow-ups and settlement problems. Tap to cross off.'),
    c('alerts.todo', 'now', 2, 'To Do', 'List', 'My To-Do List', 'Your own list, with a backlog behind it.'),
    c('alerts.highlights', 'now', 3, 'Highlights', 'List', 'Mail Highlights',
      'Mail worth knowing but not worth a push, kept 7 days or until dismissed.'),
    c('alerts.mailcheck', 'now', 4, 'Mail Check', 'List', 'Mail Sorting Review',
      'What the mail sweep labeled in the last 7 days, to check it.'),
    c('money.figures', 'now', 6, 'Money', 'In, out and net', 'Month In, Out and Net',
      'In, out and net for one month.'),
    c('networth.total', 'now', 7, 'Net Worth', 'Total', 'Net Worth Today', 'Assets against debts, one total.'),
    c('fx.exchange', 'now', 8, 'Exchange', 'Chart', 'Currency Exchange Timing',
      'When to convert between any two currencies.'),
    c('balance.paycheck', 'now', 9, 'Paycheck', 'Last and next', 'Paycheck Last and Next',
      'The regular paycheck found in the income rows: the last deposit and the next one expected.'),
    c('balance.accounts', 'now', 10, 'Balances', 'By account', 'Account Balances',
      'What every linked account holds right now, with a total.'),
    c('balance.week', 'now', 12, null, null, 'Weekly Spend vs Cap',
      'Spend so far this week against the weekly cap, with days left.', 'planned'),
    c('balance.credits', 'ahead', 1, 'Credits', 'List', 'Card Credits Left to Use',
      'Card credits with what is claimed and the days left.'),
    c('alerts.settlements', 'ahead', 3, 'Settlements', 'List', 'Class Action Claims',
      'Class actions you likely qualify for, with the deadline and claim link.'),
    c('alerts.bills', 'ahead', 4, 'Bills Due', 'List', 'Bills Due Soon',
      'What is owed, soonest first: bills typed in, monthly utility charges from the bank rows, and bill items from the mail.')
  ];
};
