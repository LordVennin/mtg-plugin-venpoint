/*
 * App: screens, host/guest protocol, and glue between Net, the draft
 * engines, the parser, and Scryfall.
 *
 * Protocol (all messages are plain JSON objects with a `t` field):
 *   guest -> host : {t:'hello', name}
 *                   {t:'pick', uid}          (cube: pick card by uid)
 *                   {t:'pickJs', index}      (jumpstart: pick offered pack)
 *   host  -> guest: {t:'welcome', id}
 *                   {t:'lobby', lobby}       (players + settings summary)
 *                   {t:'view', view, deck?}  (per-player draft view)
 *                   {t:'err', msg}
 *                   {t:'ended'}
 */

(function () {
  'use strict';

  var $ = function (sel) { return document.querySelector(sel); };
  var LS_SETUP = 'mtgdraft.setup.v1';
  var LS_NAME = 'mtgdraft.name.v1';
  var LS_TCG = 'mtgdraft.tcg.v1';

  var App = {
    role: null,          // 'host' | 'guest'
    myName: '',
    // host
    net: null,
    players: [],         // [{id, name, conn|null, connected}]  (host is players[0], conn=null)
    engine: null,
    game: null,          // MTGGame.Game once a post-draft game starts (host only)
    decks: {},           // host only: playerId -> submitted deck (built or uploaded)
    builder: null,       // this client's deck-building state
    buildVariant: 'standard', // cube/sealed variant the builder is building for
    vanguardDeals: {},   // host only: playerId -> vanguard cards dealt pre-draft
    sealedPools: null,   // host only: playerId -> sealed pool, while sealed runs
    solo: false,         // a solo playtest game is running (no room, no network)
    soloCards: null,     // the resolved deck, kept for instant restarts
    soloCommander: false,
    soloReturn: 'solo',  // where "End match" lands: 'solo' setup or 'workshop'
    tcg: 'mtg',          // which card game this client is set to: 'mtg' | 'ygo'
    sets: null,          // Scryfall set catalog for sealed, once loaded
    presets: null,       // site-owner preset lists (lists/ directory), once loaded
    postGame: 'lobby',   // which screen a finished match returns to: lobby|build|done
    setup: { mode: 'cube', cubeVariant: 'standard', cubeCards: null, jsPacks: null,
             vanguardCards: null, vgDeal: 1,
             sealedVariant: 'standard', sealedStyle: 'pool', sealedSet: null, sealedSetName: '',
             sealedPacks: 6, sealedCards: null,
             packSize: 15, packsPerPlayer: 3, jsChoices: 3, jsPacksPerPlayer: 2 },
    // guest
    conn: null,
    myId: null,
    lastView: null,
    lastDeck: null,
    selectedUid: null
  };

  /* ---------------- screen switching ---------------- */

  function show(screen) {
    ['home', 'lobby', 'draft', 'done', 'build', 'game', 'workshop', 'solo'].forEach(function (s) {
      $('#screen-' + s).hidden = (s !== screen);
    });
  }

  function toast(msg, isError) {
    var el = $('#toast');
    el.textContent = msg;
    el.className = isError ? 'toast error show' : 'toast show';
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.className = 'toast'; }, 4000);
  }

  /* ---------------- which card game (the first gate) ---------------- */

  /** The game this table is playing: the host's/local gate choice, or the
   *  lobby's when joined as a guest (the room dictates). */
  function currentTcg() {
    if (App.role === 'guest' && App.lobby && App.lobby.tcg) return App.lobby.tcg;
    return App.tcg;
  }

  /** The card database matching the current game. Same interface both ways:
   *  resolve / toCardObjects / searchCards. */
  function cardSource() {
    return currentTcg() === 'ygo' ? YGO : Scryfall;
  }

  /** Engine options for the current game, merged over mode-specific ones. */
  function systemGameOpts(base) {
    if (currentTcg() === 'ygo') {
      return Object.assign({}, base || {}, { game: 'ygo', startLife: 8000, handSize: 5 });
    }
    return base || {};
  }

  /** Static screens carry MTG-flavored examples by default; swap the copy
   *  whenever the gate changes so a Yu-Gi-Oh! player never sees Sol Rings. */
  function applyTcgText() {
    var ygo = App.tcg === 'ygo';
    $('#home-host-title').textContent = ygo ? 'Host a game' : 'Host a draft';
    $('#home-join-title').textContent = ygo ? 'Join a game' : 'Join a draft';
    $('#home-ws-hint').textContent = ygo
      ? 'Build and manage full decks — search the whole Yu-Gi-Oh! card database, save them for game night. No room needed.'
      : 'Build and manage full custom decks — search all of Magic, save them for game night. No room needed.';
    $('#solo-hint').innerHTML = ygo
      ? 'Paste a deck list, or grab a preset / one of your saved decks below. One card per line ' +
        '(<code>3 Blue-Eyes White Dragon</code>) — extra-deck cards are split out automatically. ' +
        'Games start at 8000 LP with 5-card hands.'
      : 'Paste a deck list, or grab a preset / one of your saved decks below. ' +
        'Mark a commander with a <code>Commander</code> header (or <code>*CMDR*</code> on its line) ' +
        'to start commander-style — command zone, 40 life. Everything on the play surface works: ' +
        'draw, mulligan, scry, mill, dice, tokens…';
    $('#solo-text').placeholder = ygo
      ? '3 Blue-Eyes White Dragon\n3 Mystical Space Typhoon\n1 Blue-Eyes Ultimate Dragon\n…'
      : '4 Lightning Bolt\n4 Monastery Swiftspear\n20 Mountain\n…';
    $('#ws-search').placeholder = ygo ? '🔍 Search all of Yu-Gi-Oh!…' : '🔍 Search all of Magic…';
    $('#ws-syntax-hint').innerHTML = ygo
      ? 'Type part of a card name (<code>blue-eyes</code>, <code>mirror force</code>). Click a result to add it.'
      : 'Full Scryfall syntax works: <code>t:goblin o:haste c:r cmc&lt;3</code>. Click a result to add it.';
  }

  function initTcgGate() {
    var saved = localStorage.getItem(LS_TCG);
    if (saved === 'ygo') { App.tcg = 'ygo'; $('#gg-ygo').checked = true; }
    ['mtg', 'ygo'].forEach(function (g) {
      $('#gg-' + g).addEventListener('change', function () {
        App.tcg = $('#gg-ygo').checked ? 'ygo' : 'mtg';
        try { localStorage.setItem(LS_TCG, App.tcg); } catch (e) { /* fine */ }
        renderPresetRows(); // preset files are per-game
        applyTcgText();
      });
    });
    applyTcgText();
  }

  /* ---------------- home screen ---------------- */

  function initHome() {
    // Inside a Venpoint session the account's username IS the identity: the
    // name step disappears entirely. That keeps table names honest and makes
    // seat-reclaim on reconnect deterministic (it matches by name). The
    // standalone build keeps the manual name box unchanged.
    var venName = VenpointStore.available() ? VenpointStore.user() : null;

    if (venName) {
      venName = venName.slice(0, 24);
      $('#name-input').hidden = true;
      var nameLabel = document.querySelector('label[for="name-input"]');
      if (nameLabel) nameLabel.hidden = true;
      var asLine = document.createElement('p');
      asLine.className = 'hint venpoint-identity';
      asLine.textContent = 'Playing as ' + venName + ' — your Venpoint account';
      $('#name-input').parentNode.insertBefore(asLine, $('#name-input'));
    } else {
      var saved = localStorage.getItem(LS_NAME);
      if (saved) $('#name-input').value = saved;
    }

    function currentName() {
      if (venName) return venName;
      var typed = $('#name-input').value.trim();
      if (typed) localStorage.setItem(LS_NAME, typed);
      return typed;
    }

    $('#btn-host').addEventListener('click', function () {
      var name = currentName();
      if (!name) return toast('Enter your name first.', true);
      startHosting(name);
    });

    $('#btn-join').addEventListener('click', function () {
      var name = currentName();
      var code = $('#code-input').value;
      if (!name) return toast('Enter your name first.', true);
      if (!Net.normalizeCode(code)) return toast('Enter a room code.', true);
      startJoining(name, code);
    });
  }

  /* ---------------- hosting ---------------- */

  function startHosting(name) {
    App.role = 'host';
    App.myName = name;
    App.myId = 'p0';
    App.players = [{ id: 'p0', name: name, conn: null, connected: true }];

    $('#btn-host').disabled = true;
    App.net = Net.host({
      onOpen: function (code) {
        $('#btn-host').disabled = false;
        $('#room-code').textContent = code;
        show('lobby');
        $('#host-panel').hidden = false;
        $('#guest-panel').hidden = true;
        loadSavedSetup();
        renderLobby();
      },
      onConnection: function (conn) { /* wait for hello */ },
      onMessage: function (conn, msg) { hostHandleMessage(conn, msg); },
      onDisconnect: function (conn) {
        var p = App.players.find(function (pl) { return pl.conn === conn; });
        if (p) {
          p.connected = false;
          p.conn = null;
          if (!App.engine && !App.game) {
            // Lobby: keep the empty seat for a grace period so flaky
            // connections can reclaim it by name; drop it if they stay gone.
            var pid = p.id;
            setTimeout(function () {
              var still = App.players.find(function (pl) { return pl.id === pid; });
              if (still && !still.connected && !App.engine && !App.game) {
                App.players = App.players.filter(function (pl) { return pl.id !== pid; });
                delete App.decks[pid];
                broadcastLobby();
                renderLobby();
              }
            }, 90000);
          }
          broadcastLobby();
          renderLobby();
          renderTableStatus();
          toast(p.name + ' disconnected — their seat is saved.');
        }
      },
      onError: function (err) {
        $('#btn-host').disabled = false;
        toast(err.message || 'Connection error', true);
      },
      // Transient relay-connection news (lost/reconnected) — informational.
      onStatus: function (msgText) { toast(msgText); }
    });
  }

  function hostHandleMessage(conn, msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.t) {
      case 'hello': {
        var name = String(msg.name || 'Player').slice(0, 24);
        // Anyone with a disconnected seat of the same name reclaims it —
        // in the lobby, mid-draft, or mid-game.
        var ghost = App.players.find(function (p) {
          return !p.connected && p.name.toLowerCase() === name.toLowerCase();
        });
        // Mid-draft/mid-game, the same name reclaims its seat even while it
        // still LOOKS connected: a silently dropped socket only surfaces on
        // the relay's ~30s keepalive, and the player's quick reconnect must
        // not be locked out (or silently ignored) in the meantime.
        if (!ghost && (App.engine || App.game || App.sealedPools)) {
          ghost = App.players.find(function (p) {
            return p.id !== App.myId && p.name.toLowerCase() === name.toLowerCase();
          });
        }
        if (ghost) {
          ghost.conn = conn;
          ghost.connected = true;
          App.net.send(conn, { t: 'welcome', id: ghost.id });
          broadcastLobby();
          if (App.game) sendGameViewTo(ghost);
          else if (App.engine) sendViewTo(ghost);
          else if (App.sealedPools) sendSealedTo(ghost);
          else renderLobby();
          toast(ghost.name + ' reconnected.');
          renderTableStatus();
          return;
        }
        if (App.engine || App.game || App.sealedPools) {
          App.net.send(conn, { t: 'err', msg: 'A game is already in progress.' });
          return;
        }
        // Avoid duplicate display names in the lobby.
        var finalName = name;
        var n = 2;
        while (App.players.some(function (p) { return p.name.toLowerCase() === finalName.toLowerCase(); })) {
          finalName = name + ' ' + (n++);
        }
        var id = 'p' + Date.now().toString(36) + Math.floor(Math.random() * 1000);
        App.players.push({ id: id, name: finalName, conn: conn, connected: true });
        App.net.send(conn, { t: 'welcome', id: id });
        broadcastLobby();
        renderLobby();
        toast(finalName + ' joined.');
        break;
      }
      case 'pick':
      case 'pickJs': {
        var player = App.players.find(function (p) { return p.conn === conn; });
        if (player) hostApplyPick(player, msg);
        // A message from a connection that owns no seat (stale socket, race)
        // must never vanish silently — tell the sender to rejoin.
        else App.net.send(conn, { t: 'err', msg: 'You are not seated — rejoin with the same name to reclaim your seat.' });
        break;
      }
      case 'act': {
        var actor = App.players.find(function (p) { return p.conn === conn; });
        if (actor) hostApplyAction(actor, msg.action);
        else App.net.send(conn, { t: 'err', msg: 'You are not seated — rejoin with the same name to reclaim your seat.' });
        break;
      }
      case 'deck': {
        var builderP = App.players.find(function (p) { return p.conn === conn; });
        if (builderP && Array.isArray(msg.cards) && !App.game) {
          App.decks[builderP.id] = msg.cards.slice(0, 500);
          if (isDeckMode(App.setup.mode)) {
            broadcastLobby();
            renderLobby();
          } else {
            hostBroadcastReady();
            hostMaybeStartCubeGame();
          }
        }
        break;
      }
      case 'undeck': {
        var unreadyP = App.players.find(function (p) { return p.conn === conn; });
        if (unreadyP && !App.game) {
          delete App.decks[unreadyP.id];
          if (isDeckMode(App.setup.mode)) { broadcastLobby(); renderLobby(); }
          else hostBroadcastReady();
        }
        break;
      }
    }
  }

  function lobbySnapshot() {
    return {
      players: App.players.map(function (p) { return { id: p.id, name: p.name, connected: p.connected }; }),
      mode: App.setup.mode,
      tcg: App.tcg,
      poolInfo: poolInfoText(),
      deckReady: Object.keys(App.decks),
      started: !!App.engine || !!App.game || !!App.sealedPools
    };
  }

  function broadcastLobby() {
    var snap = lobbySnapshot();
    App.players.forEach(function (p) {
      if (p.conn) App.net.send(p.conn, { t: 'lobby', lobby: snap });
    });
  }

  function poolInfoText() {
    var s = App.setup;
    if (s.mode === 'sealed') {
      var styleLabel = s.sealedStyle === 'draft' ? 'Booster draft' : 'Sealed pool';
      var svLabel = s.sealedVariant === 'commander'
        ? 'Commander ' + styleLabel.toLowerCase() : styleLabel;
      if (!s.sealedCards) return svLabel + ': set not loaded yet';
      return svLabel + ': ' + (s.sealedSetName || s.sealedSet) + ' · ' +
        s.sealedPacks + ' boosters each (' + s.sealedCards.length + ' cards in the pool)';
    }
    if (s.mode === 'cube') {
      var vLabel = s.cubeVariant === 'commander' ? 'Commander cube'
        : s.cubeVariant === 'vanguard' ? 'Vanguard cube'
        : 'Cube';
      if (!s.cubeCards) return vLabel + ': not loaded yet';
      var extra = s.cubeVariant === 'vanguard'
        ? (s.vanguardCards
            ? ' · vanguard pool ' + s.vanguardCards.length + ' (deal ' + s.vgDeal + ')'
            : ' · vanguard pool NOT loaded')
        : '';
      return vLabel + ': ' + s.cubeCards.length + ' cards · ' + s.packsPerPlayer +
        ' packs of ' + s.packSize + extra;
    }
    if (s.mode === 'jumpstart') {
      return s.jsPacks
        ? 'Jumpstart: ' + s.jsPacks.length + ' packs · everyone picks ' + s.jsPacksPerPlayer
        : 'Jumpstart: no packs loaded yet';
    }
    var label = s.mode === 'commander' ? 'Commander'
      : App.tcg === 'ygo' ? 'Yu-Gi-Oh! constructed' : 'Constructed';
    var submitted = Object.keys(App.decks).length;
    var seated = App.players.length;
    return label + ' · ' + seated + ' player' + (seated === 1 ? '' : 's') + ' seated · ' +
      submitted + ' of ' + seated + ' deck' + (seated === 1 ? '' : 's') + ' submitted' +
      (seated < 2 ? ' · waiting for more players to join' : '');
  }

  /* ---------------- host setup panel ---------------- */

  function loadSavedSetup() {
    try {
      var raw = localStorage.getItem(LS_SETUP);
      if (!raw) { onModeChange(); return; } // nothing saved — still apply game gating
      var s = JSON.parse(raw);
      if (s.mode) $('#mode-' + s.mode).checked = true;
      if (s.cubeVariant) $('#cv-' + s.cubeVariant).checked = true;
      if (s.sealedVariant) $('#sv-' + s.sealedVariant).checked = true;
      if (s.sealedStyle) $('#ss-' + s.sealedStyle).checked = true;
      if (s.sealedPacks) $('#opt-sealed-packs').value = s.sealedPacks;
      if (s.cubeText) $('#cube-text').value = s.cubeText;
      if (s.jsText) $('#js-text').value = s.jsText;
      if (s.vgText) $('#vg-text').value = s.vgText;
      if (s.vgDeal) $('#opt-vgdeal').value = s.vgDeal;
      if (s.packSize) $('#opt-packsize').value = s.packSize;
      if (s.packsPerPlayer) $('#opt-packs').value = s.packsPerPlayer;
      if (s.jsChoices) $('#opt-choices').value = s.jsChoices;
      onModeChange();
    } catch (e) { /* corrupted save — ignore */ }
  }

  function saveSetup() {
    try {
      localStorage.setItem(LS_SETUP, JSON.stringify({
        mode: App.setup.mode,
        cubeVariant: App.setup.cubeVariant,
        sealedVariant: App.setup.sealedVariant,
        sealedStyle: App.setup.sealedStyle,
        sealedPacks: $('#opt-sealed-packs').value,
        cubeText: $('#cube-text').value,
        jsText: $('#js-text').value,
        vgText: $('#vg-text').value,
        vgDeal: $('#opt-vgdeal').value,
        packSize: $('#opt-packsize').value,
        packsPerPlayer: $('#opt-packs').value,
        jsChoices: $('#opt-choices').value
      }));
    } catch (e) { /* storage full — non-fatal */ }
  }

  function currentMode() {
    if (App.role === 'host') return App.setup.mode;
    return App.lobby ? App.lobby.mode : 'cube';
  }

  function isDeckMode(mode) { return mode === 'constructed' || mode === 'commander'; }

  function onModeChange() {
    // Yu-Gi-Oh! tables are constructed-only (drafting is an MTG thing here).
    if (App.tcg === 'ygo') $('#mode-constructed').checked = true;
    $('#mode-fieldset').hidden = App.tcg === 'ygo';
    var mode = $('#mode-sealed').checked ? 'sealed'
      : $('#mode-cube').checked ? 'cube'
      : $('#mode-jumpstart').checked ? 'jumpstart'
      : $('#mode-constructed').checked ? 'constructed'
      : 'commander';
    App.setup.mode = mode;
    App.setup.cubeVariant = $('#cv-commander').checked ? 'commander'
      : $('#cv-vanguard').checked ? 'vanguard'
      : 'standard';
    App.setup.sealedVariant = $('#sv-commander').checked ? 'commander' : 'standard';
    App.setup.sealedStyle = $('#ss-draft').checked ? 'draft' : 'pool';
    $('#sealed-setup').hidden = (mode !== 'sealed');
    $('#cube-setup').hidden = (mode !== 'cube');
    $('#js-setup').hidden = (mode !== 'jumpstart');
    $('#vanguard-setup').hidden = (App.setup.cubeVariant !== 'vanguard');
    $('#btn-load-pool').hidden = isDeckMode(mode);
    if (mode === 'sealed' && !App.sets) loadSets();
    broadcastLobby();
    renderLobby();
  }

  /* ---------------- sealed: set catalog + picker ---------------- */

  function loadSets() {
    Scryfall.fetchSets()
      .then(function (sets) {
        App.sets = sets;
        renderSetOptions();
      })
      .catch(function (err) {
        toast('Could not load the set list from Scryfall (' + err.message + ').', true);
      });
  }

  function renderSetOptions() {
    var sel = $('#sealed-set');
    if (!App.sets) { sel.innerHTML = '<option>Loading sets…</option>'; return; }
    var q = $('#sealed-set-filter').value.trim().toLowerCase();
    var matches = App.sets.filter(function (s) {
      return !q || (s.name + ' ' + s.code + ' ' + s.year).toLowerCase().indexOf(q) !== -1;
    });
    sel.innerHTML = matches.slice(0, 400).map(function (s) {
      var selAttr = App.setup.sealedSet === s.code ? ' selected' : '';
      return '<option value="' + s.code + '"' + selAttr + '>' +
        escapeHtml(s.name) + ' (' + s.code + ', ' + s.year + ')</option>';
    }).join('') || '<option disabled>No sets match</option>';
  }

  function initHostPanel() {
    ['sealed', 'cube', 'jumpstart', 'constructed', 'commander'].forEach(function (m) {
      $('#mode-' + m).addEventListener('change', onModeChange);
    });
    ['standard', 'commander', 'vanguard'].forEach(function (v) {
      $('#cv-' + v).addEventListener('change', onModeChange);
    });
    ['standard', 'commander'].forEach(function (v) {
      $('#sv-' + v).addEventListener('change', onModeChange);
    });
    ['pool', 'draft'].forEach(function (v) {
      $('#ss-' + v).addEventListener('change', onModeChange);
    });
    $('#sealed-set-filter').addEventListener('input', renderSetOptions);
    $('#sealed-set').addEventListener('change', function () {
      App.setup.sealedSet = $('#sealed-set').value;
      App.setup.sealedCards = null; // set changed — needs a fresh load
      renderLobby();
    });

    $('#btn-load-pool').addEventListener('click', function () {
      saveSetup();
      var btn = $('#btn-load-pool');
      btn.disabled = true;
      btn.textContent = 'Loading cards…';
      var done = function () { btn.disabled = false; btn.textContent = 'Load & validate'; };

      App.setup.packSize = clampInt($('#opt-packsize').value, 5, 30, 15);
      App.setup.packsPerPlayer = clampInt($('#opt-packs').value, 1, 6, 3);
      App.setup.jsChoices = clampInt($('#opt-choices').value, 1, 6, 3);
      App.setup.vgDeal = clampInt($('#opt-vgdeal').value, 1, 10, 1);
      App.setup.sealedPacks = clampInt($('#opt-sealed-packs').value, 1, 12, 6);

      if (App.setup.mode === 'sealed') {
        var setCode = $('#sealed-set').value;
        if (!setCode) { done(); return toast('Pick a set first.', true); }
        App.setup.sealedSet = setCode;
        var opt = $('#sealed-set').selectedOptions[0];
        App.setup.sealedSetName = opt ? opt.textContent : setCode;
        Scryfall.fetchSetCards(setCode, function (n) { btn.textContent = 'Loading set… ' + n + ' cards'; })
          .then(function (cards) {
            if (!cards.length) throw new Error('no cards came back for ' + setCode);
            App.setup.sealedCards = cards;
            var byR = { mythic: 0, rare: 0, uncommon: 0, common: 0 };
            cards.forEach(function (c) { if (byR[c.rarity] !== undefined) byR[c.rarity]++; });
            done();
            $('#pool-report').textContent = poolInfoText() + ' — ' +
              byR.common + 'C / ' + byR.uncommon + 'U / ' + byR.rare + 'R' +
              (byR.mythic ? ' / ' + byR.mythic + 'M' : '') + ' ✓';
            $('#pool-report').className = 'pool-report ok';
            broadcastLobby();
            renderLobby();
          })
          .catch(function (err) {
            done();
            toast('Could not load the set from Scryfall (' + err.message + ') — sealed needs it live.', true);
          });
        return;
      }

      if (App.setup.mode === 'cube') {
        var parsed = MTGParser.parseDeckList($('#cube-text').value);
        var names = MTGParser.expandEntries(parsed.entries);
        if (!names.length) { done(); return toast('Cube list is empty or unparseable.', true); }
        var isVanguard = App.setup.cubeVariant === 'vanguard';
        var vgParsed = isVanguard ? MTGParser.parseDeckList($('#vg-text').value) : { entries: [], errors: [] };
        var vgNames = MTGParser.expandEntries(vgParsed.entries);
        if (isVanguard && !vgNames.length) {
          done();
          return toast('Vanguard needs a side pool — fill in the vanguard list.', true);
        }
        var cubeHints = Object.assign(
          MTGParser.collectSetHints(parsed.entries),
          MTGParser.collectSetHints(vgParsed.entries));
        Scryfall.resolve(names.concat(vgNames),
          function (d, t) { btn.textContent = 'Loading cards… ' + d + '/' + t; }, cubeHints)
          .then(function (res) {
            App.setup.cubeCards = Scryfall.toCardObjects(names, res.cards);
            App.setup.vanguardCards = isVanguard ? Scryfall.toCardObjects(vgNames, res.cards) : null;
            App.setup.jsPacks = null;
            done();
            reportPool(parsed.errors.concat(vgParsed.errors), res.notFound);
          })
          .catch(function (err) {
            // Scryfall unreachable — draft with text-only cards rather than block.
            App.setup.cubeCards = Scryfall.toCardObjects(names, {});
            App.setup.vanguardCards = isVanguard ? Scryfall.toCardObjects(vgNames, {}) : null;
            done();
            toast('Scryfall unreachable (' + err.message + ') — drafting without card images.', true);
            reportPool(parsed.errors.concat(vgParsed.errors), []);
          });
      } else {
        var jp = MTGParser.parseJumpstartPacks($('#js-text').value);
        if (!jp.packs.length) { done(); return toast('No packs found. Use "# Pack Name" headers.', true); }
        var allNames = [];
        var jsHints = {};
        jp.packs.forEach(function (p) {
          allNames = allNames.concat(p.cards);
          Object.assign(jsHints, MTGParser.collectSetHints(p.entries));
        });
        Scryfall.resolve(allNames, function (d, t) { btn.textContent = 'Loading cards… ' + d + '/' + t; }, jsHints)
          .then(function (res) {
            App.setup.jsPacks = jp.packs.map(function (p) {
              return { name: p.name, cards: Scryfall.toCardObjects(p.cards, res.cards) };
            });
            App.setup.cubeCards = null;
            done();
            reportPool(jp.errors, res.notFound);
          })
          .catch(function (err) {
            App.setup.jsPacks = jp.packs.map(function (p) {
              return { name: p.name, cards: Scryfall.toCardObjects(p.cards, {}) };
            });
            done();
            toast('Scryfall unreachable (' + err.message + ') — drafting without card images.', true);
            reportPool(jp.errors, []);
          });
      }
    });

    $('#btn-start').addEventListener('click', hostStartDraft);
  }

  function reportPool(parseErrors, notFound) {
    var problems = [];
    if (parseErrors.length) problems.push(parseErrors.length + ' unparseable line(s): ' + parseErrors.slice(0, 3).join('; '));
    if (notFound.length) problems.push('Not found on Scryfall (kept as text-only): ' + notFound.slice(0, 8).join(', '));
    $('#pool-report').textContent = poolInfoText() + (problems.length ? ' — ' + problems.join(' — ') : ' ✓');
    $('#pool-report').className = problems.length ? 'pool-report warn' : 'pool-report ok';
    broadcastLobby();
    renderLobby();
  }

  function clampInt(v, min, max, dflt) {
    var n = parseInt(v, 10);
    if (isNaN(n)) return dflt;
    return Math.max(min, Math.min(max, n));
  }

  /* ---------------- starting & running the draft (host) ---------------- */

  function hostStartDraft() {
    var s = App.setup;
    var ids = App.players.map(function (p) { return p.id; });
    if (isDeckMode(s.mode)) {
      // Constructed / Commander: no draft — straight into a game with
      // everyone's uploaded deck (2-8 players, all of them in the game).
      var missing = App.players.filter(function (p) { return !App.decks[p.id]; });
      if (missing.length) {
        return toast('Waiting for decks from: ' + missing.map(function (p) { return p.name; }).join(', '), true);
      }
      var names = {};
      App.players.forEach(function (p) { names[p.id] = p.name; });
      try {
        App.game = new MTGGame.Game(ids, App.decks, names,
          systemGameOpts({ commander: s.mode === 'commander' }));
      } catch (err) {
        return toast(err.message, true);
      }
      App.postGame = 'lobby';
      broadcastLobby();
      broadcastGameViews();
      return;
    }
    if (s.mode === 'sealed') {
      if (!s.sealedCards) return toast('Load & validate the set first.', true);
      if (s.sealedStyle === 'draft') {
        // Booster draft: real boosters, but picked one card at a time and passed
        // around like a cube draft. The pick/pass engine takes pre-built packs.
        try {
          var rounds = MTGDraft.generateBoosterRounds(ids, s.sealedCards, { rounds: s.sealedPacks });
          App.vanguardDeals = {};
          App.engine = new MTGDraft.CubeDraft(ids, [], { rounds: rounds });
        } catch (err2) {
          return toast(err2.message, true);
        }
        broadcastLobby();
        broadcastViews();
        return;
      }
      try {
        App.sealedPools = MTGDraft.generateSealedPools(ids, s.sealedCards, { packs: s.sealedPacks });
      } catch (err) {
        return toast(err.message, true);
      }
      App.buildVariant = s.sealedVariant === 'commander' ? 'commander' : 'standard';
      broadcastLobby();
      App.players.forEach(function (p) { sendSealedTo(p); });
      return;
    }
    try {
      if (s.mode === 'cube') {
        if (!s.cubeCards) return toast('Load & validate the cube first.', true);
        App.vanguardDeals = {};
        if (s.cubeVariant === 'vanguard') {
          if (!s.vanguardCards) return toast('Load & validate the vanguard pool first.', true);
          if (s.vanguardCards.length < ids.length * s.vgDeal) {
            return toast('The vanguard pool has ' + s.vanguardCards.length + ' cards but ' +
              (ids.length * s.vgDeal) + ' are needed (' + ids.length + ' players × ' + s.vgDeal + ').', true);
          }
          // Deal everyone their random vanguard cards before the draft.
          var vgShuffled = MTGGame.shuffle(s.vanguardCards.slice(), Math.random);
          var vgN = 0;
          ids.forEach(function (pid) {
            App.vanguardDeals[pid] = vgShuffled.splice(0, s.vgDeal).map(function (c) {
              return Object.assign({}, c, { uid: 'vg' + (++vgN) });
            });
          });
        }
        App.engine = new MTGDraft.CubeDraft(ids, s.cubeCards,
          { packSize: s.packSize, packsPerPlayer: s.packsPerPlayer });
      } else {
        if (!s.jsPacks) return toast('Load & validate the packs first.', true);
        App.engine = new MTGDraft.JumpstartDraft(ids, s.jsPacks,
          { choices: s.jsChoices, packsPerPlayer: s.jsPacksPerPlayer });
      }
    } catch (err) {
      return toast(err.message, true);
    }
    broadcastLobby();
    broadcastViews();
  }

  function hostApplyPick(player, msg) {
    if (!App.engine) return;
    try {
      if (msg.t === 'pick') App.engine.pick(player.id, msg.uid);
      else App.engine.pick(player.id, msg.index | 0);
    } catch (err) {
      if (player.conn) App.net.send(player.conn, { t: 'err', msg: err.message });
      else toast(err.message, true);
      return;
    }
    broadcastViews();
  }

  /** Deliver (or re-deliver, on reconnect) a player's sealed pool. */
  function sendSealedTo(player) {
    if (!App.sealedPools || !App.sealedPools[player.id]) return;
    var payload = {
      t: 'sealed',
      deck: App.sealedPools[player.id],
      variant: App.setup.sealedVariant === 'commander' ? 'commander' : 'standard'
    };
    if (player.id === App.myId) {
      App.lastDeck = payload.deck;
      App.buildVariant = payload.variant;
      openBuilder(payload.deck);
    } else if (player.conn) {
      App.net.send(player.conn, payload);
    }
    // else: disconnected — their pool waits for them
  }

  /** A cube player's full pool: vanguard cards dealt pre-draft + their picks. */
  function hostDeckFor(pid) {
    return (App.vanguardDeals[pid] || []).concat(MTGDraft.deckFor(App.engine, pid));
  }

  function sendViewTo(player) {
    var view = App.engine.viewFor(player.id);
    var payload = { t: 'view', view: view };
    if (view.finished) {
      payload.deck = hostDeckFor(player.id);
      if (view.mode === 'cube') {
        payload.variant = App.setup.mode === 'sealed'
          ? (App.setup.sealedVariant === 'commander' ? 'commander' : 'standard')
          : App.setup.cubeVariant;
      }
    }
    if (player.id === App.myId) applyView(payload); // the host player
    else if (player.conn) App.net.send(player.conn, payload);
    // else: disconnected — never render someone else's private view locally
  }

  function broadcastViews() {
    App.players.forEach(sendViewTo);
  }

  /* ---------------- own-deck upload (constructed / commander) ---------------- */

  function initDeckSubmit() {
    $('#ds-load').addEventListener('click', function () {
      var mode = currentMode();
      var btn = $('#ds-load');
      var parsed = MTGParser.parseDeckListWithCommanders($('#ds-text').value);
      var names = MTGParser.expandEntries(parsed.entries);
      if (!names.length) return toast('Deck list is empty or unparseable.', true);
      if (mode === 'commander' && !parsed.commanders.length) {
        return toast('Mark your commander: put it under a "Commander" header or add *CMDR* to its line.', true);
      }
      btn.disabled = true;
      btn.textContent = 'Loading cards…';
      var finish = function () { btn.disabled = false; btn.textContent = 'Load & submit deck'; };
      var submit = function (resolved) {
        var cards = cardSource().toCardObjects(names, resolved);
        var cmdrSet = {};
        parsed.commanders.forEach(function (n) { cmdrSet[n.toLowerCase()] = true; });
        cards.forEach(function (c) { if (cmdrSet[c.name.toLowerCase()]) c.commander = true; });
        if (App.role === 'host') {
          App.decks[App.myId] = cards;
          broadcastLobby();
          renderLobby();
        } else {
          App.conn.send({ t: 'deck', cards: cards });
        }
        $('#ds-status').textContent = '✓ ' + cards.length + ' cards submitted' +
          (parsed.commanders.length ? ' · commander: ' + parsed.commanders.join(', ') : '');
        $('#ds-status').className = 'pool-report ok';
        finish();
      };
      cardSource().resolve(names, function (d, t) { btn.textContent = 'Loading cards… ' + d + '/' + t; },
        MTGParser.collectSetHints(parsed.entries))
        .then(function (res) { submit(res.cards); })
        .catch(function () {
          toast('The card database is unreachable — submitting without card images.', true);
          submit({});
        });
    });
  }

  /* ---------------- preset lists (site owner drops files in lists/) ---------------- */

  // Which preset formats each picker offers.
  var PRESET_FORMATS = {
    cube: ['cube'],
    vanguard: ['vanguard', 'cube'],
    jumpstart: ['jumpstart'],
    deck: ['deck', 'commander']
  };

  function loadPresets() {
    var apply = function (list) {
      App.presets = Array.isArray(list) ? list : [];
      renderPresetRows();
    };
    // The relay server indexes lists/ itself; static hosting falls back to
    // a hand-maintained lists/manifest.json. No presets is not an error.
    fetch('api/lists')
      .then(function (r) { if (!r.ok) throw new Error(); return r.json(); })
      .then(apply)
      .catch(function () {
        fetch('lists/manifest.json')
          .then(function (r) { if (!r.ok) throw new Error(); return r.json(); })
          .then(function (files) {
            return Promise.all((files || []).map(function (f) {
              return fetch('lists/' + f)
                .then(function (r) { if (!r.ok) throw new Error(); return r.text(); })
                .then(function (text) {
                  var p = MTGParser.parsePresetFile(text);
                  return { file: 'lists/' + f, name: p.name || f, format: p.format || 'deck' };
                })
                .catch(function () { return null; });
            }));
          })
          .then(function (rows) { apply(rows.filter(Boolean)); })
          .catch(function () { apply([]); });
      });
  }

  function renderPresetRows() {
    document.querySelectorAll('.preset-row').forEach(function (row) {
      var isDeckRow = row.getAttribute('data-preset-for') === 'deck';
      // Preset files are per-game: the Yu-Gi-Oh! deck picker offers the
      // @format ygo-deck files (structure decks); MTG rows keep theirs.
      var formats = currentTcg() === 'ygo'
        ? (isDeckRow ? ['ygo-deck'] : [])
        : PRESET_FORMATS[row.getAttribute('data-preset-for')] || [];
      var matches = (App.presets || []).filter(function (p) {
        return formats.indexOf(p.format) !== -1;
      });
      if (!matches.length && !(isDeckRow && currentTcg() === 'ygo')) {
        row.hidden = true; row.innerHTML = ''; return;
      }
      row.hidden = false;
      // A filter box above the dropdown — these lists have grown large.
      var buildOptions = function (q) {
        var shown = matches.filter(function (p) {
          return !q || p.name.toLowerCase().indexOf(q) !== -1;
        });
        return '<option value="">📚 Preset lists… (' + shown.length + ')</option>' +
          shown.map(function (p) {
            return '<option value="' + escapeHtml(p.file) + '">' + escapeHtml(p.name) + '</option>';
          }).join('');
      };
      row.innerHTML =
        '<input class="preset-filter" placeholder="🔍 Filter presets…" autocomplete="off">' +
        '<select class="preset-select">' + buildOptions('') + '</select>';
      var sel = row.querySelector('select');
      var filterBox = row.querySelector('.preset-filter');
      var myDecks = [];
      var rebuild = function () {
        var q = filterBox.value.trim().toLowerCase();
        var mine = myDecks.filter(function (n) { return !q || n.toLowerCase().indexOf(q) !== -1; })
          .map(function (n) {
            return '<option value="mydeck:' + escapeHtml(n) + '">🃏 My deck: ' + escapeHtml(n) + '</option>';
          }).join('');
        sel.innerHTML = buildOptions(q).replace('</option>', '</option>' + mine);
      };
      filterBox.addEventListener('input', rebuild);
      // The deck picker also offers YOUR saved workshop decks.
      if (row.getAttribute('data-preset-for') === 'deck') {
        DeckStore.list().then(function (names) { myDecks = names; rebuild(); });
      }
      sel.addEventListener('change', function () {
        var file = sel.value;
        if (!file) return;
        if (file.indexOf('mydeck:') === 0) {
          var dn = file.slice(7);
          DeckStore.load(dn)
            .then(function (text) {
              $('#' + row.getAttribute('data-target')).value = text;
              toast('Loaded your deck: ' + dn);
              sel.value = '';
            })
            .catch(function (err) { toast(err.message, true); });
          return;
        }
        fetch(file)
          .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
          .then(function (text) {
            var p = MTGParser.parsePresetFile(text);
            $('#' + row.getAttribute('data-target')).value = p.body;
            toast('Loaded preset: ' + (p.name || file));
            sel.value = '';
          })
          .catch(function () { toast('Could not load that preset.', true); });
      });
    });
  }

  /* ---------------- match panel (host picks who plays; rest spectate) ---------------- */

  function renderMatchPanel(containerId, eligibleIds) {
    var el = $('#' + containerId);
    if (App.role !== 'host' || App.game || App.players.length < 3 || eligibleIds.length < 2) {
      el.innerHTML = App.role === 'host' && App.players.length >= 3 && !App.game
        ? '<p class="hint">Start a match once at least 2 players are ready (' + eligibleIds.length + ' ready).</p>'
        : '';
      return;
    }
    el.innerHTML =
      '<h3>Start a match</h3>' +
      '<p class="hint">Pick who plays — everyone else spectates live. End the match to set up the next one.</p>' +
      eligibleIds.map(function (id) {
        var p = App.players.find(function (x) { return x.id === id; });
        return '<label class="radio"><input type="checkbox" class="match-p" value="' + id + '"> ' +
          escapeHtml(p ? p.name : id) + '</label>';
      }).join('') +
      '<div class="actions"><button id="btn-start-match" class="primary">⚔ Start match</button></div>';
    $('#btn-start-match').addEventListener('click', function () {
      var sel = [];
      el.querySelectorAll('.match-p:checked').forEach(function (cb) { sel.push(cb.value); });
      if (sel.length < 2) return toast('Pick at least 2 players.', true);
      hostStartMatch(sel);
    });
  }

  /** Game options for a post-draft match (commander cube/sealed = 40 life). */
  function cubeGameOpts() {
    if (App.setup.mode === 'sealed') {
      return App.setup.sealedVariant === 'commander' ? { commander: true } : {};
    }
    return App.setup.cubeVariant === 'commander' ? { commander: true } : {};
  }

  function hostStartMatch(ids) {
    var decks = {};
    var names = {};
    var mode = App.setup.mode;
    for (var i = 0; i < ids.length; i++) {
      var p = App.players.find(function (x) { return x.id === ids[i]; });
      names[ids[i]] = p ? p.name : ids[i];
      decks[ids[i]] = mode === 'jumpstart' ? MTGDraft.deckFor(App.engine, ids[i]) : App.decks[ids[i]];
      if (!decks[ids[i]] || !decks[ids[i]].length) {
        return toast((names[ids[i]]) + ' has no deck ready.', true);
      }
    }
    try {
      App.game = new MTGGame.Game(ids, decks, names,
        systemGameOpts((mode === 'cube' || mode === 'sealed') ? cubeGameOpts() : {}));
    } catch (err) {
      return toast(err.message, true);
    }
    App.postGame = (mode === 'cube' || mode === 'sealed') ? 'build' : 'done';
    broadcastGameViews();
  }

  /** Host only: end the whole session — everyone back to the start screen. */
  function hostCloseRoom() {
    if (App.role !== 'host') return;
    if (!window.confirm('Close the room for everyone? All players return to the start screen.')) return;
    App.players.forEach(function (p) {
      if (p.conn) App.net.send(p.conn, { t: 'ended' });
    });
    // Give the goodbyes a moment to flush, then reset this tab too.
    setTimeout(function () {
      try { App.net.close(); } catch (e) { /* already gone */ }
      window.location.reload();
    }, 300);
  }

  function hostEndMatch() {
    if (!App.game) return;
    App.game = null;
    var back = App.postGame || 'lobby';
    App.players.forEach(function (p) {
      if (p.conn) App.net.send(p.conn, { t: 'gameEnd', back: back });
    });
    returnFromGame(back);
    broadcastLobby();
  }

  function returnFromGame(back) {
    if (back === 'build' && App.builder) {
      show('build');
      renderBuilder();
    } else if (back === 'done') {
      renderDone();
      show('done');
    } else {
      show('lobby');
      renderLobby();
    }
  }

  /* ---------------- deck builder (after cube drafts) ---------------- */

  var BASICS = [
    { name: 'Plains', type: 'Basic Land — Plains', text: '({T}: Add {W}.)' },
    { name: 'Island', type: 'Basic Land — Island', text: '({T}: Add {U}.)' },
    { name: 'Swamp', type: 'Basic Land — Swamp', text: '({T}: Add {B}.)' },
    { name: 'Mountain', type: 'Basic Land — Mountain', text: '({T}: Add {R}.)' },
    { name: 'Forest', type: 'Basic Land — Forest', text: '({T}: Add {G}.)' }
  ];

  function openBuilder(deck) {
    App.builder = {
      pool: deck.slice(),
      main: [],
      commander: null, // one card (commander cube / vanguard variants)
      lands: { Plains: 0, Island: 0, Swamp: 0, Mountain: 0, Forest: 0 },
      landCards: null,
      ready: false,
      readyList: [],
      poolSort: 'none',
      poolColors: {} // tick letter -> true; empty = show everything
    };
    show('build');
    renderBuilder();
    // Basic land art (cached after the first draft; text-only if unreachable).
    Scryfall.resolve(BASICS.map(function (b) { return b.name; }))
      .then(function (res) {
        if (!App.builder) return;
        App.builder.landCards = {};
        BASICS.forEach(function (b) {
          var hit = res.cards[b.name.toLowerCase()];
          App.builder.landCards[b.name] = hit ? Object.assign({}, hit) : null;
        });
        renderBuilder();
      })
      .catch(function () { /* text-only lands are fine */ });
  }

  function playerCount() {
    if (App.role === 'host') return App.players.length;
    return App.lobby ? App.lobby.players.length : 0;
  }

  /** Does this build variant use the commander slot? */
  function builderUsesCommander() {
    return App.buildVariant === 'commander' || App.buildVariant === 'vanguard';
  }

  /** The full built deck as fresh card objects (commander + main + basics). */
  function builderDeck() {
    var b = App.builder;
    var cards = b.main.map(function (c) { return Object.assign({}, c); });
    if (b.commander) cards.push(Object.assign({}, b.commander, { commander: true }));
    BASICS.forEach(function (basic) {
      var proto = (b.landCards && b.landCards[basic.name]) || basic;
      for (var i = 0; i < b.lands[basic.name]; i++) {
        var copy = Object.assign({}, proto);
        delete copy.uid; // every land copy is its own card
        cards.push(copy);
      }
    });
    return cards;
  }

  /** The pool as displayed: color-tick filtered, then sorted. Display-only —
   *  b.pool itself keeps pick order, and moves go by uid. */
  var COLOR_SEAT = { W: 0, U: 1, B: 2, R: 3, G: 4 };
  var RARITY_SEAT = { mythic: 0, rare: 1, uncommon: 2, common: 3 };
  var TYPE_SEAT = ['Creatures', 'Instants', 'Sorceries', 'Enchantments', 'Artifacts',
                   'Planeswalkers', 'Battles', 'Lands', 'Other'];
  function colorGroup(c) {
    var id = c.colors || [];
    if (!id.length) return 6;                 // colorless (artifacts, most lands)
    if (id.length > 1) return 5;              // multicolor
    return COLOR_SEAT[id[0]] !== undefined ? COLOR_SEAT[id[0]] : 6;
  }
  function poolView(b) {
    var ticks = Object.keys(b.poolColors).filter(function (k) { return b.poolColors[k]; });
    var cards = b.pool.slice();
    if (ticks.length) {
      cards = cards.filter(function (c) {
        var id = c.colors || [];
        return ticks.some(function (t) {
          if (t === 'C') return id.length === 0;
          if (t === 'M') return id.length > 1;
          return id.indexOf(t) !== -1;
        });
      });
    }
    var byName = function (a, b2) { return a.name.localeCompare(b2.name); };
    var mv = function (c) { return MTGParser.manaValue(c.cost); };
    var sorts = {
      name: byName,
      cmc: function (a, b2) { return mv(a) - mv(b2) || byName(a, b2); },
      color: function (a, b2) { return colorGroup(a) - colorGroup(b2) || mv(a) - mv(b2) || byName(a, b2); },
      type: function (a, b2) {
        return TYPE_SEAT.indexOf(MTGParser.cardMainType(a.type)) -
          TYPE_SEAT.indexOf(MTGParser.cardMainType(b2.type)) || mv(a) - mv(b2) || byName(a, b2);
      },
      rarity: function (a, b2) {
        var ra = RARITY_SEAT[a.rarity] !== undefined ? RARITY_SEAT[a.rarity] : 4;
        var rb = RARITY_SEAT[b2.rarity] !== undefined ? RARITY_SEAT[b2.rarity] : 4;
        return ra - rb || byName(a, b2);
      },
      price: function (a, b2) {
        var pa = parseFloat(a.price); if (isNaN(pa)) pa = -1;
        var pb = parseFloat(b2.price); if (isNaN(pb)) pb = -1;
        return pb - pa || byName(a, b2);
      }
    };
    if (sorts[b.poolSort]) cards.sort(sorts[b.poolSort]);
    return cards;
  }

  function builderCardTile(c, from) {
    var cmdBtn = (builderUsesCommander() && from !== 'cmd' && !App.builder.ready)
      ? '<button class="cmd-btn" data-uid="' + c.uid + '" title="Make this your commander">★</button>'
      : '';
    return '<div class="card bcard" data-from="' + from + '" data-uid="' + c.uid +
      '" title="' + escapeHtml(c.name) + '">' + cardFace(c) + cmdBtn + '</div>';
  }

  /** Yu-Gi-Oh! stats: value, level/rank curve, monster/spell/trap split. */
  function ygoDeckStatsHtml(deck) {
    var value = 0;
    var unpriced = 0;
    deck.forEach(function (c) {
      var p = parseFloat(c.price);
      if (isNaN(p)) unpriced++; else value += p;
    });
    var valueLine = '💰 TCG value: $' + value.toFixed(2) +
      (unpriced ? ' <span class="stat-dim">(' + unpriced + ' unpriced)</span>' : '');

    var counts = { Monsters: 0, 'Extra deck': 0, Spells: 0, Traps: 0, Other: 0 };
    deck.forEach(function (c) { counts[wsGroupOf(c)]++; });
    var typeLine = Object.keys(counts).filter(function (t) { return counts[t]; })
      .map(function (t) { return t + ' <b>' + counts[t] + '</b>'; }).join(' · ');

    // Level/rank/link curve over monsters, bucketed 1..11 and 12+.
    var curve = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    deck.forEach(function (c) {
      var lvl = c.level | 0;
      if (lvl > 0) curve[Math.min(lvl, 12) - 1]++;
    });
    var max = Math.max.apply(null, curve.concat([1]));
    var bars = curve.map(function (n, i) {
      var h = n ? Math.max(4, Math.round(n / max * 48)) : 0;
      var label = (i === 11 ? '12+' : i + 1);
      return '<div class="curve-col" title="' + n + ' monster(s) at level/rank ' + label + '">' +
        '<span class="curve-count">' + (n || '') + '</span>' +
        '<div class="curve-track"><div class="curve-bar" style="height:' + h + 'px"></div></div>' +
        '<span class="curve-mv">' + label + '</span></div>';
    }).join('');

    return '<div class="stat-row">' + valueLine + '</div>' +
      '<div class="curve">' + bars + '</div>' +
      '<div class="stat-row stat-types">' + typeLine + '</div>';
  }

  /** Value, mana curve, and type breakdown of any card list. */
  function deckStatsHtml(deck) {
    if (!deck.length) return '<span class="hint">Deck stats appear as you add cards.</span>';
    if (currentTcg() === 'ygo') return ygoDeckStatsHtml(deck);

    var value = 0;
    var unpriced = 0;
    deck.forEach(function (c) {
      var p = parseFloat(c.price);
      if (isNaN(p)) unpriced++; else value += p;
    });
    var valueLine = '💰 TCG value: $' + value.toFixed(2) +
      (unpriced ? ' <span class="stat-dim">(' + unpriced + ' unpriced)</span>' : '');

    // Type breakdown, in a fixed display order.
    var order = ['Creatures', 'Instants', 'Sorceries', 'Enchantments', 'Artifacts',
                 'Planeswalkers', 'Battles', 'Lands', 'Other'];
    var counts = {};
    deck.forEach(function (c) {
      var t = MTGParser.cardMainType(c.type);
      counts[t] = (counts[t] | 0) + 1;
    });
    var typeLine = order.filter(function (t) { return counts[t]; })
      .map(function (t) { return t + ' <b>' + counts[t] + '</b>'; })
      .join(' · ');

    // Mana curve over nonland cards, bucketed 0..6 and 7+.
    var curve = [0, 0, 0, 0, 0, 0, 0, 0];
    deck.forEach(function (c) {
      if (MTGParser.cardMainType(c.type) === 'Lands') return;
      curve[Math.min(MTGParser.manaValue(c.cost), 7)]++;
    });
    var max = Math.max.apply(null, curve.concat([1]));
    var bars = curve.map(function (n, mv) {
      var h = n ? Math.max(4, Math.round(n / max * 48)) : 0;
      var label = (mv === 7 ? '7+' : mv);
      return '<div class="curve-col" title="' + n + ' card(s) at mana value ' + label + '">' +
        '<span class="curve-count">' + (n || '') + '</span>' +
        '<div class="curve-track"><div class="curve-bar" style="height:' + h + 'px"></div></div>' +
        '<span class="curve-mv">' + label + '</span></div>';
    }).join('');

    return '<div class="stat-row">' + valueLine + '</div>' +
      '<div class="curve">' + bars + '</div>' +
      '<div class="stat-row stat-types">' + typeLine + '</div>';
  }

  function renderBuilder() {
    var b = App.builder;
    if (!b) return;
    var landTotal = BASICS.reduce(function (s, x) { return s + b.lands[x.name]; }, 0);
    var total = b.main.length + landTotal + (b.commander ? 1 : 0);
    $('#build-stats').innerHTML = deckStatsHtml(builderDeck());
    $('#build-count').textContent = total + ' cards (' + b.main.length + ' spells + ' + landTotal + ' lands' +
      (b.commander ? ' + commander' : '') + ')' + (total < 40 ? ' — need 40+' : '');
    $('#main-count').textContent = b.main.length + (landTotal ? ' + ' + landTotal + ' lands' : '');
    var shownPool = poolView(b);
    $('#pool-count').textContent = shownPool.length === b.pool.length
      ? b.pool.length
      : shownPool.length + ' of ' + b.pool.length;
    // Keep the sort/tick controls showing this builder's state.
    $('#pool-sort').value = b.poolSort;
    document.querySelectorAll('#pool-colorticks .ctick').forEach(function (btn) {
      btn.classList.toggle('on', !!b.poolColors[btn.getAttribute('data-c')]);
    });

    $('#build-commander').hidden = !builderUsesCommander();
    if (builderUsesCommander()) {
      $('#build-cmd-slot').innerHTML = b.commander
        ? builderCardTile(b.commander, 'cmd')
        : '<span class="zone-empty">' +
          (App.buildVariant === 'commander'
            ? 'required — hit ★ on a card below'
            : 'optional — hit ★ on a card below (any card works)') +
          '</span>';
    }

    $('#build-lands').innerHTML = BASICS.map(function (basic) {
      return '<div class="land-ctl"><span class="land-name">' + basic.name + '</span>' +
        '<button class="land-btn" data-l="' + basic.name + '" data-d="-1"' + (b.ready ? ' disabled' : '') + '>−</button>' +
        '<b>' + b.lands[basic.name] + '</b>' +
        '<button class="land-btn" data-l="' + basic.name + '" data-d="1"' + (b.ready ? ' disabled' : '') + '>+</button></div>';
    }).join('');

    $('#build-main-grid').innerHTML =
      b.main.map(function (c) { return builderCardTile(c, 'main'); }).join('') ||
      '<span class="zone-empty">click cards in your pool to add them</span>';
    $('#build-pool-grid').innerHTML =
      shownPool.map(function (c) { return builderCardTile(c, 'pool'); }).join('') ||
      '<span class="zone-empty">' +
        (b.pool.length ? 'nothing matches the color filter' : 'empty') + '</span>';

    $('#btn-close-room-build').hidden = App.role !== 'host';
    var count = playerCount();
    var readyBtn = $('#btn-build-ready');
    readyBtn.hidden = count < 2;
    readyBtn.textContent = b.ready ? '↺ Unready (edit deck)' : '✓ Ready — submit deck';
    var othersReady = b.readyList.filter(function (id) { return id !== App.myId; }).length;
    if (count === 2) {
      $('#build-status').textContent = b.ready
        ? (othersReady ? 'Starting…' : 'Waiting for your opponent to finish their deck…')
        : (othersReady ? 'Your opponent is ready.' : '');
    } else if (count > 2) {
      $('#build-status').textContent = b.ready
        ? 'Deck in — the host picks the next match (' + b.readyList.length + ' ready).'
        : b.readyList.length + ' player(s) ready.';
    } else {
      $('#build-status').textContent = 'Copy your deck list when done.';
    }
    if (App.role === 'host') {
      renderMatchPanel('match-panel-build', Object.keys(App.decks));
    }

    wireBuilder();
  }

  function wireBuilder() {
    document.querySelectorAll('#build-main-grid .bcard, #build-pool-grid .bcard').forEach(function (el) {
      el.addEventListener('click', function () {
        if (App.builder.ready) return;
        var uid = el.getAttribute('data-uid');
        var from = el.getAttribute('data-from') === 'main' ? 'main' : 'pool';
        var to = from === 'main' ? 'pool' : 'main';
        var b = App.builder;
        for (var i = 0; i < b[from].length; i++) {
          if (b[from][i].uid === uid) {
            b[to].push(b[from].splice(i, 1)[0]);
            break;
          }
        }
        renderBuilder();
      });
      el.addEventListener('mouseenter', function () {
        var uid = el.getAttribute('data-uid');
        var b = App.builder;
        var card = b.main.concat(b.pool).concat(b.commander ? [b.commander] : [])
          .find(function (c) { return c.uid === uid; });
        if (card) $('#build-preview').innerHTML = buildPreviewHtml(card);
      });
    });
    // ★ on any card claims the commander slot (any card is allowed — vanguard
    // cards, legends, whatever the table agrees on).
    document.querySelectorAll('.cmd-btn').forEach(function (btn) {
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        if (App.builder.ready) return;
        var uid = btn.getAttribute('data-uid');
        var b = App.builder;
        ['main', 'pool'].forEach(function (zone) {
          for (var i = 0; i < b[zone].length; i++) {
            if (b[zone][i].uid === uid) {
              if (b.commander) b.pool.push(b.commander);
              b.commander = b[zone].splice(i, 1)[0];
              break;
            }
          }
        });
        renderBuilder();
      });
    });
    // Clicking the commander tile sends it back to the pool.
    document.querySelectorAll('#build-cmd-slot .bcard').forEach(function (el) {
      el.addEventListener('click', function () {
        if (App.builder.ready || !App.builder.commander) return;
        App.builder.pool.push(App.builder.commander);
        App.builder.commander = null;
        renderBuilder();
      });
      el.addEventListener('mouseenter', function () {
        if (App.builder.commander) $('#build-preview').innerHTML = buildPreviewHtml(App.builder.commander);
      });
    });
    document.querySelectorAll('#build-lands .land-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (App.builder.ready) return;
        var l = btn.getAttribute('data-l');
        var d = parseInt(btn.getAttribute('data-d'), 10);
        App.builder.lands[l] = Math.max(0, Math.min(30, App.builder.lands[l] + d));
        renderBuilder();
      });
    });
  }

  function buildPreviewHtml(card) {
    var body = card.img
      ? '<img src="' + escapeHtml(Scryfall.hiResImg(card.img)) + '" alt="' + escapeHtml(card.name) +
        '" onerror="this.style.display=\'none\'">'
      : '<div class="preview-text"><strong>' + escapeHtml(card.name) + '</strong></div>';
    // Transform / MDFC: show the whole back face (art + text) so drafters
    // can evaluate both sides of the card.
    var back = '';
    if (card.back) {
      var b = card.back;
      back = '<div class="preview-otherface">' +
        '<div class="preview-name">Back face: ' + escapeHtml(b.name) +
          (b.pt ? ' <span class="preview-pt">' + escapeHtml(b.pt) + '</span>' : '') + '</div>' +
        (b.img ? '<img class="preview-backimg" src="' + escapeHtml(Scryfall.hiResImg(b.img)) + '" alt="' + escapeHtml(b.name) +
          '" onerror="this.style.display=\'none\'">' : '') +
        (b.type ? '<div class="preview-type">' + escapeHtml(b.type) + '</div>' : '') +
        (b.text ? '<div class="preview-oracle">' + escapeHtml(b.text).replace(/\n/g, '<br>') + '</div>' : '') +
        '</div>';
    }
    return body + '<div class="preview-meta">' +
      '<div class="preview-name">' + escapeHtml(card.name) +
        (card.pt ? ' <span class="preview-pt">' + escapeHtml(card.pt) + '</span>' : '') + '</div>' +
      (card.cost ? '<div class="preview-cost">' + escapeHtml(card.cost) + '</div>' : '') +
      (card.type ? '<div class="preview-type">' + escapeHtml(card.type) + '</div>' : '') +
      '<div class="preview-price">TCG: ' + (card.price ? '$' + escapeHtml(card.price) : '??') + '</div>' +
      (card.text ? '<div class="preview-oracle">' + escapeHtml(card.text).replace(/\n/g, '<br>') + '</div>' : '') +
      back +
      '</div>';
  }

  function initBuilder() {
    $('#pool-sort').addEventListener('change', function () {
      if (!App.builder) return;
      App.builder.poolSort = $('#pool-sort').value;
      renderBuilder();
    });
    document.querySelectorAll('#pool-colorticks .ctick').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (!App.builder) return;
        var c = btn.getAttribute('data-c');
        App.builder.poolColors[c] = !App.builder.poolColors[c];
        renderBuilder();
      });
    });
    $('#btn-build-copy').addEventListener('click', function () {
      var text = MTGParser.formatDeckList(builderDeck().map(function (c) { return c.name; }));
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { toast('Deck copied — paste it into Moxfield.'); });
      }
    });
    $('#btn-build-ready').addEventListener('click', function () {
      var b = App.builder;
      if (!b.ready) {
        var landTotal = BASICS.reduce(function (s, x) { return s + b.lands[x.name]; }, 0);
        var total = b.main.length + landTotal + (b.commander ? 1 : 0);
        if (total < 40) {
          return toast('Your deck needs at least 40 cards — it has ' + total +
            '. Add cards or basic lands.', true);
        }
        if (App.buildVariant === 'commander' && !b.commander) {
          return toast('Commander cube needs a commander — hit ★ on a card.', true);
        }
      }
      b.ready = !b.ready;
      if (App.role === 'host') {
        if (b.ready) App.decks[App.myId] = builderDeck();
        else delete App.decks[App.myId];
        hostBroadcastReady();
        renderBuilder();
        hostMaybeStartCubeGame();
      } else {
        if (b.ready) App.conn.send({ t: 'deck', cards: builderDeck() });
        else App.conn.send({ t: 'undeck' });
        renderBuilder();
      }
    });
  }

  function hostBroadcastReady() {
    var ready = Object.keys(App.decks);
    if (App.builder) { App.builder.readyList = ready; renderBuilder(); }
    App.players.forEach(function (p) {
      if (p.conn) App.net.send(p.conn, { t: 'ready', ready: ready });
    });
  }

  function hostMaybeStartCubeGame() {
    if (App.players.length !== 2) return;
    var haveAll = App.players.every(function (p) { return App.decks[p.id]; });
    if (!haveAll || App.game) return;
    var names = {};
    App.players.forEach(function (p) { names[p.id] = p.name; });
    try {
      App.game = new MTGGame.Game(App.players.map(function (p) { return p.id; }),
        App.decks, names, cubeGameOpts());
    } catch (err) {
      return toast(err.message, true);
    }
    App.postGame = 'build';
    broadcastGameViews();
  }

  /* ---------------- post-draft 1v1 game (host authority) ---------------- */

  function hostStartGame() {
    if (App.players.length !== 2) return toast('Use the match panel to pick who plays.', true);
    var decks = {};
    var names = {};
    App.players.forEach(function (p) {
      decks[p.id] = MTGDraft.deckFor(App.engine, p.id);
      names[p.id] = p.name;
    });
    try {
      App.game = new MTGGame.Game(App.players.map(function (p) { return p.id; }), decks, names);
    } catch (err) {
      return toast(err.message, true);
    }
    App.postGame = 'done';
    broadcastGameViews();
  }

  function hostApplyAction(player, action) {
    if (!App.game) return;
    try {
      App.game.apply(player.id, action);
    } catch (err) {
      if (player.conn) App.net.send(player.conn, { t: 'err', msg: err.message });
      else toast(err.message, true);
      return;
    }
    broadcastGameViews();
  }

  function sendGameViewTo(player) {
    // Participants get their own view; everyone else spectates (public info).
    var isParticipant = App.game.players.indexOf(player.id) !== -1;
    var payload = { t: 'game', view: App.game.viewFor(isParticipant ? player.id : null) };
    if (player.id === App.myId) applyGameView(payload); // the host player
    else if (player.conn) App.net.send(player.conn, payload);
    // else: disconnected — never render someone else's private view locally
  }

  function broadcastGameViews() {
    App.players.forEach(sendGameViewTo);
  }

  function gameSend(action) {
    if (App.role === 'host') hostApplyAction(App.players[0], action);
    else App.conn.send({ t: 'act', action: action });
  }

  function applyGameView(payload) {
    show('game');
    $('#spectate-note').hidden = !!payload.view.you;
    $('#btn-end-match').hidden = App.role !== 'host';
    $('#btn-solo-restart').hidden = true;
    GameUI.render(payload.view, gameSend);
  }

  /* ---------------- solo playtest (goldfishing, no room, no network) ---------------- */

  function soloSend(action) {
    if (!App.game) return;
    try {
      App.game.apply('solo', action);
    } catch (err) {
      toast(err.message, true);
    }
    soloRender();
  }

  function soloRender() {
    show('game');
    $('#spectate-note').hidden = true;
    $('#btn-end-match').hidden = false;
    $('#btn-solo-restart').hidden = false;
    GameUI.render(App.game.viewFor('solo'), soloSend);
  }

  function startSoloGame() {
    var name = ($('#name-input').value || '').trim() || 'You';
    try {
      App.game = new MTGGame.Game(['solo'], { solo: App.soloCards }, { solo: name },
        systemGameOpts({ commander: App.soloCommander }));
    } catch (err) {
      return toast(err.message, true);
    }
    App.solo = true;
    soloRender();
  }

  function endSoloGame() {
    App.game = null;
    App.solo = false;
    // Back to wherever the test came from: the solo setup screen (list kept)
    // or the workshop (deck still loaded, keep editing).
    show(App.soloReturn === 'workshop' ? 'workshop' : 'solo');
  }

  function initSolo() {
    $('#btn-solo').addEventListener('click', function () {
      renderPresetRows(); // refresh "My deck:" entries against the current name
      App.soloReturn = 'solo';
      show('solo');
    });
    $('#btn-solo-back').addEventListener('click', function () { show('home'); });
    $('#btn-solo-restart').addEventListener('click', function () {
      if (!App.solo || !App.soloCards) return;
      if (!window.confirm('Restart the test game? Fresh shuffle, fresh hand.')) return;
      startSoloGame();
    });
    $('#btn-solo-start').addEventListener('click', function () {
      var btn = $('#btn-solo-start');
      var parsed = MTGParser.parseDeckListWithCommanders($('#solo-text').value);
      var names = MTGParser.expandEntries(parsed.entries);
      if (!names.length) return toast('Deck list is empty or unparseable.', true);
      btn.disabled = true;
      btn.textContent = 'Loading cards…';
      var finish = function () { btn.disabled = false; btn.textContent = '▶ Start the test game'; };
      var begin = function (resolved) {
        var cards = cardSource().toCardObjects(names, resolved);
        var cmdrSet = {};
        parsed.commanders.forEach(function (n) { cmdrSet[n.toLowerCase()] = true; });
        cards.forEach(function (c) { if (cmdrSet[c.name.toLowerCase()]) c.commander = true; });
        App.soloCards = cards;
        App.soloCommander = parsed.commanders.length > 0;
        finish();
        startSoloGame();
      };
      cardSource().resolve(names, function (d, t) { btn.textContent = 'Loading cards… ' + d + '/' + t; },
        MTGParser.collectSetHints(parsed.entries))
        .then(function (res) { begin(res.cards); })
        .catch(function () {
          toast('The card database is unreachable — playing with text-only cards.', true);
          begin({});
        });
    });
  }

  /* ---------------- joining (guest) ---------------- */

  function startJoining(name, code) {
    App.role = 'guest';
    App.myName = name;
    App.joinInfo = { name: name, code: code };
    setJoinPending(true);

    // A join that never answers (signaling broker unreachable, NAT traversal
    // stuck, host tab asleep) must not leave the button greyed out forever.
    clearTimeout(App.joinTimer);
    var myConn;
    App.joinTimer = setTimeout(function () {
      if (App.myId || App.conn !== myConn) return; // seated, or superseded
      if (App.reconnectTries > 0) { guestConnectionLost(); return; }
      try { myConn.close(); } catch (e) { /* already gone */ }
      clearRejoin();
      setJoinPending(false);
      toast('Could not reach room ' + Net.normalizeCode(code) + ' — check the code and that the host still has the lobby open, then try again.', true);
    }, JOIN_TIMEOUT_MS);

    App.conn = myConn = Net.join(code, {
      onOpen: function () {
        App.conn.send({ t: 'hello', name: name });
      },
      onMessage: function (msg) { guestHandleMessage(msg); },
      onClose: function () { guestConnectionLost(); },
      onError: function (err) {
        if (App.reconnectTries > 0) { guestConnectionLost(); return; }
        clearRejoin(); // a fresh join failed (bad/expired code) — don't loop on refresh
        setJoinPending(false);
        toast(err.message || 'Connection failed', true);
      }
    });
  }

  var JOIN_TIMEOUT_MS = 20000;

  function setJoinPending(pending) {
    var btn = $('#btn-join');
    btn.disabled = pending;
    btn.textContent = pending ? 'Joining…' : 'Join room';
    if (!pending) { clearTimeout(App.joinTimer); App.joinTimer = null; }
  }

  /* Guests remember their room per-tab so an accidental REFRESH rejoins
   * automatically (the host reclaims their seat by name). sessionStorage:
   * survives refresh, dies with the tab, never leaks across tabs. */
  var SS_REJOIN = 'mtgdraft.rejoin.v1';

  function saveRejoin() {
    try {
      if (App.joinInfo) sessionStorage.setItem(SS_REJOIN, JSON.stringify(App.joinInfo));
    } catch (e) { /* storage disabled — refresh just lands on home */ }
  }

  function clearRejoin() {
    try { sessionStorage.removeItem(SS_REJOIN); } catch (e) { /* fine */ }
  }

  function tryAutoRejoin() {
    var info = null;
    try { info = JSON.parse(sessionStorage.getItem(SS_REJOIN)); } catch (e) { /* none */ }
    if (!info || !info.name || !info.code) return;
    $('#name-input').value = info.name;
    $('#code-input').value = info.code;
    toast('Rejoining room ' + info.code + ' as ' + info.name + '…');
    startJoining(info.name, info.code);
  }

  /**
   * Flaky-internet tolerance: once a guest has ever joined, a dropped
   * connection quietly retries every few seconds (~5 minutes total). The
   * host keeps the seat, so a successful retry lands right back in place.
   */
  function guestConnectionLost() {
    if (!App.joinInfo || !App.myId) {
      setJoinPending(false);
      toast('Connection failed.', true);
      show('home');
      return;
    }
    App.reconnectTries = (App.reconnectTries || 0) + 1;
    if (App.reconnectTries === 1) toast('Connection lost — reconnecting…', true);
    // ~5 minutes of retries: matches how long the relay holds a room while
    // a dropped HOST resumes, so guests ride out a host blip too.
    if (App.reconnectTries > 120) {
      App.reconnectTries = 0;
      clearRejoin();
      toast('Could not reconnect. Rejoin with the same name to get your seat back.', true);
      setJoinPending(false);
      show('home');
      return;
    }
    try { App.conn.close(); } catch (e) { /* already gone */ }
    setTimeout(function () {
      startJoining(App.joinInfo.name, App.joinInfo.code);
    }, 2500);
  }

  function guestHandleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.t) {
      case 'welcome':
        App.myId = msg.id;
        saveRejoin();
        if (App.reconnectTries) toast('Reconnected!');
        App.reconnectTries = 0;
        setJoinPending(false);
        $('#room-code').textContent = Net.normalizeCode($('#code-input').value);
        $('#host-panel').hidden = true;
        $('#guest-panel').hidden = false;
        show('lobby');
        break;
      case 'lobby':
        App.lobby = msg.lobby;
        renderLobby();
        break;
      case 'view':
        applyView(msg);
        break;
      case 'sealed':
        // Your boosters are open — straight to the deck builder.
        App.lastDeck = msg.deck || [];
        App.buildVariant = msg.variant || 'standard';
        openBuilder(App.lastDeck);
        break;
      case 'game':
        applyGameView(msg);
        break;
      case 'ready':
        if (App.builder) {
          App.builder.readyList = msg.ready || [];
          renderBuilder();
        }
        break;
      case 'gameEnd':
        returnFromGame(msg.back || 'lobby');
        toast('The match has ended.');
        break;
      case 'err':
        toast(msg.msg, true);
        break;
      case 'ended':
        clearRejoin();
        // Leave cleanly so the reconnect machinery doesn't chase a dead room.
        App.joinInfo = null;
        App.myId = null;
        try { App.conn.close(); } catch (e) { /* already closed */ }
        toast('The host closed the room.', true);
        show('home');
        break;
    }
  }

  /* ---------------- lobby rendering ---------------- */

  function renderLobby() {
    var players, info, mode, deckReady;
    if (App.role === 'host') {
      mode = App.setup.mode;
      deckReady = Object.keys(App.decks);
      players = App.players.map(function (p) {
        return { id: p.id, name: p.name, connected: p.connected, isHost: p.id === 'p0' };
      });
      info = poolInfoText();
      var ready;
      if (isDeckMode(mode)) {
        ready = App.players.length >= 2 &&
          App.players.every(function (p) { return App.decks[p.id]; });
        $('#btn-start').textContent = 'Start game';
      } else {
        ready = (mode === 'cube' && App.setup.cubeCards &&
                  (App.setup.cubeVariant !== 'vanguard' || App.setup.vanguardCards)) ||
                (mode === 'jumpstart' && App.setup.jsPacks) ||
                (mode === 'sealed' && App.setup.sealedCards);
        $('#btn-start').textContent =
          (mode === 'sealed' && App.setup.sealedStyle !== 'draft') ? 'Open the boosters' : 'Start draft';
      }
      $('#btn-start').disabled = !ready;
    } else {
      if (!App.lobby) return;
      mode = App.lobby.mode;
      deckReady = App.lobby.deckReady || [];
      players = App.lobby.players.map(function (p) {
        return { id: p.id, name: p.name, connected: p.connected, isHost: p.id === 'p0' };
      });
      info = App.lobby.poolInfo;
    }
    $('#lobby-players').innerHTML = players.map(function (p) {
      return '<li class="' + (p.connected ? '' : 'gone') + '">' +
        escapeHtml(p.name) + (p.isHost ? ' <span class="tag">host</span>' : '') +
        (isDeckMode(mode) && deckReady.indexOf(p.id) !== -1 ? ' <span class="tag ok-tag">deck ✓</span>' : '') +
        (p.connected ? '' : ' (disconnected)') + '</li>';
    }).join('');
    $('#lobby-info').textContent = info || '';
    $('#btn-close-room-lobby').hidden = App.role !== 'host';
    $('#btn-leave-room').hidden = App.role !== 'guest';
    // The deck paste panel is shared by both roles. For the host it must sit
    // BELOW the game-mode radios (where the cube/sealed/jumpstart setup goes),
    // otherwise picking Constructed/Commander shoves the whole mode list
    // down the page and the lobby jumps around.
    var deckPanel = $('#deck-submit-panel');
    var deckAnchor = App.role === 'host' ? $('#js-setup') : $('#guest-panel');
    if (deckPanel.previousElementSibling !== deckAnchor) {
      deckAnchor.insertAdjacentElement('afterend', deckPanel);
    }
    deckPanel.hidden = !isDeckMode(mode);
    $('#ds-label').innerHTML = currentTcg() === 'ygo'
      ? 'Your deck — one card per line (<code>3 Blue-Eyes White Dragon</code>). Extra-deck cards ' +
        '(Fusion / Synchro / XYZ / Link) are detected automatically and start in your extra deck.'
      : 'Your deck — paste a Moxfield/Archidekt list. In Commander mode, mark your ' +
        'commander with a <code>Commander</code> section header or a <code>*CMDR*</code> marker.';
    $('#ds-text').placeholder = currentTcg() === 'ygo'
      ? '3 Blue-Eyes White Dragon\n3 Mystical Space Typhoon\n1 Blue-Eyes Ultimate Dragon\n…'
      : '1 Sol Ring\n1 Arcane Signet\n…\n\nCommander\n1 Krenko, Mob Boss';
    // The deck picker lists YOUR saved workshop decks — those are keyed by
    // player name, which doesn't exist yet when presets first render at page
    // load. Rebuild once the panel is shown (or the name changed).
    if (isDeckMode(mode) && DeckStore.owner() !== renderLobby._deckOwner) {
      renderLobby._deckOwner = DeckStore.owner();
      renderPresetRows();
    }
  }

  /* ---------------- draft rendering (both roles) ---------------- */

  function applyView(payload) {
    App.lastView = payload.view;
    if (payload.view.finished) {
      App.lastDeck = payload.deck ||
        (App.role === 'host' ? hostDeckFor('p0') : App.lastDeck);
      if (payload.view.mode === 'cube') {
        App.buildVariant = payload.variant ||
          (App.role === 'host' ? App.setup.cubeVariant : App.buildVariant) || 'standard';
        openBuilder(App.lastDeck || []);
        return;
      }
      renderDone();
      show('done');
      return;
    }
    show('draft');
    if (payload.view.mode === 'cube') renderCubeView(payload.view);
    else renderJumpstartView(payload.view);
    renderPicks(payload.view);
    renderTableStatus();
  }

  function playerName(id) {
    if (App.role === 'host') {
      var p = App.players.find(function (pl) { return pl.id === id; });
      return p ? p.name : id;
    }
    if (App.lobby) {
      var q = App.lobby.players.find(function (pl) { return pl.id === id; });
      if (q) return q.name;
    }
    return id === App.myId ? App.myName : 'Player';
  }

  function setDraftPreview(card) {
    if (card) $('#draft-preview').innerHTML = buildPreviewHtml(card);
  }

  function renderCubeView(v) {
    $('#draft-status').textContent =
      'Pack ' + (v.round + 1) + ' of ' + v.packsPerPlayer +
      ' · Pick ' + v.pickNumber +
      (v.queued ? ' · ' + v.queued + ' pack(s) waiting' : '');
    var area = $('#draft-area');
    if (!v.pack) {
      App.selectedUid = null;
      area.innerHTML = '<p class="waiting">Waiting for the next pack to be passed to you…</p>';
      return;
    }
    // Re-renders arrive whenever ANY player picks; keep this player's
    // selection alive as long as the selected card is still in their pack.
    var prevSelected = App.selectedUid;
    App.selectedUid = null;
    area.innerHTML =
      '<div class="card-grid">' +
      v.pack.map(function (c) {
        return '<div class="card" data-uid="' + c.uid + '" title="' + escapeHtml(c.name) + '">' +
          cardFace(c) + '</div>';
      }).join('') +
      '</div>' +
      '<div class="pick-bar"><button id="btn-confirm-pick" disabled>Pick a card</button></div>';

    var cardByUid = Object.create(null);
    v.pack.forEach(function (c) { cardByUid[c.uid] = c; });
    area.querySelectorAll('.card').forEach(function (el) {
      var uid = el.getAttribute('data-uid');
      el.addEventListener('click', function () {
        area.querySelectorAll('.card.selected').forEach(function (s) { s.classList.remove('selected'); });
        el.classList.add('selected');
        App.selectedUid = uid;
        setDraftPreview(cardByUid[uid]);
        var btn = $('#btn-confirm-pick');
        btn.disabled = false;
        btn.textContent = 'Pick ' + el.getAttribute('title');
      });
      el.addEventListener('mouseenter', function () { setDraftPreview(cardByUid[uid]); });
      el.addEventListener('dblclick', function () {
        sendPick(uid);
      });
    });
    $('#btn-confirm-pick').addEventListener('click', function () {
      if (App.selectedUid) sendPick(App.selectedUid);
    });

    if (prevSelected && cardByUid[prevSelected]) {
      App.selectedUid = prevSelected;
      var keep = area.querySelector('.card[data-uid="' + prevSelected + '"]');
      if (keep) keep.classList.add('selected');
      var pickBtn = $('#btn-confirm-pick');
      pickBtn.disabled = false;
      pickBtn.textContent = 'Pick ' + cardByUid[prevSelected].name;
    }
  }

  function sendPick(uid) {
    $('#btn-confirm-pick') && ($('#btn-confirm-pick').disabled = true);
    if (App.role === 'host') hostApplyPick(App.players[0], { t: 'pick', uid: uid });
    else App.conn.send({ t: 'pick', uid: uid });
  }

  function renderJumpstartView(v) {
    var area = $('#draft-area');
    var mine = v.picks.length;
    $('#draft-status').textContent =
      'Jumpstart · you have picked ' + mine + ' of ' + v.packsPerPlayer + ' packs';
    if (v.myTurn && v.offer) {
      area.innerHTML =
        '<p class="prompt">Your turn — choose a pack:</p>' +
        '<div class="js-offer">' +
        v.offer.map(function (name, i) {
          return '<button class="js-pack" data-i="' + i + '">' + escapeHtml(name) + '</button>';
        }).join('') +
        '</div>';
      area.querySelectorAll('.js-pack').forEach(function (btn) {
        btn.addEventListener('click', function () {
          area.querySelectorAll('.js-pack').forEach(function (b) { b.disabled = true; });
          var index = parseInt(btn.getAttribute('data-i'), 10);
          if (App.role === 'host') hostApplyPick(App.players[0], { t: 'pickJs', index: index });
          else App.conn.send({ t: 'pickJs', index: index });
        });
      });
    } else {
      area.innerHTML = '<p class="waiting">' +
        escapeHtml(playerName(v.currentPlayer)) + ' is choosing a pack…</p>';
    }
  }

  function renderPicks(v) {
    var side = $('#picks-list');
    var byUid = Object.create(null);
    if (v.mode === 'cube') {
      $('#picks-title').textContent = 'Your picks (' + v.picks.length + ')';
      side.innerHTML = v.picks.slice().reverse().map(function (c) {
        byUid[c.uid] = c;
        return '<li data-uid="' + c.uid + '" title="' + escapeHtml(c.type || '') + '">' + escapeHtml(c.name) +
          (c.cost ? ' <span class="cost">' + escapeHtml(c.cost) + '</span>' : '') + '</li>';
      }).join('');
    } else {
      $('#picks-title').textContent = 'Your packs (' + v.picks.length + ')';
      side.innerHTML = v.picks.map(function (p) {
        return '<li class="js-picked"><strong>' + escapeHtml(p.name) + '</strong><ul>' +
          p.cards.map(function (c) {
            byUid[c.uid] = c;
            return '<li data-uid="' + c.uid + '">' + escapeHtml(c.name) + '</li>';
          }).join('') +
          '</ul></li>';
      }).join('');
    }
    side.querySelectorAll('li[data-uid]').forEach(function (el) {
      el.addEventListener('mouseenter', function () {
        setDraftPreview(byUid[el.getAttribute('data-uid')]);
      });
    });
  }

  function renderTableStatus() {
    var v = App.lastView;
    var el = $('#table-status');
    if (!v || !v.table) { el.innerHTML = ''; return; }
    el.innerHTML = v.table.map(function (row) {
      var label;
      if (v.mode === 'cube') label = row.picks + ' picks' + (row.waitingPacks ? ' · thinking' : ' · waiting');
      else label = row.packs.length + ' pack(s)';
      var me = row.id === App.myId ? ' me' : '';
      return '<span class="seat' + me + '">' + escapeHtml(playerName(row.id)) + ': ' + label + '</span>';
    }).join('');
  }

  /* ---------------- finished screen ---------------- */

  function renderDone() {
    var deck = App.lastDeck || [];
    var names = deck.map(function (c) { return c.name; });
    var text = MTGParser.formatDeckList(names);
    $('#deck-count').textContent = deck.length + ' cards';
    $('#deck-text').value = text;
    $('#deck-grid').innerHTML = deck.map(function (c) {
      return '<div class="card small" title="' + escapeHtml(c.name) + '">' + cardFace(c) + '</div>';
    }).join('');

    // After a jumpstart draft: 2 players go straight to the board; with more,
    // the host gets the match panel (winners stay, spectators watch, etc.).
    var isJs = App.lastView && App.lastView.mode === 'jumpstart';
    var count = App.role === 'host' ? App.players.length : (App.lobby ? App.lobby.players.length : 0);
    $('#btn-start-game').hidden = !(isJs && count === 2 && App.role === 'host');
    $('#btn-close-room-done').hidden = App.role !== 'host';
    $('#game-hint').hidden = !(isJs && count >= 2 && App.role !== 'host');
    if (isJs && App.role === 'host') {
      renderMatchPanel('match-panel-done', App.players.map(function (p) { return p.id; }));
    }
  }

  function initDone() {
    $('#btn-copy-deck').addEventListener('click', function () {
      var ta = $('#deck-text');
      ta.select();
      var copied = false;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(ta.value).then(function () { toast('Deck copied — paste it into Moxfield.'); });
        copied = true;
      }
      if (!copied) {
        document.execCommand('copy');
        toast('Deck copied — paste it into Moxfield.');
      }
    });
    $('#btn-back-home').addEventListener('click', function () {
      clearRejoin(); // leaving on purpose — don't auto-rejoin after the reload
      window.location.reload();
    });
    $('#btn-start-game').addEventListener('click', function () {
      if (App.role === 'host') hostStartGame();
    });
  }

  /* ---------------- deck storage (relay + localStorage + files) ---------------- */
  /*
   * Quick-tunnel URLs change every session and localStorage is origin-locked,
   * so the durable copy of a saved deck lives on the RELAY (data/decks/ on
   * the host machine, keyed by player name — the one stable thing the group
   * shares). localStorage is a same-origin cache; .txt export/import is the
   * everywhere-else escape hatch.
   */
  var DeckStore = (function () {
    // Decks are namespaced per game — an MTG list and a YGO list never mix.
    function lsKey() { return App.tcg === 'ygo' ? 'mtgdraft.mydecks.ygo.v1' : 'mtgdraft.mydecks.v1'; }
    function vpKey() { return App.tcg === 'ygo' ? 'decks-ygo' : 'decks'; }
    function localAll() {
      try { return JSON.parse(localStorage.getItem(lsKey())) || {}; } catch (e) { return {}; }
    }
    function localWrite(all) {
      try { localStorage.setItem(lsKey(), JSON.stringify(all)); } catch (e) { /* cache only */ }
    }
    function owner() {
      // A Venpoint session makes the account's username the canonical owner;
      // otherwise decks are filed under the typed player name, as before.
      return (VenpointStore.available() && VenpointStore.user()) ||
        ($('#name-input').value || '').trim();
    }
    /** The relay files each game's decks under a suffixed owner. */
    function relayOwner() { return owner() + (App.tcg === 'ygo' ? '-ygo' : ''); }
    function relay(path, opts) {
      return fetch('api/decks' + path, opts).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      });
    }
    /** A server refusal (quota, auth) must reach the user; a plain network
     *  failure means "no Venpoint/relay here" and the local cache carries. */
    function vpRefused(err) { return !!(err && err.status); }
    return {
      owner: owner,
      usingVenpoint: function () { return VenpointStore.available(); },
      /** Merged deck names: local cache + the account/relay copies. */
      list: function () {
        var names = Object.create(null);
        Object.keys(localAll()).forEach(function (n) { names[n] = true; });
        var p;
        if (VenpointStore.available()) {
          p = VenpointStore.loadDecks(vpKey()).then(function (decks) {
            Object.keys(decks).forEach(function (n) { names[n] = true; });
          }).catch(function () { /* venpoint unreachable — local only */ });
        } else if (owner()) {
          p = relay('?owner=' + encodeURIComponent(relayOwner())).then(function (json) {
            (json.decks || []).forEach(function (d) { names[d.name] = true; });
          }).catch(function () { /* no relay (static hosting) — local only */ });
        } else {
          p = Promise.resolve();
        }
        return p.then(function () { return Object.keys(names).sort(); });
      },
      load: function (name) {
        var local = localAll()[name];
        if (VenpointStore.available()) {
          return VenpointStore.loadDecks(vpKey())
            .then(function (decks) {
              if (decks[name]) return decks[name].text;
              if (local) return local.text;
              throw new Error('Deck "' + name + '" not found');
            })
            .catch(function (err) {
              if (local) return local.text;
              throw vpRefused(err) ? err : new Error('Deck "' + name + '" not found');
            });
        }
        if (!owner()) return local ? Promise.resolve(local.text) : Promise.reject(new Error('not found'));
        return relay('/get?owner=' + encodeURIComponent(relayOwner()) + '&name=' + encodeURIComponent(name))
          .then(function (json) { return json.text; })
          .catch(function () {
            if (local) return local.text;
            throw new Error('Deck "' + name + '" not found');
          });
      },
      /**
       * Saves locally always; to the Venpoint account or the relay when
       * reachable. Resolves 'venpoint'|'relay'|'local'; REJECTS when the
       * server refused for a reason (quota, limits) — that must not be
       * mistaken for "no server here".
       */
      save: function (name, text) {
        var all = localAll();
        all[name] = { text: text, updated: Date.now() };
        localWrite(all);
        if (VenpointStore.available()) {
          return VenpointStore.loadDecks(vpKey())
            .then(function (decks) {
              decks[name] = { text: text, updated: Date.now() };
              return VenpointStore.saveDecks(decks, vpKey());
            })
            .then(function () { return 'venpoint'; }, function (err) {
              if (vpRefused(err)) throw err; // quota/auth message, verbatim
              return 'local'; // network hiccup — the cache has it
            });
        }
        if (!owner()) return Promise.resolve('local');
        return fetch('api/decks/save', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ owner: relayOwner(), name: name, text: text })
        }).then(function (r) {
          if (r.ok) return 'relay';
          return r.json().catch(function () { return {}; }).then(function (json) {
            throw new Error(json.error || 'The relay refused the save (HTTP ' + r.status + ').');
          });
        }, function () { return 'local'; /* network/static hosting — cache only */ });
      },
      del: function (name) {
        var all = localAll();
        delete all[name];
        localWrite(all);
        if (VenpointStore.available()) {
          return VenpointStore.loadDecks(vpKey())
            .then(function (decks) {
              if (!(name in decks)) return null;
              delete decks[name];
              return VenpointStore.saveDecks(decks, vpKey());
            })
            .catch(function () { /* local delete is enough */ });
        }
        if (!owner()) return Promise.resolve();
        return relay('/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ owner: relayOwner(), name: name })
        }).catch(function () { /* local delete is enough */ });
      }
    };
  })();

  /* ---------------- deck workshop (full custom deck editor) ---------------- */

  var WS = null; // {entries:[{name,set,count}], commander:{name,set}|null, cards:{lower->slim}, deckName}

  var WS_TYPE_ORDER = ['Creatures', 'Planeswalkers', 'Instants', 'Sorceries',
    'Enchantments', 'Artifacts', 'Battles', 'Other', 'Lands'];

  function openWorkshop() {
    // Each game gets its own workshop session — an MTG deck in progress
    // shouldn't bleed into a Yu-Gi-Oh! one.
    if (WS && WS.tcg !== App.tcg) WS = null;
    WS = WS || { entries: [], commander: null, cards: {}, deckName: '', tcg: App.tcg };
    show('workshop');
    wsRefreshDeckList();
    wsRender();
    $('#ws-search').focus();
  }

  function wsCard(name) {
    return WS.cards[name.toLowerCase()] ||
      { name: name, cost: '', type: '', text: '', img: null, colors: [] };
  }

  function wsExpanded() {
    var out = [];
    WS.entries.forEach(function (e) {
      for (var i = 0; i < e.count; i++) out.push(wsCard(e.name));
    });
    if (WS.commander) out.push(wsCard(WS.commander.name));
    return out;
  }

  var WS_YGO_ORDER = ['Monsters', 'Extra deck', 'Spells', 'Traps', 'Other'];

  /** Grouping bucket for one card, per the current game. */
  function wsGroupOf(card) {
    if (currentTcg() !== 'ygo') return MTGParser.cardMainType(card.type);
    if (card.extra) return 'Extra deck';
    var t = card.type || '';
    return /Monster/i.test(t) ? 'Monsters'
      : /Spell/i.test(t) ? 'Spells'
      : /Trap/i.test(t) ? 'Traps' : 'Other';
  }

  function wsRender() {
    var isYgo = currentTcg() === 'ygo';
    var total = WS.entries.reduce(function (s, e) { return s + e.count; }, 0) +
      (WS.commander ? 1 : 0);
    $('#ws-stats').innerHTML =
      '<div class="stat-row"><b>' + total + '</b> cards</div>' + deckStatsHtml(wsExpanded());

    // Yu-Gi-Oh! has no commander — the slot disappears entirely.
    $('#ws-commander').innerHTML = isYgo ? '' : (WS.commander
      ? '<span class="ws-cmd-label">⭐ Commander:</span> <span class="ws-row-name">' +
        escapeHtml(WS.commander.name) + '</span>' +
        '<button id="ws-uncmd" title="back to the main deck">↩</button>'
      : '<span class="ws-cmd-label">⭐ Commander:</span> <span class="hint">none — hit ★ on a card (needed for commander games)</span>');
    var uncmd = $('#ws-uncmd');
    if (uncmd) uncmd.addEventListener('click', function () {
      wsAddByName(WS.commander.name, WS.commander.set);
      WS.commander = null;
      wsRender();
    });

    // Entries, grouped by type in a fixed order.
    var groups = {};
    WS.entries.forEach(function (e) {
      var t = wsGroupOf(wsCard(e.name));
      (groups[t] = groups[t] || []).push(e);
    });
    $('#ws-list').innerHTML = (isYgo ? WS_YGO_ORDER : WS_TYPE_ORDER).filter(function (t) { return groups[t]; })
      .map(function (t) {
        var rows = groups[t].sort(function (a, b) { return a.name.localeCompare(b.name); })
          .map(function (e) {
            var c = wsCard(e.name);
            return '<div class="ws-row" data-name="' + escapeHtml(e.name) + '">' +
              '<button class="ws-dec">−</button><b class="ws-count">' + e.count + '</b>' +
              '<button class="ws-inc">+</button>' +
              '<span class="ws-row-name">' + escapeHtml(e.name) + '</span>' +
              (c.cost ? '<span class="ws-row-cost">' + escapeHtml(c.cost) + '</span>' : '') +
              '<span class="ws-row-price">' + (c.price ? '$' + escapeHtml(c.price) : '') + '</span>' +
              (isYgo ? '' : '<button class="ws-cmd" title="make this the commander">★</button>') +
              '<button class="ws-rm" title="remove all copies">×</button>' +
            '</div>';
          }).join('');
        var n = groups[t].reduce(function (s, e) { return s + e.count; }, 0);
        return '<h4 class="ws-group">' + t + ' (' + n + ')</h4>' + rows;
      }).join('') ||
      '<p class="hint">Search on the left and click cards to add them — or import a .txt list above.</p>';

    // Row wiring: counts, commander, remove, hover preview.
    $('#ws-list').querySelectorAll('.ws-row').forEach(function (row) {
      var name = row.getAttribute('data-name');
      var entry = WS.entries.find(function (e) { return e.name === name; });
      if (!entry) return;
      row.querySelector('.ws-inc').addEventListener('click', function () {
        wsAddByName(entry.name, entry.set);
        wsRender();
      });
      row.querySelector('.ws-dec').addEventListener('click', function () {
        entry.count--;
        if (entry.count <= 0) WS.entries = WS.entries.filter(function (e) { return e !== entry; });
        wsRender();
      });
      row.querySelector('.ws-rm').addEventListener('click', function () {
        WS.entries = WS.entries.filter(function (e) { return e !== entry; });
        wsRender();
      });
      var cmdBtn = row.querySelector('.ws-cmd');
      if (cmdBtn) cmdBtn.addEventListener('click', function () {
        if (WS.commander) wsAddByName(WS.commander.name, WS.commander.set); // old one back
        WS.commander = { name: entry.name, set: entry.set };
        entry.count--;
        if (entry.count <= 0) WS.entries = WS.entries.filter(function (e) { return e !== entry; });
        wsRender();
      });
      row.addEventListener('mouseenter', function () {
        $('#ws-preview').innerHTML = buildPreviewHtml(wsCard(name));
      });
    });
  }

  var WS_MAX_CARDS = 500; // matches the cap on decks submitted into games

  /** Add one copy. No per-card copy cap — format legality (4-copy rules,
   *  Relentless Rats style exceptions, singleton) is the table's to govern;
   *  only the overall deck size stays bounded for storage/game payloads. */
  function wsAddByName(name, set, card) {
    if (card) WS.cards[name.toLowerCase()] = card;
    var total = WS.entries.reduce(function (s, e) { return s + e.count; }, 0);
    if (total >= WS_MAX_CARDS) {
      toast('Deck limit: ' + WS_MAX_CARDS + ' cards.', true);
      return;
    }
    var entry = WS.entries.find(function (e) { return e.name === name; });
    if (entry) {
      entry.count++;
    } else {
      WS.entries.push({ name: name, set: set || null, count: 1 });
    }
  }

  var wsSearchTimer = null;
  function wsRunSearch() {
    var q = $('#ws-search').value.trim();
    var box = $('#ws-results');
    if (q.length < 2) { box.innerHTML = ''; return; }
    box.innerHTML = '<p class="hint">Searching…</p>';
    cardSource().searchCards(q, 2)
      .then(function (r) {
        if ($('#ws-search').value.trim() !== q) return; // stale response
        var cards = r.cards.slice(0, 60);
        box.innerHTML = cards.map(function (c, i) {
          return '<div class="card ws-hit" data-i="' + i + '" title="' + escapeHtml(c.name) + '">' +
            cardFace(c) + '</div>';
        }).join('') +
          (r.total > cards.length
            ? '<p class="hint">' + r.total + ' matches — showing ' + cards.length + '; refine the search.</p>'
            : '') || '<p class="hint">No matches.</p>';
        box.querySelectorAll('.ws-hit').forEach(function (el) {
          var c = cards[parseInt(el.getAttribute('data-i'), 10)];
          el.addEventListener('click', function () {
            wsAddByName(c.name, c.set, c);
            wsRender();
          });
          el.addEventListener('mouseenter', function () {
            $('#ws-preview').innerHTML = buildPreviewHtml(c);
          });
        });
      })
      .catch(function (err) {
        box.innerHTML = '<p class="hint">Search failed: ' + escapeHtml(err.message) +
          (/404/.test(err.message) ? ' (no matches?)' : '') + '</p>';
      });
  }

  function wsSerialize() {
    var lines = WS.entries.map(function (e) {
      return e.count + ' ' + e.name + (e.set ? ' (' + e.set + ')' : '');
    });
    if (WS.commander) {
      lines.push('', 'Commander',
        '1 ' + WS.commander.name + (WS.commander.set ? ' (' + WS.commander.set + ')' : ''));
    }
    return lines.join('\n');
  }

  function wsLoadText(name, text) {
    var parsed = MTGParser.parseDeckListWithCommanders(text);
    WS.deckName = name || WS.deckName;
    $('#ws-deck-name').value = WS.deckName;
    WS.entries = parsed.entries.map(function (e) {
      return { name: e.name, set: e.set || null, count: e.count };
    });
    WS.commander = null;
    if (parsed.commanders.length) {
      var cn = parsed.commanders[0];
      var ce = WS.entries.find(function (e) { return e.name.toLowerCase() === cn.toLowerCase(); });
      if (ce) {
        WS.commander = { name: ce.name, set: ce.set };
        ce.count--;
        if (ce.count <= 0) WS.entries = WS.entries.filter(function (e) { return e !== ce; });
      }
    }
    wsRender();
    // Resolve everything for art/costs/prices in the background.
    var names = WS.entries.map(function (e) { return e.name; });
    if (WS.commander) names.push(WS.commander.name);
    var hints = MTGParser.collectSetHints(parsed.entries);
    $('#ws-status').textContent = 'Loading card data…';
    cardSource().resolve(names, null, hints)
      .then(function (res) {
        Object.keys(res.cards).forEach(function (k) { WS.cards[k] = res.cards[k]; });
        $('#ws-status').textContent = '';
        wsRender();
      })
      .catch(function () { $('#ws-status').textContent = 'Card data unavailable — names only.'; });
  }

  function wsRefreshDeckList() {
    DeckStore.list().then(function (names) {
      $('#ws-decks').innerHTML = '<option value="">📂 My decks… (' + names.length + ')</option>' +
        names.map(function (n) { return '<option>' + escapeHtml(n) + '</option>'; }).join('');
    });
  }

  function initWorkshop() {
    $('#btn-workshop').addEventListener('click', function () {
      var typed = ($('#name-input').value || '').trim();
      // A Venpoint session already has an identity — no typed name needed.
      if (!typed && !(VenpointStore.available() && VenpointStore.user())) {
        toast('Enter your name first — saved decks are filed under it.', true);
        $('#name-input').focus();
        return;
      }
      if (typed) localStorage.setItem(LS_NAME, typed);
      openWorkshop();
    });
    $('#ws-back').addEventListener('click', function () { show('home'); });
    $('#ws-search').addEventListener('input', function () {
      clearTimeout(wsSearchTimer);
      wsSearchTimer = setTimeout(wsRunSearch, 450);
    });
    $('#ws-deck-name').addEventListener('input', function () {
      WS.deckName = $('#ws-deck-name').value.trim();
    });
    $('#ws-save').addEventListener('click', function () {
      if (!WS.entries.length && !WS.commander) return toast('The deck is empty.', true);
      var name = ($('#ws-deck-name').value || '').trim();
      if (!name) { toast('Give the deck a name first.', true); $('#ws-deck-name').focus(); return; }
      WS.deckName = name;
      DeckStore.save(name, wsSerialize()).then(function (where) {
        $('#ws-status').textContent = where === 'venpoint'
          ? '✓ Saved to @' + VenpointStore.user() + "'s Venpoint account"
          : where === 'relay'
          ? '✓ Saved to the relay (survives URL changes)'
          : '✓ Saved in this browser only — no server reachable; export a .txt to be safe';
        wsRefreshDeckList();
      }).catch(function (err) {
        $('#ws-status').textContent = '';
        toast('Not saved: ' + err.message, true);
      });
    });
    $('#ws-decks').addEventListener('change', function () {
      var name = $('#ws-decks').value;
      if (!name) return;
      DeckStore.load(name)
        .then(function (text) { wsLoadText(name, text); })
        .catch(function (err) { toast(err.message, true); });
    });
    $('#ws-delete').addEventListener('click', function () {
      var name = $('#ws-decks').value || ($('#ws-deck-name').value || '').trim();
      if (!name) return toast('Pick a deck to delete (in the My decks list).', true);
      if (!window.confirm('Delete "' + name + '" everywhere?')) return;
      DeckStore.del(name).then(function () {
        toast('Deleted ' + name + '.');
        wsRefreshDeckList();
      });
    });
    $('#ws-test').addEventListener('click', function () {
      if (!WS.entries.length && !WS.commander) {
        return toast('Add some cards first — there is nothing to test yet.', true);
      }
      // Hand the serialized list to the solo flow; ending the test game
      // comes back here, deck untouched, for a tight edit-test loop.
      $('#solo-text').value = wsSerialize();
      App.soloReturn = 'workshop';
      $('#btn-solo-start').click();
    });
    $('#ws-export').addEventListener('click', function () {
      var name = (($('#ws-deck-name').value || '').trim() || 'deck') + '.txt';
      var blob = new Blob([wsSerialize() + '\n'], { type: 'text/plain' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
    });
    $('#ws-import').addEventListener('change', function () {
      var file = $('#ws-import').files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        wsLoadText(file.name.replace(/\.txt$/i, ''), String(reader.result));
      };
      reader.readAsText(file);
      $('#ws-import').value = '';
    });
  }

  /* ---------------- helpers ---------------- */

  function cardFace(c) {
    var text = function (extra) {
      return '<div class="card-text' + extra + '"><span class="card-name">' + escapeHtml(c.name) + '</span>' +
        (c.cost ? '<span class="card-cost">' + escapeHtml(c.cost) + '</span>' : '') +
        (c.type ? '<span class="card-type">' + escapeHtml(c.type) + '</span>' : '') + '</div>';
    };
    if (c.img) {
      // If the art can't load (image CDN down), fall back to the text face.
      return '<img loading="lazy" src="' + escapeHtml(c.img) + '" alt="' + escapeHtml(c.name) +
        '" onerror="this.parentNode.classList.add(\'img-dead\')">' + text(' img-fallback');
    }
    return text('');
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /* ---------------- boot ---------------- */

  document.addEventListener('DOMContentLoaded', function () {
    initTcgGate(); // restore the game choice first — everything reads it
    initHome();
    initHostPanel();
    loadPresets();
    initDone();
    initBuilder();
    initDeckSubmit();
    initWorkshop();
    initSolo();
    $('#btn-end-match').addEventListener('click', function () {
      if (App.solo) {
        if (window.confirm('End the test game?')) endSoloGame();
        return;
      }
      if (App.role === 'host') hostEndMatch();
    });
    $('#btn-close-room-build').addEventListener('click', hostCloseRoom);
    $('#btn-close-room-done').addEventListener('click', hostCloseRoom);
    $('#btn-close-room-lobby').addEventListener('click', hostCloseRoom);
    $('#btn-leave-room').addEventListener('click', function () {
      if (!window.confirm('Leave this room?')) return;
      clearRejoin(); // a deliberate exit must not auto-rejoin on the reload
      try { if (App.conn) App.conn.close(); } catch (e) { /* already gone */ }
      window.location.reload();
    });
    $('#btn-copy-code').addEventListener('click', function () {
      var code = $('#room-code').textContent;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(code).then(function () { toast('Room code copied.'); });
      }
    });
    show('home');
    tryAutoRejoin();
  });
})();
