'use strict';

// End-to-end simulation: boots the real server and drives it with socket.io clients.
// Run with `npm test`.

const assert = require('assert/strict');
const { io: connect } = require('socket.io-client');
const { createServer } = require('../server/index');
const PROMPTS = require('../prompts.json');

const TIME_SCALE = 0.1; // 90s answer timer -> 9s, 20s vote -> 2s
let url;

class Bot {
  constructor(name) {
    this.name = name;
    this.state = null;
    this.events = [];
    this.waiters = [];
    this.token = null;
    this.code = null;
    this.ready = this.connect();
  }

  connect() {
    this.socket = connect(url, { transports: ['websocket'], forceNew: true, reconnection: false });
    this.socket.on('state', (s) => {
      this.state = s;
      this.history = this.history || [];
      this.history.push(s);
      this.flush();
    });
    this.socket.on('kicked', () => this.events.push('kicked'));
    this.socket.on('replaced', () => this.events.push('replaced'));
    return new Promise((res) => this.socket.on('connect', res));
  }

  flush() {
    this.waiters = this.waiters.filter((w) => {
      if (this.state && w.pred(this.state)) {
        clearTimeout(w.timer);
        w.resolve(this.state);
        return false;
      }
      return true;
    });
  }

  waitFor(pred, label = 'condition', ms = 15000) {
    if (this.state && pred(this.state)) return Promise.resolve(this.state);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve };
      w.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new Error(`${this.name}: timed out waiting for ${label}; phase=${this.state && this.state.phase}`));
      }, ms);
      this.waiters.push(w);
    });
  }

  emit(event, data = {}) {
    return new Promise((res) => this.socket.emit(event, data, res));
  }

  async create(playerCount) {
    const r = await this.emit('create', { name: this.name, playerCount });
    assert.ok(r.ok, JSON.stringify(r));
    this.token = r.token;
    this.code = r.code;
    return r;
  }

  async join(code) {
    const r = await this.emit('join', { code, name: this.name });
    if (r.ok) {
      this.token = r.token;
      this.code = r.code;
    }
    return r;
  }

  close() {
    this.socket.close();
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

async function makeRoom(n, opts = {}) {
  const bots = [];
  const host = new Bot('Host');
  await host.create(n);
  bots.push(host);
  for (let i = 1; i < n; i++) {
    const b = new Bot(`P${i}`);
    const r = await b.join(host.code.toLowerCase()); // codes are case-insensitive
    assert.ok(r.ok, JSON.stringify(r));
    bots.push(b);
  }
  await Promise.all(bots.map((b) => b.waitFor((s) => s.players.length === n, `${n} players`)));
  if (opts.familyFriendly) await host.emit('settings', { familyFriendly: true });
  return bots;
}

// Plays one full game. `behave(bot, round)` can return 'skip' to have a bot not answer.
async function playGame(bots, { behave = () => 'answer', display = null, onAnswer = null } = {}) {
  const host = bots[0];
  const n = bots.length;
  const scores = Object.fromEntries(bots.map((b) => [b.state.me.id, 0]));
  const seenPrompts = [];
  let r = await host.emit('start');
  assert.ok(r.ok, JSON.stringify(r));

  for (let round = 1; round <= 3; round++) {
    await Promise.all(bots.map((b) => b.waitFor((s) => s.round === round && s.phase === 'answer', `round ${round} answer`)));

    // --- answer phase invariants
    const counts = {};
    for (const b of bots) {
      const mine = b.state.myPrompts;
      assert.equal(mine.length, round < 3 ? 2 : 1, `${b.name} prompt count in round ${round}`);
      if (round < 3) assert.notEqual(mine[0].id, mine[1].id, 'two different prompts');
      for (const p of mine) {
        counts[p.id] = (counts[p.id] || 0) + 1;
        seenPrompts.push(p.text);
      }
    }
    if (round < 3) {
      assert.equal(Object.keys(counts).length, n, 'n prompts per round');
      for (const c of Object.values(counts)) assert.equal(c, 2, 'every prompt goes to exactly 2 players');
    } else {
      assert.equal(Object.values(counts)[0], n, 'final prompt goes to everyone');
    }
    if (display) {
      await display.waitFor((s) => s.phase === 'answer' && s.round === round, 'display answer');
      assert.equal(display.state.myPrompts, undefined, 'display sees no prompts');
      assert.equal(display.state.me, null);
    }
    if (onAnswer) await onAnswer(round);

    await Promise.all(
      bots.map(async (b) => {
        if (behave(b, round) === 'skip') return;
        const mine = b.state.myPrompts;
        for (const p of mine) {
          const text = `${b.name} r${round} ${'x'.repeat(100)}`; // over the 80 char limit on purpose
          const res = await b.emit('answer', { promptId: p.id, text });
          assert.ok(res.ok, `${b.name} answer: ${JSON.stringify(res)}`);
        }
        const dup = await b.emit('answer', { promptId: mine[0].id, text: 'again' });
        assert.ok(dup.error, 'double answer rejected');
      })
    );

    if (round < 3) {
      // --- matchups
      for (let m = 0; m < n; m++) {
        const state = await host.waitFor(
          (s) =>
            (s.phase === 'vote' && s.matchup.index === m) || (s.phase === 'reveal' && s.matchupInfo.index === m),
          `round ${round} matchup ${m}`,
          15000
        );
        if (state.phase === 'vote') {
          await Promise.all(bots.map((b) => b.waitFor((s) => s.phase === 'vote' && s.matchup.index === m, 'vote sync')));
          for (const a of host.state.matchup.answers) assert.ok(a.length <= 80, 'answers capped at 80 chars');
          // Anonymous voting: nothing in the view says who wrote what, not even who we're waiting on.
          for (const b of bots) {
            assert.deepEqual(Object.keys(b.state.matchup).sort(), ['answers', 'index', 'isAuthor', 'myVote', 'prompt', 'total', 'votesMissing']);
            assert.ok(b.state.players.every((p) => !p.waiting), 'waiting list hidden during matchups');
          }
          await Promise.all(
            bots.map(async (b) => {
              const choice = Math.random() < 0.7 ? 0 : 1;
              const { isAuthor } = b.state.matchup;
              const res = await b.emit('vote', { choice });
              if (isAuthor) assert.ok(res.error, 'authors cannot vote');
              else assert.ok(res.ok, JSON.stringify(res));
            })
          );
        }
        const rev = await host.waitFor((s) => s.phase === 'reveal' && s.matchupInfo.index === m, 'reveal');
        const { sides } = rev.result;
        const mult = round;
        const total = sides[0].votes + sides[1].votes;
        assert.ok(total <= n - 2, 'never more votes than eligible voters');
        sides.forEach((side, i) => {
          const sweep = total > 0 && side.votes === total;
          assert.equal(side.sweep, sweep, 'sweep flag');
          assert.equal(side.points, side.votes * 100 * mult + (sweep ? 250 * mult : 0), 'points formula');
          // Only the winning answer's author is revealed; a tie reveals nobody.
          assert.equal(side.won, rev.result.winner === i, 'won flag');
          assert.equal(side.author != null, side.won, 'author shown only for the winner');
          assert.equal(side.authorId, undefined, 'author ids never sent');
        });
        // Each player can find their own answer (and only theirs) via `mine`.
        let owners = 0;
        await Promise.all(
          bots.map(async (b) => {
            const s = await b.waitFor((x) => x.phase === 'reveal' && x.matchupInfo.index === m, 'reveal sync');
            const mineSides = s.result.sides.filter((x) => x.mine);
            assert.ok(mineSides.length <= 1);
            if (mineSides.length) {
              owners++;
              scores[s.me.id] += mineSides[0].points;
              if (mineSides[0].won) assert.equal(mineSides[0].author, s.me.name, 'winner named correctly');
            }
          })
        );
        assert.equal(owners, 2, 'both authors see their own answer');
        if (display) await display.waitFor((s) => s.phase === 'reveal' && s.matchupInfo.index === m, 'display reveal');
        await host.emit('skip');
      }
      const sb = await host.waitFor((s) => s.phase === 'scores' && s.round === round, 'scoreboard');
      for (const row of sb.scoreboard) assert.equal(row.score, scores[row.id], `score for ${row.name} after round ${round}`);
      await host.emit('skip');
    } else {
      // --- final vote
      const st = await host.waitFor((s) => s.phase === 'vote' || s.phase === 'reveal', 'final vote');
      if (st.phase === 'vote') {
        await Promise.all(bots.map((b) => b.waitFor((s) => s.phase === 'vote' && s.finalVote, 'final vote sync')));
        await Promise.all(
          bots.map(async (b) => {
            const fv = b.state.finalVote;
            const playerIds = new Set(b.state.players.map((p) => p.id));
            assert.ok(fv.answers.every((a) => !playerIds.has(a.id)), 'final answer ids are not player ids');
            const own = fv.answers.find((a) => a.mine);
            if (own) assert.ok((await b.emit('finalVote', { answerId: own.id, delta: 1 })).error, 'no self votes');
            const others = fv.answers.filter((a) => !a.mine);
            if (!others.length) return;
            // add a vote and take it back, then spend all 3
            const first = pick(others);
            assert.ok((await b.emit('finalVote', { answerId: first.id, delta: 1 })).ok);
            assert.ok((await b.emit('finalVote', { answerId: first.id, delta: -1 })).ok);
            for (let i = 0; i < 3; i++) {
              const res = await b.emit('finalVote', { answerId: pick(others).id, delta: 1 });
              if (b.state.phase !== 'vote') break;
              assert.ok(res.ok || res.error === 'Not voting right now.', JSON.stringify(res));
            }
          })
        );
      }
      const rev = await host.waitFor((s) => s.phase === 'reveal' && s.round === 3, 'final reveal');
      const total = rev.result.entries.reduce((s, e) => s + e.votes, 0);
      assert.ok(total <= n * 3, 'at most 3 votes each');
      const top = Math.max(0, ...rev.result.entries.map((e) => e.votes));
      for (const e of rev.result.entries) {
        assert.equal(e.points, e.votes * 300 + (e.sweep ? 750 : 0), 'final points formula');
        assert.equal(e.won, top > 0 && e.votes === top, 'final won flag');
        assert.equal(e.author != null, e.won, 'final: only winners are named');
        assert.equal(e.authorId, undefined, 'author ids never sent');
      }
      await Promise.all(
        bots.map(async (b) => {
          const s = await b.waitFor((x) => x.phase === 'reveal' && x.round === 3, 'final reveal sync');
          const mine = s.result.entries.filter((e) => e.mine);
          assert.equal(mine.length, 1, 'each player sees their own final answer');
          scores[s.me.id] += mine[0].points;
        })
      );
      await host.emit('skip');
    }
  }

  const over = await host.waitFor((s) => s.phase === 'gameover', 'game over');
  for (const row of over.scoreboard) assert.equal(row.score, scores[row.id], `final score for ${row.name}`);
  const top = Math.max(...Object.values(scores));
  assert.deepEqual(
    over.winners.sort(),
    over.scoreboard.filter((r) => r.score === top).map((r) => r.name).sort(),
    'winners'
  );
  return { over, seenPrompts };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('lobby rules: names, min players, VIP-only start, room codes', async () => {
  const host = new Bot('Ann');
  await host.ready;
  assert.ok((await host.emit('create', { name: 'Ann', playerCount: 11 })).error, 'more than 10 players rejected');
  assert.ok((await host.emit('create', { name: 'Ann', playerCount: 2 })).error, 'fewer than 3 players rejected');
  await host.create(10);
  assert.match(host.code, /^[A-Z]{4}$/);
  assert.equal(host.state.settings.playerCount, 10);
  const dupe = new Bot('ann');
  assert.ok((await dupe.join(host.code)).error, 'duplicate nickname rejected');
  const bad = new Bot('Zed');
  assert.ok((await bad.join('QQQQ')).error, 'unknown room rejected');
  const b = new Bot('Bo');
  await b.join(host.code);
  assert.ok((await host.emit('start')).error, 'cannot start with 2 players');
  const c = new Bot('Cy');
  await c.join(host.code);
  assert.ok((await b.emit('start')).error, 'non-VIP cannot start');
  await host.waitFor((s) => s.players.length === 3);
  assert.equal(host.state.me.vip, true);
  assert.ok((await host.emit('start')).error, 'cannot start until the chosen player count has joined');
  assert.ok((await b.emit('settings', { playerCount: 3 })).error, 'only VIP sets the player count');
  assert.ok((await host.emit('settings', { playerCount: 2 })).error, 'count below 3 rejected');
  // lower the count to 3: the room is now full and can start
  assert.ok((await host.emit('settings', { playerCount: 3 })).ok);
  const late = new Bot('Late');
  assert.match((await late.join(host.code)).error, /full/, 'room is full at the chosen count');
  late.close();
  // raise it back to 10, fill the room and check the 11th is refused
  assert.ok((await host.emit('settings', { playerCount: 10 })).ok);
  const extra = [];
  for (let i = 0; i < 7; i++) {
    const x = new Bot(`X${i}`);
    assert.ok((await x.join(host.code)).ok);
    extra.push(x);
  }
  const ninth = new Bot('Eleven');
  assert.ok((await ninth.join(host.code)).error, '11th player rejected');
  assert.ok((await host.emit('settings', { playerCount: 11 })).error, 'count above 10 rejected');
  // VIP kicks a player
  await host.waitFor((s) => s.players.length === 10);
  assert.ok((await host.emit('settings', { playerCount: 9 })).error, 'cannot lower count below players in the room');
  const victim = host.state.players.find((p) => p.name === 'X0');
  assert.ok((await host.emit('kick', { playerId: victim.id })).ok);
  await host.waitFor((s) => s.players.length === 9, 'kick');
  assert.ok(extra[0].events.includes('kicked') || (await sleep(100), extra[0].events.includes('kicked')));
  [host, dupe, bad, b, c, ninth, ...extra].forEach((x) => x.close());
});

test('full game with 3 players (minimum)', async () => {
  const bots = await makeRoom(3);
  await playGame(bots);
  bots.forEach((b) => b.close());
});

test('full game with 5 players + big screen display', async () => {
  const bots = await makeRoom(5);
  const display = new Bot('TV');
  await display.ready;
  const r = await display.emit('display', { code: bots[0].code });
  assert.ok(r.ok);
  await bots[0].waitFor((s) => s.hasDisplay, 'hasDisplay');
  assert.equal(bots[0].state.players.length, 5, 'display is not a player');
  await playGame(bots, { display });
  [...bots, display].forEach((b) => b.close());
});

test('full game with 10 players (maximum), family-friendly filter + custom prompts', async () => {
  const bots = await makeRoom(10, { familyFriendly: true });
  const host = bots[0];
  const customs = ['Custom one: the best sandwich ___', 'Custom two: a pirate’s favorite app', 'Custom three: ___ for breakfast'];
  for (const text of customs) assert.ok((await host.emit('addPrompt', { text })).ok);
  assert.ok((await host.emit('addPrompt', { text: customs[0] })).error, 'duplicate custom prompt rejected');
  assert.ok((await bots[1].emit('addPrompt', { text: 'not vip' })).error, 'only VIP adds prompts');
  await host.waitFor((s) => s.customPrompts && s.customPrompts.length === 3);
  const { seenPrompts } = await playGame(bots);
  const family = new Set(PROMPTS.filter((p) => p.family).map((p) => p.text));
  for (const c of customs) assert.ok(seenPrompts.includes(c), `custom prompt used: ${c}`);
  for (const t of seenPrompts) assert.ok(family.has(t) || customs.includes(t), `non-family prompt leaked: ${t}`);
  bots.forEach((b) => b.close());
});

test('missing answers: timeout, forfeits and "nobody answered"', async () => {
  const bots = await makeRoom(4);
  // P1 never answers in rounds 1-2; P3 never answers anything.
  await playGame(bots, { behave: (b, round) => (b.name === 'P3' || (b.name === 'P1' && round < 3) ? 'skip' : 'answer') });
  const reveals = bots[0].history.filter((s) => s.phase === 'reveal' && !s.result.final);
  assert.ok(reveals.some((s) => s.result.forfeit != null), 'saw a forfeit');
  for (const s of reveals) {
    if (s.result.forfeit != null) {
      const w = s.result.sides[1 - s.result.forfeit];
      assert.equal(w.votes, 2, 'forfeit winner gets all eligible votes');
      assert.ok(w.sweep);
    }
  }
  bots.forEach((b) => b.close());
});

test('reconnect: refresh mid-game keeps nickname, score and prompts; play again', async () => {
  const bots = await makeRoom(4);
  const victim = bots[2];
  let firstRound = true;
  await playGame(bots, {
    onAnswer: async (round) => {
      if (!firstRound || round !== 2) return;
      firstRound = false;
      const before = victim.state;
      const promptIds = before.myPrompts.map((p) => p.id).sort();
      victim.close(); // phone locked
      await bots[0].waitFor((s) => s.players.find((p) => p.id === before.me.id && !p.connected), 'sees disconnect');
      await victim.connect(); // came back with the same token from localStorage
      const res = await victim.emit('resume', { code: victim.code, token: victim.token });
      assert.ok(res.ok, JSON.stringify(res));
      const after = await victim.waitFor((s) => s.phase === 'answer' && s.me, 'resume state');
      assert.equal(after.me.id, before.me.id);
      assert.equal(after.me.name, before.me.name);
      assert.equal(after.me.score, before.me.score);
      assert.deepEqual(after.myPrompts.map((p) => p.id).sort(), promptIds);
      assert.ok((await victim.emit('resume', { code: victim.code, token: 'nope' })).error, 'bad token rejected');
      // re-claiming by nickname is refused while connected
      const thief = new Bot(victim.name);
      assert.ok((await thief.join(victim.code)).error, 'cannot steal a connected nickname');
      thief.close();
    },
  });

  // reclaim by nickname after losing localStorage
  const lostName = bots[1].name;
  bots[1].close();
  await bots[0].waitFor((s) => s.players.find((p) => p.name === lostName && !p.connected));
  const fresh = new Bot(lostName);
  const r = await fresh.join(bots[0].code);
  assert.ok(r.ok && r.rejoined, 'reclaimed by nickname');
  bots[1] = fresh;

  // play again keeps the same players and resets scores
  assert.ok((await bots[1].emit('playAgain')).error, 'only VIP can restart');
  assert.ok((await bots[0].emit('playAgain')).ok);
  const lobby = await bots[0].waitFor((s) => s.phase === 'lobby');
  assert.equal(lobby.players.length, 4);
  assert.ok(lobby.players.every((p) => p.score === 0));
  await Promise.all(bots.map((b) => b.waitFor((s) => s.phase === 'lobby')));
  await playGame(bots);
  bots.forEach((b) => b.close());
});

test('VIP crown moves when VIP drops out', async () => {
  const bots = await makeRoom(3);
  const vipId = bots[0].state.me.id;
  bots[0].close();
  const s = await bots[1].waitFor((s) => s.vipId !== vipId, 'VIP transfer', 5000);
  assert.ok(s.players.find((p) => p.id === s.vipId).connected);
  bots.slice(1).forEach((b) => b.close());
});

test('a player who leaves mid-vote does not stall the game', async () => {
  const bots = await makeRoom(4);
  await bots[0].emit('start');
  await Promise.all(bots.map((b) => b.waitFor((s) => s.phase === 'answer')));
  // Everyone answers except the leaver, who just vanishes.
  const leaver = bots[3];
  leaver.close();
  await Promise.all(
    bots.slice(0, 3).map(async (b) => {
      for (const p of b.state.myPrompts) await b.emit('answer', { promptId: p.id, text: 'lol' });
    })
  );
  // No one votes; timers must carry us through to the scoreboard.
  await bots[0].waitFor((s) => s.phase === 'scores', 'scoreboard via timers', 30000);
  bots.forEach((b) => b.close());
});

(async () => {
  const { server } = createServer({ timeScale: TIME_SCALE });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
  let failed = 0;
  for (const t of tests) {
    const start = Date.now();
    try {
      await t.fn();
      console.log(`  ✓ ${t.name} (${Date.now() - start}ms)`);
    } catch (err) {
      failed++;
      console.log(`  ✗ ${t.name}\n    ${err.stack.split('\n').slice(0, 4).join('\n    ')}`);
    }
  }
  console.log(failed ? `\n${failed} test(s) failed` : `\nAll ${tests.length} tests passed`);
  process.exit(failed ? 1 : 0);
})();
