'use strict';

const crypto = require('crypto');
const PROMPT_PACK = require('../prompts.json');

const MIN_PLAYERS = 3;
const MAX_PLAYERS = 10;
const DEFAULT_PLAYER_COUNT = 4;
const MAX_ANSWER = 80;
const MAX_NAME = 12;
const MAX_CUSTOM_PROMPT = 120;
const MAX_CUSTOM_PROMPTS = 50;
const POINTS_PER_VOTE = 100;
const SWEEP_BONUS = 250;
const FINAL_VOTES = 3;
const ROUND_MULTIPLIER = { 1: 1, 2: 2, 3: 3 };

// Base durations in seconds. Scaled by `timeScale` (tests run the game fast).
const DURATIONS = {
  intro: 4,
  answer: 90,
  vote: 20,
  finalVote: 30,
  reveal: 7,
  revealSkipped: 4,
  finalReveal: 12,
  scores: 8,
  // How long a disconnected player can hold up the phase before we stop waiting.
  absentGrace: 20,
  // How long a disconnected VIP keeps their crown before it moves on.
  vipGrace: 15,
  // Lobby players who stay disconnected this long are removed.
  lobbyGrace: 90,
  // Rooms with nobody connected for this long are deleted.
  roomIdle: 30 * 60,
};

const CODE_LETTERS = 'BCDFGHJKLMNPQRSTVWXZ'; // no vowels: avoids accidental words

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function randomId(bytes = 6) {
  return crypto.randomBytes(bytes).toString('hex');
}

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

class Room {
  constructor(manager, code) {
    this.manager = manager;
    this.code = code;
    this.players = []; // { id, token, name, socketId, connected, disconnectedAt, score }
    this.displays = new Set(); // socket ids of big-screen displays
    this.vipId = null;
    // playerCount: how many players the VIP said are playing; the room fills up to it.
    this.settings = { familyFriendly: false, playerCount: DEFAULT_PLAYER_COUNT };
    this.customPrompts = [];
    this.usedPrompts = new Set();
    this.lastActive = Date.now();
    this.resetGame();
  }

  resetGame() {
    this.phase = 'lobby';
    this.round = 0;
    this.deadline = null;
    this.phaseStarted = Date.now();
    this.prompts = []; // { id, text, authors: [playerId], answers: { playerId: text } }
    this.matchups = []; // prompt ids, in voting order (rounds 1-2)
    this.matchIndex = -1;
    this.votes = new Map(); // rounds 1-2: voterId -> 0|1. final: voterId -> { authorId: count }
    this.result = null;
    this.lastRoundScores = null;
    // Secret per game, so final-round answer ids can't be traced back to player ids.
    this.salt = randomId(8);
  }

  get t() {
    return this.manager.timeScale;
  }

  // ---------- membership ----------

  player(id) {
    return this.players.find((p) => p.id === id) || null;
  }

  playerByToken(token) {
    return this.players.find((p) => p.token === token) || null;
  }

  connectedPlayers() {
    return this.players.filter((p) => p.connected);
  }

  isNameTaken(name, exceptId) {
    const n = name.toLowerCase();
    return this.players.some((p) => p.id !== exceptId && p.name.toLowerCase() === n);
  }

  addPlayer(name, socketId) {
    const p = {
      id: randomId(4),
      token: randomId(16),
      name,
      socketId,
      connected: true,
      disconnectedAt: null,
      score: 0,
    };
    this.players.push(p);
    if (!this.vipId) this.vipId = p.id;
    return p;
  }

  attach(player, socketId) {
    player.socketId = socketId;
    player.connected = true;
    player.disconnectedAt = null;
  }

  detachSocket(socketId) {
    if (this.displays.delete(socketId)) return true;
    const p = this.players.find((x) => x.socketId === socketId);
    if (!p) return false;
    p.connected = false;
    p.socketId = null;
    p.disconnectedAt = Date.now();
    return true;
  }

  removePlayer(id) {
    this.players = this.players.filter((p) => p.id !== id);
    if (this.vipId === id) this.vipId = null;
    this.ensureVip(true);
  }

  ensureVip(force = false) {
    const vip = this.player(this.vipId);
    const vipGone =
      !vip ||
      (!vip.connected && (force || Date.now() - vip.disconnectedAt > DURATIONS.vipGrace * 1000 * this.t));
    if (!vipGone) return false;
    const next = this.players.find((p) => p.connected) || (vip ? null : this.players[0]);
    if (next && next.id !== this.vipId) {
      this.vipId = next.id;
      return true;
    }
    return false;
  }

  // ---------- lobby actions ----------

  setPlayerCount(value) {
    if (this.phase !== 'lobby') return 'Settings are locked once the game starts.';
    const n = Number(value);
    if (!Number.isInteger(n) || n < MIN_PLAYERS || n > MAX_PLAYERS) {
      return `Pick between ${MIN_PLAYERS} and ${MAX_PLAYERS} players.`;
    }
    if (n < this.players.length) return `${this.players.length} players are already in. Remove someone first.`;
    this.settings.playerCount = n;
    return null;
  }

  isFull() {
    return this.players.length >= this.settings.playerCount;
  }

  setFamilyFriendly(on) {
    if (this.phase !== 'lobby') return false;
    this.settings.familyFriendly = !!on;
    return true;
  }

  addCustomPrompt(text) {
    if (this.phase !== 'lobby') return 'The game already started.';
    const clean = cleanText(text, MAX_CUSTOM_PROMPT);
    if (clean.length < 3) return 'That prompt is too short.';
    if (this.customPrompts.length >= MAX_CUSTOM_PROMPTS) return 'That is plenty of custom prompts!';
    if (this.customPrompts.some((p) => p.text.toLowerCase() === clean.toLowerCase())) {
      return 'You already added that one.';
    }
    this.customPrompts.push({ id: randomId(4), text: clean, used: false });
    return null;
  }

  removeCustomPrompt(id) {
    if (this.phase !== 'lobby') return false;
    const before = this.customPrompts.length;
    this.customPrompts = this.customPrompts.filter((p) => p.id !== id);
    return this.customPrompts.length !== before;
  }

  // ---------- game flow ----------

  start() {
    if (this.phase !== 'lobby' && this.phase !== 'gameover') return 'Game already in progress.';
    const n = this.players.length;
    if (n < MIN_PLAYERS) return `Need at least ${MIN_PLAYERS} players.`;
    if (n > MAX_PLAYERS) return `At most ${MAX_PLAYERS} players.`;
    if (n < this.settings.playerCount) {
      const missing = this.settings.playerCount - n;
      return `Waiting for ${missing} more player${missing === 1 ? '' : 's'}. Lower the player count to start without them.`;
    }
    this.resetGame();
    for (const p of this.players) p.score = 0;
    this.startIntro(1);
    return null;
  }

  backToLobby() {
    // Unused custom prompts stay; used ones are cleared so the list reflects what's left.
    this.customPrompts = this.customPrompts.filter((p) => !p.used);
    this.resetGame();
    for (const p of this.players) p.score = 0;
  }

  setPhase(phase, seconds) {
    this.phase = phase;
    this.phaseStarted = Date.now();
    this.deadline = seconds == null ? null : Date.now() + seconds * 1000 * this.t;
  }

  startIntro(round) {
    this.round = round;
    this.prompts = [];
    this.matchups = [];
    this.matchIndex = -1;
    this.votes = new Map();
    this.result = null;
    this.setPhase('intro', DURATIONS.intro);
  }

  drawPrompts(count) {
    const custom = shuffle(this.customPrompts.filter((p) => !p.used));
    const packFilter = (p) => (!this.settings.familyFriendly || p.family) && !this.usedPrompts.has(p.text);
    let pack = PROMPT_PACK.filter(packFilter);
    if (pack.length + custom.length < count) {
      // Ran out: allow repeats again.
      this.usedPrompts.clear();
      pack = PROMPT_PACK.filter(packFilter);
    }
    pack = shuffle(pack);
    const picked = [];
    while (picked.length < count && custom.length) {
      const c = custom.shift();
      c.used = true;
      picked.push(c.text);
    }
    while (picked.length < count && pack.length) {
      const p = pack.shift();
      this.usedPrompts.add(p.text);
      picked.push(p.text);
    }
    return picked;
  }

  startAnswering() {
    const ids = shuffle(this.players.map((p) => p.id));
    if (this.round < 3) {
      // n prompts for n players; prompt i goes to players i and i+1 (mod n).
      // Every player gets exactly 2 prompts, every prompt exactly 2 players.
      const texts = this.drawPrompts(ids.length);
      this.prompts = texts.map((text, i) => ({
        id: randomId(4),
        text,
        authors: [ids[i], ids[(i + 1) % ids.length]],
        answers: {},
      }));
    } else {
      const [text] = this.drawPrompts(1);
      this.prompts = [{ id: randomId(4), text, authors: ids, answers: {} }];
    }
    this.setPhase('answer', DURATIONS.answer);
  }

  promptsFor(playerId) {
    // Stable but per-player order so the two authors of a prompt don't see it in the same slot.
    const mine = this.prompts.filter((p) => p.authors.includes(playerId));
    return mine.sort((a, b) => (a.id + playerId < b.id + playerId ? -1 : 1));
  }

  submitAnswer(playerId, promptId, text) {
    if (this.phase !== 'answer') return 'Too late!';
    const prompt = this.prompts.find((p) => p.id === promptId);
    if (!prompt || !prompt.authors.includes(playerId)) return 'That prompt is not yours.';
    if (prompt.answers[playerId] != null) return 'Already answered.';
    const clean = cleanText(text, MAX_ANSWER);
    if (!clean) return 'Type something first!';
    prompt.answers[playerId] = clean;
    return null;
  }

  hasFinishedAnswering(playerId) {
    return this.prompts.every((p) => !p.authors.includes(playerId) || p.answers[playerId] != null);
  }

  finishAnswering() {
    if (this.round < 3) {
      this.matchups = shuffle(this.prompts.map((p) => p.id));
      this.matchIndex = -1;
      this.nextMatchup();
    } else {
      this.votes = new Map();
      const votable = this.finalVotableAnswers();
      if (votable.length < 2) {
        this.revealFinal();
      } else {
        this.setPhase('vote', DURATIONS.finalVote);
      }
    }
  }

  currentPrompt() {
    if (this.round < 3) return this.prompts.find((p) => p.id === this.matchups[this.matchIndex]) || null;
    return this.prompts[0] || null;
  }

  nextMatchup() {
    this.matchIndex += 1;
    this.votes = new Map();
    this.result = null;
    const prompt = this.currentPrompt();
    if (!prompt) {
      this.startScores();
      return;
    }
    const [a, b] = prompt.authors.map((id) => prompt.answers[id]);
    if (!a || !b) {
      this.revealMatchup();
    } else {
      this.setPhase('vote', DURATIONS.vote);
    }
  }

  eligibleVoters(prompt) {
    return this.players.filter((p) => !prompt.authors.includes(p.id));
  }

  castVote(voterId, choice) {
    if (this.phase !== 'vote' || this.round >= 3) return 'Not voting right now.';
    const prompt = this.currentPrompt();
    if (prompt.authors.includes(voterId)) return "You can't vote on your own matchup!";
    if (!this.player(voterId)) return 'Unknown player.';
    if (choice !== 0 && choice !== 1) return 'Invalid vote.';
    if (this.votes.has(voterId)) return 'Already voted.';
    this.votes.set(voterId, choice);
    return null;
  }

  revealMatchup() {
    const prompt = this.currentPrompt();
    const mult = ROUND_MULTIPLIER[this.round];
    const answers = prompt.authors.map((id) => prompt.answers[id] || '');
    const voters = this.eligibleVoters(prompt);
    const counts = [0, 0];
    const voterNames = [[], []];
    let forfeit = null;
    if (answers[0] && answers[1]) {
      for (const [voterId, choice] of this.votes) {
        counts[choice] += 1;
        const v = this.player(voterId);
        if (v) voterNames[choice].push(v.name);
      }
    } else if (answers[0] || answers[1]) {
      // One side didn't answer: the other side gets every possible vote.
      forfeit = answers[0] ? 1 : 0;
      const winner = 1 - forfeit;
      counts[winner] = voters.length;
    }
    const total = counts[0] + counts[1];
    const sides = prompt.authors.map((id, i) => {
      const author = this.player(id);
      const sweep = total > 0 && counts[i] === total;
      const points = counts[i] * POINTS_PER_VOTE * mult + (sweep ? SWEEP_BONUS * mult : 0);
      if (author) author.score += points;
      return {
        authorId: id,
        author: author ? author.name : '???',
        answer: answers[i] || null,
        votes: counts[i],
        voters: voterNames[i],
        points,
        sweep,
      };
    });
    this.result = {
      prompt: prompt.text,
      sides,
      forfeit,
      nobody: !answers[0] && !answers[1],
      winner: counts[0] === counts[1] ? null : counts[0] > counts[1] ? 0 : 1,
    };
    const skippedVote = !answers[0] || !answers[1];
    this.setPhase('reveal', skippedVote ? DURATIONS.revealSkipped : DURATIONS.reveal);
  }

  // ----- final round -----

  finalVotableAnswers() {
    const prompt = this.prompts[0];
    return prompt.authors.filter((id) => prompt.answers[id]);
  }

  finalVotesUsed(voterId) {
    const v = this.votes.get(voterId);
    return v ? Object.values(v).reduce((s, n) => s + n, 0) : 0;
  }

  finalVotesAllowed(voterId) {
    // If there's nothing you're allowed to vote for, you have no votes.
    const others = this.finalVotableAnswers().filter((id) => id !== voterId);
    return others.length ? FINAL_VOTES : 0;
  }

  // Anonymous id for a final-round answer: voters see this, never the author's player id.
  finalAnswerKey(authorId) {
    return crypto.createHash('sha256').update(this.salt + this.prompts[0].id + authorId).digest('hex').slice(0, 12);
  }

  castFinalVote(voterId, answerKey, delta) {
    if (this.phase !== 'vote' || this.round !== 3) return 'Not voting right now.';
    if (!this.player(voterId)) return 'Unknown player.';
    const authorId = this.finalVotableAnswers().find((id) => this.finalAnswerKey(id) === answerKey);
    if (!authorId) return 'Invalid answer.';
    if (authorId === voterId) return "You can't vote for yourself!";
    const alloc = this.votes.get(voterId) || {};
    const current = alloc[authorId] || 0;
    if (delta > 0) {
      if (this.finalVotesUsed(voterId) >= FINAL_VOTES) return 'No votes left.';
      alloc[authorId] = current + 1;
    } else {
      if (current <= 0) return null;
      alloc[authorId] = current - 1;
      if (!alloc[authorId]) delete alloc[authorId];
    }
    this.votes.set(voterId, alloc);
    return null;
  }

  revealFinal() {
    const prompt = this.prompts[0];
    const mult = ROUND_MULTIPLIER[3];
    const counts = {};
    const voterNames = {};
    for (const id of prompt.authors) {
      counts[id] = 0;
      voterNames[id] = [];
    }
    for (const [voterId, alloc] of this.votes) {
      const v = this.player(voterId);
      for (const [authorId, n] of Object.entries(alloc)) {
        if (counts[authorId] == null || !n) continue;
        counts[authorId] += n;
        if (v) voterNames[authorId].push(n > 1 ? `${v.name} ×${n}` : v.name);
      }
    }
    const total = Object.values(counts).reduce((s, n) => s + n, 0);
    const votable = this.finalVotableAnswers().length;
    const entries = prompt.authors.map((id) => {
      const author = this.player(id);
      const sweep = votable > 1 && total > 0 && counts[id] === total;
      const points = counts[id] * POINTS_PER_VOTE * mult + (sweep ? SWEEP_BONUS * mult : 0);
      if (author) author.score += points;
      return {
        authorId: id,
        author: author ? author.name : '???',
        answer: prompt.answers[id] || null,
        votes: counts[id],
        voters: voterNames[id],
        points,
        sweep,
      };
    });
    entries.sort((a, b) => b.votes - a.votes || (b.answer ? 1 : 0) - (a.answer ? 1 : 0));
    this.result = { prompt: prompt.text, entries, final: true };
    this.setPhase('reveal', DURATIONS.finalReveal);
  }

  startScores() {
    this.setPhase('scores', DURATIONS.scores);
  }

  // Players who still need to act in the current phase.
  pendingPlayers() {
    if (this.phase === 'answer') return this.players.filter((p) => !this.hasFinishedAnswering(p.id));
    if (this.phase === 'vote') {
      if (this.round < 3) {
        return this.eligibleVoters(this.currentPrompt()).filter((p) => !this.votes.has(p.id));
      }
      return this.players.filter((p) => this.finalVotesUsed(p.id) < this.finalVotesAllowed(p.id));
    }
    return [];
  }

  // Advance as soon as nobody we're waiting on is still around.
  everyoneDone() {
    const graceMs = DURATIONS.absentGrace * 1000 * this.t;
    const now = Date.now();
    return this.pendingPlayers().every((p) => !p.connected && now - p.disconnectedAt > graceMs);
  }

  advance() {
    switch (this.phase) {
      case 'intro':
        this.startAnswering();
        break;
      case 'answer':
        this.finishAnswering();
        break;
      case 'vote':
        if (this.round < 3) this.revealMatchup();
        else this.revealFinal();
        break;
      case 'reveal':
        if (this.round < 3) this.nextMatchup();
        else this.setPhase('gameover', null);
        break;
      case 'scores':
        this.startIntro(this.round + 1);
        break;
      default:
        return false;
    }
    return true;
  }

  // VIP can skip the "watching" screens to keep things moving.
  skip() {
    if (['intro', 'reveal', 'scores'].includes(this.phase)) return this.advance();
    return false;
  }

  tick(now) {
    let changed = false;
    if (this.ensureVip()) changed = true;
    if (this.phase === 'lobby') {
      const limit = DURATIONS.lobbyGrace * 1000 * this.t;
      const stale = this.players.filter((p) => !p.connected && now - p.disconnectedAt > limit);
      for (const p of stale) {
        this.removePlayer(p.id);
        changed = true;
      }
      return changed;
    }
    if (this.deadline && now >= this.deadline) return this.advance() || changed;
    if ((this.phase === 'answer' || this.phase === 'vote') && this.everyoneDone()) return this.advance() || changed;
    return changed;
  }

  // ---------- views ----------

  scoreboard() {
    return this.players
      .map((p) => ({ id: p.id, name: p.name, score: p.score, connected: p.connected }))
      .sort((a, b) => b.score - a.score);
  }

  // Results as players see them: only a winning answer's author is named; everyone else stays
  // anonymous. `mine` lets each player find their own answer without exposing anyone else's.
  publicResult(viewerId) {
    const r = this.result;
    const reveal = (side, won) => ({
      answer: side.answer,
      votes: side.votes,
      voters: side.voters,
      points: side.points,
      sweep: side.sweep,
      won,
      mine: side.authorId === viewerId,
      author: won ? side.author : null,
    });
    if (r.final) {
      const top = Math.max(0, ...r.entries.map((e) => e.votes));
      return { ...r, entries: r.entries.map((e) => reveal(e, top > 0 && e.votes === top)) };
    }
    return { ...r, sides: r.sides.map((side, i) => reveal(side, r.winner === i)) };
  }

  view(viewerId, isDisplay = false) {
    const me = viewerId ? this.player(viewerId) : null;
    const pending = new Set(this.pendingPlayers().map((p) => p.id));
    // While a matchup is being voted on, who we're waiting for would give away the two authors
    // (they're the only ones not voting), so only the number of missing votes is shared.
    const hideWaiting = this.phase === 'vote' && this.round < 3;
    const v = {
      code: this.code,
      phase: this.phase,
      round: this.round,
      multiplier: ROUND_MULTIPLIER[this.round] || 1,
      deadline: this.deadline,
      now: Date.now(),
      isDisplay,
      hasDisplay: this.displays.size > 0,
      vipId: this.vipId,
      settings: { ...this.settings },
      limits: { minPlayers: MIN_PLAYERS, maxPlayers: MAX_PLAYERS, maxAnswer: MAX_ANSWER, finalVotes: FINAL_VOTES },
      players: this.players.map((p) => ({
        id: p.id,
        name: p.name,
        score: p.score,
        connected: p.connected,
        vip: p.id === this.vipId,
        waiting: !hideWaiting && pending.has(p.id),
      })),
      me: me ? { id: me.id, name: me.name, score: me.score, vip: me.id === this.vipId } : null,
      customPromptCount: this.customPrompts.filter((p) => !p.used).length,
    };

    if (me && me.id === this.vipId && this.phase === 'lobby') {
      v.customPrompts = this.customPrompts.filter((p) => !p.used).map((p) => ({ id: p.id, text: p.text }));
    }

    if (this.phase === 'answer' && me) {
      v.myPrompts = this.promptsFor(me.id).map((p) => ({
        id: p.id,
        text: p.text,
        answer: p.answers[me.id] ?? null,
      }));
    }

    if (this.phase === 'vote') {
      const prompt = this.currentPrompt();
      if (this.round < 3) {
        v.matchup = {
          index: this.matchIndex,
          total: this.matchups.length,
          prompt: prompt.text,
          answers: prompt.authors.map((id) => prompt.answers[id]),
          isAuthor: !!me && prompt.authors.includes(me.id),
          myVote: me && this.votes.has(me.id) ? this.votes.get(me.id) : null,
          votesMissing: pending.size,
        };
      } else {
        const alloc = (me && this.votes.get(me.id)) || {};
        v.finalVote = {
          prompt: prompt.text,
          votesLeft: me ? this.finalVotesAllowed(me.id) - this.finalVotesUsed(me.id) : 0,
          // Anonymous ids, sorted so the order is stable but says nothing about who wrote what.
          answers: this.finalVotableAnswers()
            .map((id) => ({
              id: this.finalAnswerKey(id),
              text: prompt.answers[id],
              mine: !!me && id === me.id,
              myVotes: alloc[id] || 0,
            }))
            .sort((a, b) => (a.id < b.id ? -1 : 1)),
        };
      }
    }

    if (this.phase === 'reveal' && this.result) {
      v.result = this.publicResult(me ? me.id : null);
      if (this.round < 3) v.matchupInfo = { index: this.matchIndex, total: this.matchups.length };
    }

    if (this.phase === 'scores' || this.phase === 'gameover') {
      v.scoreboard = this.scoreboard();
      if (this.phase === 'gameover') {
        const top = v.scoreboard.length ? v.scoreboard[0].score : 0;
        v.winners = v.scoreboard.filter((p) => p.score === top).map((p) => p.name);
      }
    }
    return v;
  }
}

class GameManager {
  constructor({ timeScale = 1 } = {}) {
    this.timeScale = timeScale;
    this.rooms = new Map();
  }

  newCode() {
    for (let i = 0; i < 1000; i++) {
      let code = '';
      for (let j = 0; j < 4; j++) code += CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)];
      if (!this.rooms.has(code)) return code;
    }
    throw new Error('Could not allocate a room code');
  }

  createRoom() {
    const room = new Room(this, this.newCode());
    this.rooms.set(room.code, room);
    return room;
  }

  getRoom(code) {
    if (typeof code !== 'string') return null;
    return this.rooms.get(code.trim().toUpperCase()) || null;
  }

  // Returns rooms whose state changed.
  tick(now = Date.now()) {
    const changed = [];
    for (const room of this.rooms.values()) {
      const anyone = room.players.some((p) => p.connected) || room.displays.size > 0;
      if (anyone) room.lastActive = now;
      else if (now - room.lastActive > DURATIONS.roomIdle * 1000) {
        this.rooms.delete(room.code);
        continue;
      }
      if (room.tick(now)) changed.push(room);
    }
    return changed;
  }
}

module.exports = { GameManager, Room, cleanText, MAX_NAME, MAX_ANSWER, MIN_PLAYERS, MAX_PLAYERS, DURATIONS };
