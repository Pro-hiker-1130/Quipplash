/* Punchline Panic - thin client. All game state lives on the server; this file only renders it. */
(() => {
  'use strict';

  const $app = document.getElementById('app');
  const $conn = document.getElementById('conn');
  const $toast = document.getElementById('toast');
  const SESSION_KEY = 'pp_session';
  const DRAFT_KEY = 'pp_drafts';
  const params = new URLSearchParams(location.search);

  let state = null;
  let clockOffset = 0;
  let lastKey = null;
  let current = null; // the screen currently mounted
  let homeMode = 'player'; // 'player' | 'display'
  const MIN_COUNT = 3;
  const MAX_COUNT = 10;

  // ---------- storage (localStorage can throw in private mode) ----------
  const store = {
    get(key, fallback) {
      try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
    },
  };
  let session = store.get(SESSION_KEY, {}); // { code, token, name, display }
  const drafts = store.get(DRAFT_KEY, {});
  let createCount = Math.min(MAX_COUNT, Math.max(MIN_COUNT, Number(session.playerCount) || 4));
  const saveSession = (patch) => { session = { ...session, ...patch }; store.set(SESSION_KEY, session); };
  const saveDraft = (id, text) => { drafts[id] = text; store.set(DRAFT_KEY, drafts); };

  // ---------- helpers ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const COLORS = ['#ffd23f', '#ff4f8b', '#2ee6c5', '#5b8cff', '#ff9f43', '#c78bff', '#7bed9f', '#ff6b6b'];
  const colorFor = (id) => COLORS[[...String(id)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % COLORS.length];
  const avatar = (p) => `<span class="avatar" style="background:${colorFor(p.id)}">${esc(p.name.slice(0, 1).toUpperCase())}</span>`;
  const shareUrl = (code) => `${location.protocol}//${joinHost()}/?room=${code}`;
  // If the big screen was opened via localhost, phones need the Wi-Fi address instead.
  let lanHost = null;
  const isLocal = /^(localhost|127\.|\[::1\])/.test(location.hostname);
  if (isLocal) {
    fetch('/api/info').then((r) => r.json()).then((info) => {
      if (info.lan && info.lan.length) { lanHost = `${info.lan[0]}:${location.port || 80}`; lastKey = null; if (state) render(); }
    }).catch(() => {});
  }
  const joinHost = () => lanHost || location.host;
  const isVip = () => state && state.me && state.me.vip;
  const vipName = () => (state.players.find((p) => p.vip) || {}).name || 'the VIP';
  const roundLabel = (r) => (r === 3 ? 'Final Round' : `Round ${r}`);
  const fmt = (n) => Number(n).toLocaleString();

  let toastTimer;
  function toast(msg) {
    $toast.textContent = msg;
    $toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $toast.classList.add('hidden'), 2600);
  }

  // ---------- socket ----------
  const socket = io({ reconnectionDelay: 500, reconnectionDelayMax: 3000 });

  function send(event, data = {}) {
    return new Promise((resolve) => {
      socket.emit(event, data, (res) => {
        if (res && res.error) toast(res.error);
        resolve(res || {});
      });
    });
  }

  socket.on('connect', async () => {
    $conn.classList.add('hidden');
    if (session.display && session.code) {
      const res = await send('display', { code: session.code });
      if (!res.ok) resetToHome();
    } else if (session.code && session.token) {
      const res = await new Promise((r) => socket.emit('resume', { code: session.code, token: session.token }, r));
      if (!res || !res.ok) {
        saveSession({ token: null });
        resetToHome();
      }
    } else if (!state) {
      render();
    }
  });
  socket.on('disconnect', () => { if (state) $conn.classList.remove('hidden'); });
  socket.on('state', (s) => {
    clockOffset = s.now - Date.now();
    state = s;
    document.body.classList.toggle('display', !!s.isDisplay);
    document.documentElement.classList.toggle('display', !!s.isDisplay);
    render();
  });
  socket.on('kicked', () => { saveSession({ token: null, code: null }); resetToHome(); toast('You were removed from the room.'); });
  socket.on('replaced', () => { state = null; lastKey = null; $app.innerHTML = '<div class="splash"><div class="big-emoji">📱</div><h2>You opened the game somewhere else.</h2><button class="btn" data-action="reload">Play here instead</button></div>'; });

  function resetToHome() {
    state = null;
    lastKey = null;
    document.body.classList.remove('display');
    document.documentElement.classList.remove('display');
    render();
  }

  // Keep phones awake while playing (where supported).
  let wakeLock = null;
  async function keepAwake() {
    try {
      if ('wakeLock' in navigator && !wakeLock && document.visibilityState === 'visible') {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
    } catch { /* not allowed, fine */ }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (!socket.connected) socket.connect();
      if (state) keepAwake();
    }
  });

  // ---------- timers ----------
  function secondsLeft() {
    if (!state || !state.deadline) return null;
    return Math.max(0, Math.ceil((state.deadline - (Date.now() + clockOffset)) / 1000));
  }
  function tickTimers() {
    const s = secondsLeft();
    for (const el of $app.querySelectorAll('.timer')) {
      el.textContent = s == null ? '' : s;
      el.classList.toggle('low', s != null && s <= 5 && ['answer', 'vote'].includes(state.phase));
    }
  }
  setInterval(tickTimers, 200);
  const timer = () => '<span class="timer"></span>';

  // ---------- screens ----------
  // Each screen returns { key, html, update? }. When the key is unchanged, only update() runs,
  // so inputs keep focus (and the phone keyboard stays open) while other players act.

  function topbar(extra = '') {
    const me = state.me;
    const left = state.isDisplay
      ? `<span class="pill">Room ${esc(state.code)}</span>`
      : `<span class="pill">${esc(me.name)} · ${fmt(me.score)}</span>`;
    const vip = me && me.vip ? '<span class="pill vip">VIP</span>' : '';
    return `<div class="topbar">${left}<span class="row" style="flex:0;gap:6px">${vip}${extra}</span></div>`;
  }

  function playersGrid(opts = {}) {
    return `<div class="players">${state.players
      .map((p) => {
        const cls = ['player', p.connected ? '' : 'off', state.me && p.id === state.me.id ? 'me' : '', opts.status && !p.waiting ? 'done' : ''].join(' ');
        const tag = opts.status ? (p.waiting ? '⏳' : '✅') : p.vip ? '👑' : '';
        const kick = opts.kick && isVip() && p.id !== state.me.id
          ? `<button class="x" data-action="kick" data-id="${p.id}" aria-label="Remove ${esc(p.name)}">✕</button>` : '';
        return `<div class="${cls}">${avatar(p)}<span class="name">${esc(p.name)}</span>${p.connected ? '' : '<span class="small">💤</span>'}${tag}${kick}</div>`;
      })
      .join('')}${opts.slots ? '<div class="player empty"><span class="name">Waiting…</span></div>'.repeat(Math.max(0, opts.slots - state.players.length)) : ''}</div>`;
  }

  function scoreList(rows) {
    return `<ol class="scores">${rows
      .map((r, i) => `<li class="${r.score > 0 && r.score === rows[0].score ? 'first' : ''}"><span class="rank">${i + 1}</span>${avatar(r)}<span class="nm">${esc(r.name)}</span><span class="sc">${fmt(r.score)}</span></li>`)
      .join('')}</ol>`;
  }

  const skipButton = (label = 'Next ▸') => (isVip() ? `<button class="btn ghost small" data-action="skip">${label}</button>` : '');

  function homeScreen() {
    const code = (params.get('room') || session.code || '').toUpperCase();
    if (homeMode === 'display') {
      return {
        key: 'home-display',
        html: `
          <div class="logo"><span class="a">PUNCHLINE</span><span class="b">PANIC!</span></div>
          <p class="tagline">Big Screen mode: this device shows the matchups and scores. Players use their phones.</p>
          <button class="btn teal" data-action="display-create">Host a new room on this screen</button>
          <div class="divider">or show an existing room</div>
          <form class="card stack" data-form="display-join">
            <div><label for="dcode">Room code</label>
            <input id="dcode" class="code" type="text" name="code" maxlength="4" autocomplete="off" autocapitalize="characters" spellcheck="false" value="${esc(code)}" required></div>
            <button class="btn" type="submit">Show on this screen</button>
          </form>
          <button class="link" data-action="home-player">← Back to playing on this phone</button>`,
      };
    }
    return {
      key: 'home',
      html: `
        <div class="logo"><span class="a">PUNCHLINE</span><span class="b">PANIC!</span></div>
        <p class="tagline">The party game where the funniest answer wins.<br>3–10 players · no app needed</p>
        <form class="card stack" data-form="join">
          <div><label for="name">Your nickname</label>
          <input id="name" type="text" name="name" maxlength="12" autocomplete="nickname" enterkeyhint="next" value="${esc(session.name || '')}" required></div>
          <div><label for="code">Room code</label>
          <input id="code" class="code" type="text" name="code" maxlength="4" autocomplete="off" autocapitalize="characters" spellcheck="false" enterkeyhint="go" value="${esc(code)}" placeholder="ABCD"></div>
          <button class="btn" type="submit">Join game</button>
          <div class="divider">or</div>
          <div class="count-row">
            <span><b>How many players?</b><br><span class="small muted">Including you</span></span>
            ${countStepper(createCount, 'create-count')}
          </div>
          <button class="btn pink" type="button" data-action="create">Create a new room</button>
        </form>
        <button class="link" data-action="home-display">📺 Use this device as the Big Screen</button>`,
    };
  }

  function countStepper(value, action, min = MIN_COUNT, max = MAX_COUNT) {
    return `<div class="stepper" data-stepper="${action}">
      <button type="button" class="minus" data-action="${action}" data-delta="-1" ${value <= min ? 'disabled' : ''} aria-label="Fewer players">−</button>
      <span class="n" aria-live="polite">${value}</span>
      <button type="button" data-action="${action}" data-delta="1" ${value >= max ? 'disabled' : ''} aria-label="More players">+</button>
    </div>`;
  }

  function lobbyScreen() {
    const n = state.players.length;
    const { minPlayers, maxPlayers } = state.limits;
    const target = state.settings.playerCount;
    const missing = Math.max(0, target - n);
    const more = (k) => `${k} more player${k === 1 ? '' : 's'}`;
    if (state.isDisplay) {
      return {
        key: 'lobby-display',
        html: `
          <div class="logo"><span class="a">PUNCHLINE</span><span class="b">PANIC!</span></div>
          <div class="card dark roomcode">
            <p>Go to <b>${esc(joinHost())}</b> on your phone and enter</p>
            <div class="code">${esc(state.code)}</div>
          </div>
          <div data-region="players"></div>
          <p class="center muted" data-region="hint"></p>`,
        update() {
          region('players', playersGrid({ slots: target }));
          region('hint', missing
            ? `${n}/${target} players joined. Waiting for ${more(missing)}…`
            : `Everyone's here! ${esc(vipName())} (VIP) starts the game from their phone.`);
        },
      };
    }
    const vip = isVip();
    return {
      key: `lobby-${vip}`,
      html: `
        ${topbar()}
        <div class="card dark roomcode">
          <p class="muted small">Room code</p>
          <div class="code">${esc(state.code)}</div>
          <button class="btn ghost small" data-action="share">📨 Invite friends</button>
        </div>
        <div data-region="players"></div>
        ${vip ? `
          <div class="card stack">
            <div class="count-row">
              <span><b>Players</b><br><span class="small muted">The room fills up to this many</span></span>
              <span data-region="count"></span>
            </div>
            <label class="toggle"><span><b>Family friendly</b><br><span class="small muted">Only use PG prompts</span></span>
              <input type="checkbox" data-action="family"></label>
            <details>
              <summary>Custom prompts&nbsp;<span class="muted small" data-region="ccount"></span></summary>
              <div class="stack">
                <p class="small muted">Add your own prompts. They're used first, before the built-in ones.</p>
                <form class="row" data-form="add-prompt">
                  <input type="text" name="text" maxlength="120" placeholder="e.g. The worst thing to say at brunch" enterkeyhint="done" style="flex:3">
                  <button class="btn small" type="submit" style="flex:1">Add</button>
                </form>
                <ul class="customlist" data-region="custom"></ul>
              </div>
            </details>
          </div>
          <div data-region="start"></div>` : `
          <div class="card dark center stack" data-region="wait"></div>`}
        <button class="link" data-action="leave">Leave room</button>`,
      update() {
        region('players', playersGrid({ kick: true, slots: target }));
        if (vip) {
          region('count', countStepper(target, 'room-count', Math.max(minPlayers, n), maxPlayers));
          const box = $app.querySelector('[data-action="family"]');
          if (box) box.checked = !!state.settings.familyFriendly;
          const list = state.customPrompts || [];
          region('ccount', list.length ? `(${list.length})` : '');
          region('custom', list.map((p) => `<li><span>${esc(p.text)}</span><button data-action="remove-prompt" data-id="${p.id}" aria-label="Remove">✕</button></li>`).join(''));
          region('start', missing
            ? `<button class="btn" disabled>Waiting for ${more(missing)} (${n}/${target})</button>
               <p class="small muted center" style="margin-top:8px">Someone not coming? Lower the player count above.</p>`
            : `<button class="btn pink" data-action="start">Everybody's in — Start! (${n})</button>`);
        } else {
          region('wait', `<p>${missing ? `${n}/${target} players joined. Waiting for ${more(missing)}…` : `Everyone's here! Waiting for <b>${esc(vipName())}</b> to start…`}</p>
            <p class="small muted">${state.settings.familyFriendly ? '👪 Family friendly is on' : ''}${state.customPromptCount ? ` · ${state.customPromptCount} custom prompt(s)` : ''}</p>`);
        }
      },
    };
  }

  function introScreen() {
    const sub = state.round === 1
      ? 'Answer your prompts. Make them laugh!'
      : state.round === 2
        ? 'Double points! 🔥'
        : `One prompt. Everyone answers. ${state.limits.finalVotes} votes each. Triple points!`;
    return {
      key: `intro-${state.round}`,
      html: `<div class="splash"><div class="big-emoji">${state.round === 3 ? '🏆' : '🎤'}</div><h1>${roundLabel(state.round)}</h1><p>${sub}</p>${skipButton()}</div>`,
    };
  }

  function answerScreen() {
    if (state.isDisplay) {
      return {
        key: `answer-display-${state.round}`,
        html: `
          <div class="topbar"><span class="pill">${roundLabel(state.round)}</span>${timer()}</div>
          <div class="splash" style="flex:0;padding:24px 0"><h1>Answer on your phones!</h1><p class="muted">No peeking at your neighbor.</p></div>
          <div data-region="players"></div>`,
        update() { region('players', playersGrid({ status: true })); },
      };
    }
    const todo = state.myPrompts.filter((p) => p.answer == null);
    if (!todo.length) {
      return {
        key: `answer-done-${state.round}`,
        html: `${topbar(timer())}
          <div class="splash" style="flex:0;padding:16px 0"><div class="big-emoji">😎</div><h2>Locked in!</h2><p class="muted">Waiting for everyone else…</p></div>
          <div data-region="mine"></div>
          <div data-region="players"></div>`,
        update() {
          region('mine', state.myPrompts.map((p) => `<div class="card dark"><p class="small muted">${esc(p.text)}</p><p><b>${esc(p.answer)}</b></p></div>`).join(''));
          region('players', playersGrid({ status: true }));
        },
      };
    }
    // One form reused for both prompts so the keyboard stays up between them.
    const max = state.limits.maxAnswer;
    return {
      key: `answer-${state.round}`,
      html: `${topbar(timer())}
        <form class="card stack" data-form="answer">
          <p class="small muted" data-region="progress"></p>
          <p class="prompt" id="prompt-text"></p>
          <div>
            <textarea name="text" id="answer-text" maxlength="${max}" rows="3" placeholder="Your answer…" autocomplete="off" autocapitalize="sentences" enterkeyhint="send"></textarea>
            <div class="counter" id="counter"></div>
          </div>
          <button class="btn pink" type="submit">Submit</button>
        </form>
        <p class="small muted center">Unanswered prompts count as “No answer” when time runs out.</p>`,
      update() {
        const pending = state.myPrompts.filter((p) => p.answer == null);
        const p = pending[0];
        const form = $app.querySelector('[data-form="answer"]');
        if (!p || !form) return;
        region('progress', `Prompt ${state.myPrompts.length - pending.length + 1} of ${state.myPrompts.length}`);
        if (form.dataset.promptId !== p.id) {
          form.dataset.promptId = p.id;
          document.getElementById('prompt-text').textContent = p.text;
          const ta = document.getElementById('answer-text');
          ta.value = drafts[p.id] || '';
          updateCounter();
          form.querySelector('button').disabled = false;
        }
      },
    };
  }

  function updateCounter() {
    const ta = document.getElementById('answer-text');
    const el = document.getElementById('counter');
    if (!ta || !el) return;
    const max = state.limits.maxAnswer;
    el.textContent = `${ta.value.length}/${max}`;
    el.classList.toggle('max', ta.value.length >= max);
  }

  function voteScreen() {
    if (state.round === 3) return finalVoteScreen();
    const m = state.matchup;
    const header = `<div class="topbar"><span class="pill">${roundLabel(state.round)} · ${m.index + 1}/${m.total}</span>${state.isDisplay ? '' : `<span class="pill">${esc(state.me.name)}</span>`}${timer()}</div>`;
    let body;
    if (state.isDisplay) {
      body = `<div class="answers">
          <div class="card answer-text">${esc(m.answers[0])}</div><div class="vs">VS</div><div class="card answer-text">${esc(m.answers[1])}</div>
        </div><p class="center muted">Vote on your phones!</p>`;
    } else if (m.isAuthor) {
      body = `<div class="card dark center"><div class="big-emoji">🤞</div><p><b>This is your matchup!</b><br>Sit tight while everyone votes.</p></div>
        ${state.hasDisplay ? '' : `<div class="answers"><div class="card">${esc(m.answers[0])}</div><div class="vs">VS</div><div class="card">${esc(m.answers[1])}</div></div>`}`;
    } else {
      const voted = m.myVote != null;
      body = `<p class="center muted">${voted ? 'Vote locked in!' : 'Tap the funnier answer'}</p>
        <div class="answers">${m.answers
          .map((a, i) => `${i === 1 ? '<div class="vs">VS</div>' : ''}<button class="answer-btn ${m.myVote === i ? 'picked' : ''}" data-action="vote" data-choice="${i}" ${voted ? 'disabled' : ''}>${esc(a)}</button>`)
          .join('')}</div>`;
    }
    return {
      key: `vote-${state.round}-${m.index}-${m.myVote}-${m.isAuthor}-${state.hasDisplay}`,
      html: `${header}<div class="card"><p class="prompt">${esc(m.prompt)}</p></div>${body}<div data-region="waiting"></div>`,
      update() { region('waiting', waitingLine()); },
    };
  }

  function waitingLine() {
    // During a matchup only a count is shown: listing names would reveal the two authors.
    if (state.matchup) {
      const k = state.matchup.votesMissing;
      return k ? `<p class="center small muted">Waiting for ${k} more vote${k === 1 ? '' : 's'}…</p>` : '';
    }
    const w = state.players.filter((p) => p.waiting);
    return w.length ? `<p class="center small muted">Waiting on: ${w.map((p) => esc(p.name)).join(', ')}</p>` : '';
  }

  function finalVoteScreen() {
    const fv = state.finalVote;
    if (state.isDisplay) {
      return {
        key: `final-display-${fv.answers.length}`,
        html: `<div class="topbar"><span class="pill">Final Round · ${state.limits.finalVotes} votes each</span>${timer()}</div>
          <div class="card"><p class="prompt">${esc(fv.prompt)}</p></div>
          <div class="final-grid stack">${fv.answers.map((a) => `<div class="card"><p class="answer-text"><b>${esc(a.text)}</b></p></div>`).join('')}</div>
          <div data-region="waiting"></div>`,
        update() { region('waiting', waitingLine()); },
      };
    }
    const left = fv.votesLeft;
    const total = state.limits.finalVotes;
    const dots = Array.from({ length: total }, (_, i) => `<span class="dot ${i < total - left ? 'used' : ''}"></span>`).join('');
    return {
      key: `final-${JSON.stringify(fv)}`,
      html: `${topbar(timer())}
        <div class="card"><p class="prompt">${esc(fv.prompt)}</p></div>
        <div class="stack center"><p><b>${left ? `Spread your ${total} votes` : 'All votes cast!'}</b> <span class="muted small">(${left} left)</span></p><div class="dots">${dots}</div></div>
        <div class="stack">${fv.answers
          .map((a) => `<div class="card final-answer">
              <div class="text">${esc(a.text)}${a.mine ? '<div class="mine-tag">your answer</div>' : ''}</div>
              ${a.mine ? '' : `<div class="stepper">
                <button class="minus" data-action="fv" data-id="${a.id}" data-delta="-1" ${a.myVotes ? '' : 'disabled'} aria-label="Remove vote">−</button>
                <span class="n">${a.myVotes}</span>
                <button data-action="fv" data-id="${a.id}" data-delta="1" ${left ? '' : 'disabled'} aria-label="Add vote">+</button>
              </div>`}
            </div>`)
          .join('')}</div>
        <div data-region="waiting"></div>`,
      update() { region('waiting', waitingLine()); },
    };
  }

  // Authors stay anonymous unless their answer won.
  function authorTag(side) {
    if (side.author) return `<span class="author reveal-pop">✍️ ${esc(side.author)}</span>`;
    if (side.mine) return '<span class="muted">🤫 Yours (hidden)</span>';
    return '<span class="muted">🤫 Anonymous</span>';
  }

  function resultCard(side, maxVotes) {
    const pct = maxVotes ? Math.round((side.votes / maxVotes) * 100) : 0;
    return `<div class="card result ${side.won ? 'win' : ''}">
      ${side.sweep ? '<span class="badge">CLEAN SWEEP!</span>' : ''}
      <p class="answer-text">${side.answer ? esc(side.answer) : '<span class="noanswer">No answer</span>'}</p>
      <div class="bar"><div style="width:${pct}%"></div></div>
      <div class="meta">${authorTag(side)}<span class="muted">${side.votes} vote${side.votes === 1 ? '' : 's'}</span><span class="pts">+${fmt(side.points)}</span></div>
      ${side.voters && side.voters.length ? `<p class="voters">Voted by ${side.voters.map(esc).join(', ')}</p>` : ''}
    </div>`;
  }

  function revealScreen() {
    const r = state.result;
    const compact = !state.isDisplay && state.hasDisplay;
    if (r.final) {
      const max = Math.max(1, ...r.entries.map((e) => e.votes));
      const mine = r.entries.find((e) => e.mine);
      return {
        key: `reveal-final-${compact}`,
        html: `<div class="topbar"><span class="pill">Final Round results</span>${skipButton()}</div>
          <div class="card"><p class="prompt">${esc(r.prompt)}</p></div>
          ${compact
            ? `<div class="card dark center"><div class="big-emoji">📺</div><p>Results are on the big screen!</p>${mine ? `<p>You got <b>${mine.votes}</b> vote(s): <b>+${fmt(mine.points)}</b></p>` : ''}</div>`
            : `<div class="stack final-grid">${r.entries.map((e) => resultCard(e, max)).join('')}</div>`}`,
      };
    }
    const total = r.sides[0].votes + r.sides[1].votes;
    const note = r.nobody ? 'Nobody answered this one! 🦗' : r.forfeit != null ? "One player didn't answer — automatic win!" : '';
    const mine = r.sides.find((s) => s.mine);
    const body = compact
      ? `<div class="card dark center"><div class="big-emoji">📺</div><p>Check the big screen!</p>${mine ? `<p>Your answer got <b>${mine.votes}</b> vote(s): <b>+${fmt(mine.points)}</b>${mine.sweep ? ' 🧹 Clean Sweep!' : ''}</p>` : ''}</div>`
      : `<div class="answers">${r.sides.map((s) => resultCard(s, total)).join('<div class="vs">VS</div>')}</div>`;
    return {
      key: `reveal-${state.round}-${state.matchupInfo.index}-${compact}`,
      html: `<div class="topbar"><span class="pill">${roundLabel(state.round)} · ${state.matchupInfo.index + 1}/${state.matchupInfo.total}</span>${skipButton()}</div>
        <div class="card"><p class="prompt">${esc(r.prompt)}</p></div>
        ${note ? `<p class="center"><b>${note}</b></p>` : ''}
        ${body}`,
    };
  }

  function scoresScreen() {
    return {
      key: `scores-${state.round}`,
      html: `<div class="topbar"><span class="pill">After ${roundLabel(state.round)}</span>${skipButton()}</div>
        <h2 class="center">Scoreboard</h2>
        ${scoreList(state.scoreboard)}
        <p class="center muted">${state.round === 1 ? 'Round 2 is worth double!' : 'Final round coming up — triple points!'}</p>`,
    };
  }

  function gameoverScreen() {
    const w = state.winners;
    const vip = isVip();
    return {
      key: `gameover-${vip}`,
      html: `<div class="splash" style="flex:0;padding-top:16px">
          <div class="big-emoji">🏆</div>
          <h1>${w.map(esc).join(' & ')}</h1>
          <p>${w.length > 1 ? 'win together!' : 'wins Punchline Panic!'}</p>
        </div>
        ${scoreList(state.scoreboard)}
        ${state.isDisplay ? `<p class="center muted">${esc(vipName())} can start another game from their phone.</p>` : vip
          ? '<button class="btn pink" data-action="play-again">Play again (same players)</button><button class="link" data-action="leave">Leave room</button>'
          : `<p class="center muted">Waiting for ${esc(vipName())} to start another game…</p><button class="link" data-action="leave">Leave room</button>`}`,
    };
  }

  const SCREENS = { lobby: lobbyScreen, intro: introScreen, answer: answerScreen, vote: voteScreen, reveal: revealScreen, scores: scoresScreen, gameover: gameoverScreen };

  function region(name, html) {
    const el = $app.querySelector(`[data-region="${name}"]`);
    if (el && el.__html !== html) {
      el.innerHTML = html;
      el.__html = html;
    }
  }

  function render() {
    const screen = state ? (SCREENS[state.phase] || lobbyScreen)() : homeScreen();
    if (screen.key !== lastKey) {
      $app.innerHTML = screen.html;
      lastKey = screen.key;
      window.scrollTo(0, 0);
    }
    current = screen;
    if (screen.update) screen.update();
    tickTimers();
  }

  // ---------- input handling ----------
  async function onAction(action, el) {
    keepAwake();
    switch (action) {
      case 'create': {
        const form = el.closest('form');
        const name = form.elements.name.value.trim();
        if (!name) { form.elements.name.focus(); return toast('Pick a nickname first!'); }
        const res = await send('create', { name, playerCount: createCount });
        if (res.ok) saveSession({ code: res.code, token: res.token, name: res.name, display: false, playerCount: createCount });
        break;
      }
      case 'create-count': {
        // Update in place so the nickname being typed isn't wiped by a re-render.
        createCount = Math.min(MAX_COUNT, Math.max(MIN_COUNT, createCount + Number(el.dataset.delta)));
        const box = el.closest('[data-stepper]');
        box.outerHTML = countStepper(createCount, 'create-count');
        break;
      }
      case 'room-count':
        send('settings', { playerCount: state.settings.playerCount + Number(el.dataset.delta) });
        break;
      case 'home-display': homeMode = 'display'; render(); break;
      case 'home-player': homeMode = 'player'; render(); break;
      case 'display-create': {
        const res = await send('display', { create: true });
        if (res.ok) saveSession({ code: res.code, token: null, display: true });
        break;
      }
      case 'share': {
        const url = shareUrl(state.code);
        const text = `Join my Punchline Panic game! Room code: ${state.code}`;
        if (navigator.share) {
          try { await navigator.share({ title: 'Punchline Panic', text, url }); } catch { /* cancelled */ }
        } else {
          try { await navigator.clipboard.writeText(url); toast('Invite link copied!'); } catch { toast(url); }
        }
        break;
      }
      case 'leave':
        if (!confirm('Leave this room?')) return;
        await send('leave');
        saveSession({ code: null, token: null, display: false });
        resetToHome();
        break;
      case 'kick': {
        const p = state.players.find((x) => x.id === el.dataset.id);
        if (p && confirm(`Remove ${p.name} from the room?`)) send('kick', { playerId: p.id });
        break;
      }
      case 'family': send('settings', { familyFriendly: el.checked }); break;
      case 'remove-prompt': send('removePrompt', { id: el.dataset.id }); break;
      case 'start': el.disabled = true; await send('start'); el.disabled = false; break;
      case 'skip': send('skip'); break;
      case 'play-again': send('playAgain'); break;
      case 'vote': {
        for (const b of $app.querySelectorAll('[data-action="vote"]')) b.disabled = true;
        el.classList.add('picked');
        const res = await send('vote', { choice: Number(el.dataset.choice) });
        if (res.error) render();
        break;
      }
      case 'fv': send('finalVote', { answerId: el.dataset.id, delta: Number(el.dataset.delta) }); break;
      case 'reload': location.reload(); break;
      default:
    }
  }

  async function onForm(name, form) {
    keepAwake();
    if (name === 'join') {
      const nick = form.elements.name.value.trim();
      const code = form.elements.code.value.trim().toUpperCase();
      if (!nick) { form.elements.name.focus(); return toast('Pick a nickname first!'); }
      if (code.length !== 4) { form.elements.code.focus(); return toast('Enter the 4-letter room code.'); }
      const res = await send('join', { code, name: nick });
      if (res.ok) {
        saveSession({ code: res.code, token: res.token, name: res.name, display: false });
        if (res.rejoined) toast(`Welcome back, ${res.name}!`);
      }
    } else if (name === 'display-join') {
      const code = form.elements.code.value.trim().toUpperCase();
      const res = await send('display', { code });
      if (res.ok) saveSession({ code: res.code, token: null, display: true });
    } else if (name === 'add-prompt') {
      const text = form.elements.text.value.trim();
      if (!text) return;
      const res = await send('addPrompt', { text });
      if (res.ok) form.elements.text.value = '';
    } else if (name === 'answer') {
      const ta = form.elements.text;
      const text = ta.value.trim();
      const promptId = form.dataset.promptId;
      if (!text) return toast('Type something funny first!');
      const btn = form.querySelector('button');
      btn.disabled = true;
      const res = await send('answer', { promptId, text });
      if (res.ok) {
        delete drafts[promptId];
        store.set(DRAFT_KEY, drafts);
      } else {
        btn.disabled = false;
      }
    }
  }

  $app.addEventListener('click', (e) => {
    const el = e.target.closest('[data-action]');
    if (!el || el.tagName === 'INPUT') return;
    e.preventDefault();
    onAction(el.dataset.action, el);
  });
  $app.addEventListener('change', (e) => {
    const el = e.target.closest('input[data-action]');
    if (el) onAction(el.dataset.action, el);
  });
  $app.addEventListener('submit', (e) => {
    const form = e.target.closest('form[data-form]');
    if (!form) return;
    e.preventDefault();
    onForm(form.dataset.form, form);
  });
  $app.addEventListener('input', (e) => {
    if (e.target.id === 'answer-text') {
      const form = e.target.form;
      if (form && form.dataset.promptId) saveDraft(form.dataset.promptId, e.target.value);
      updateCounter();
    }
    if (e.target.classList.contains('code')) e.target.value = e.target.value.toUpperCase().replace(/[^A-Z]/g, '');
  });
  $app.addEventListener('keydown', (e) => {
    // Enter sends the answer (answers are one line anyway).
    if (e.target.id === 'answer-text' && e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      e.target.form.requestSubmit();
    }
  });
  // Keep the focused field visible above the on-screen keyboard.
  $app.addEventListener('focusin', (e) => {
    if (!/^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
    setTimeout(() => e.target.scrollIntoView({ block: 'center', behavior: 'smooth' }), 300);
  });

  // Big screen deep link: /?display=ABCD
  if (params.get('display')) saveSession({ code: params.get('display').toUpperCase(), token: null, display: true });
  render();
})();
