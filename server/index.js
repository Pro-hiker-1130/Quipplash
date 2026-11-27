'use strict';

const path = require('path');
const os = require('os');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const { GameManager, cleanText, MAX_NAME } = require('./game');

function createServer({ timeScale = Number(process.env.TIME_SCALE) || 1 } = {}) {
  const app = express();
  const server = http.createServer(app);
  const io = new Server(server, {
    // Phones lock and drop connections constantly; be generous before declaring them gone.
    pingInterval: 10000,
    pingTimeout: 20000,
  });
  const games = new GameManager({ timeScale });

  app.disable('x-powered-by');
  app.get('/healthz', (req, res) => res.json({ ok: true, rooms: games.rooms.size }));
  app.get('/api/info', (req, res) => res.json({ lan: lanAddresses() }));
  app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));

  function sendState(room) {
    for (const p of room.players) {
      if (p.connected && p.socketId) io.to(p.socketId).emit('state', room.view(p.id));
    }
    if (room.displays.size) {
      const view = room.view(null, true);
      for (const id of room.displays) io.to(id).emit('state', view);
    }
  }

  function leaveCurrent(socket) {
    const { code } = socket.data;
    socket.data = {};
    const room = code && games.getRoom(code);
    if (room && room.detachSocket(socket.id)) sendState(room);
  }

  function bindPlayer(socket, room, player) {
    if (player.socketId && player.socketId !== socket.id) {
      // Same player opened another tab/device: the old one is retired.
      const old = io.sockets.sockets.get(player.socketId);
      if (old) {
        old.data = {};
        old.emit('replaced');
      }
    }
    room.attach(player, socket.id);
    socket.data = { code: room.code, playerId: player.id };
  }

  const ack = (cb, payload) => typeof cb === 'function' && cb(payload);

  io.on('connection', (socket) => {
    socket.data = {};

    const ctx = () => {
      const room = games.getRoom(socket.data.code);
      const player = room && socket.data.playerId ? room.player(socket.data.playerId) : null;
      return { room, player };
    };

    // Wraps a player action: runs it, reports errors, rebroadcasts state.
    const action = (fn, { vipOnly = false } = {}) => (data, cb) => {
      if (typeof data === 'function') [data, cb] = [{}, data];
      const { room, player } = ctx();
      if (!room || !player) return ack(cb, { error: 'You are not in a room.' });
      if (vipOnly && room.vipId !== player.id) return ack(cb, { error: 'Only the VIP can do that.' });
      const error = fn(room, player, data || {});
      if (typeof error === 'string') return ack(cb, { error });
      sendState(room);
      ack(cb, { ok: true });
    };

    const validName = (raw) => {
      const name = cleanText(raw, MAX_NAME);
      return name.length ? name : null;
    };

    socket.on('create', (data = {}, cb) => {
      const name = validName(data.name);
      if (!name) return ack(cb, { error: 'Pick a nickname first.' });
      const room = games.createRoom();
      if (data.playerCount != null) {
        const err = room.setPlayerCount(data.playerCount);
        if (err) {
          games.rooms.delete(room.code);
          return ack(cb, { error: err });
        }
      }
      leaveCurrent(socket);
      const player = room.addPlayer(name, socket.id);
      socket.data = { code: room.code, playerId: player.id };
      ack(cb, { ok: true, code: room.code, token: player.token, name });
      sendState(room);
    });

    socket.on('join', (data = {}, cb) => {
      const room = games.getRoom(data.code);
      if (!room) return ack(cb, { error: "Couldn't find that room. Check the code?" });
      const name = validName(data.name);
      if (!name) return ack(cb, { error: 'Pick a nickname first.' });
      // A disconnected player with the same nickname can be reclaimed (new phone, cleared storage).
      const existing = room.players.find((p) => p.name.toLowerCase() === name.toLowerCase());
      if (existing) {
        if (existing.connected) return ack(cb, { error: 'That nickname is taken in this room.' });
        leaveCurrent(socket);
        bindPlayer(socket, room, existing);
        ack(cb, { ok: true, code: room.code, token: existing.token, name: existing.name, rejoined: true });
        return sendState(room);
      }
      if (room.phase !== 'lobby') return ack(cb, { error: 'That game already started. Wait for the next one!' });
      if (room.isFull()) {
        return ack(cb, { error: `That room is full (${room.settings.playerCount} players). Ask the VIP to raise the player count.` });
      }
      leaveCurrent(socket);
      const player = room.addPlayer(name, socket.id);
      socket.data = { code: room.code, playerId: player.id };
      ack(cb, { ok: true, code: room.code, token: player.token, name });
      sendState(room);
    });

    socket.on('resume', (data = {}, cb) => {
      const room = games.getRoom(data.code);
      const player = room && typeof data.token === 'string' ? room.playerByToken(data.token) : null;
      if (!player) return ack(cb, { error: 'Session expired.' });
      if (socket.data.playerId !== player.id) leaveCurrent(socket);
      bindPlayer(socket, room, player);
      ack(cb, { ok: true, code: room.code, name: player.name });
      sendState(room);
    });

    socket.on('display', (data = {}, cb) => {
      let room;
      if (data.create) room = games.createRoom();
      else room = games.getRoom(data.code);
      if (!room) return ack(cb, { error: "Couldn't find that room." });
      leaveCurrent(socket);
      room.displays.add(socket.id);
      socket.data = { code: room.code, display: true };
      ack(cb, { ok: true, code: room.code });
      sendState(room);
    });

    socket.on('leave', (cb) => {
      const { room, player } = ctx();
      if (room && player && room.phase === 'lobby') {
        room.removePlayer(player.id);
        socket.data = {};
        sendState(room);
      } else {
        leaveCurrent(socket);
      }
      ack(cb, { ok: true });
    });

    socket.on('settings', action((room, p, d) => {
      if (d.playerCount != null) return room.setPlayerCount(d.playerCount);
      if (!room.setFamilyFriendly(d.familyFriendly)) return 'Settings are locked once the game starts.';
    }, { vipOnly: true }));

    socket.on('addPrompt', action((room, p, d) => room.addCustomPrompt(d.text), { vipOnly: true }));
    socket.on('removePrompt', action((room, p, d) => { room.removeCustomPrompt(d.id); }, { vipOnly: true }));

    socket.on('kick', action((room, p, d) => {
      if (room.phase !== 'lobby') return 'You can only remove players in the lobby.';
      const target = room.player(d.playerId);
      if (!target || target.id === p.id) return 'Invalid player.';
      if (target.socketId) {
        const s = io.sockets.sockets.get(target.socketId);
        if (s) {
          s.data = {};
          s.emit('kicked');
        }
      }
      room.removePlayer(target.id);
    }, { vipOnly: true }));

    socket.on('start', action((room) => room.start(), { vipOnly: true }));
    socket.on('skip', action((room) => { room.skip(); }, { vipOnly: true }));
    socket.on('playAgain', action((room) => {
      if (room.phase !== 'gameover') return 'The game is not over yet.';
      room.backToLobby();
    }, { vipOnly: true }));

    socket.on('answer', action((room, p, d) => {
      const err = room.submitAnswer(p.id, d.promptId, d.text);
      if (!err && room.everyoneDone()) room.advance();
      return err;
    }));

    socket.on('vote', action((room, p, d) => {
      const err = room.castVote(p.id, d.choice);
      if (!err && room.everyoneDone()) room.advance();
      return err;
    }));

    // Final votes can be taken back, so the ticker (not this handler) moves on once all are spent.
    socket.on('finalVote', action((room, p, d) => room.castFinalVote(p.id, d.answerId, d.delta > 0 ? 1 : -1)));

    socket.on('disconnect', () => leaveCurrent(socket));
  });

  const ticker = setInterval(() => {
    for (const room of games.tick()) sendState(room);
  }, 250);

  server.on('close', () => clearInterval(ticker));

  return { app, server, io, games };
}

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const addr of list || []) {
      if (addr.family === 'IPv4' && !addr.internal) out.push(addr.address);
    }
  }
  return out;
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const { server } = createServer();
  server.listen(port, '0.0.0.0', () => {
    console.log('\n  🎤  Punchline Panic is running!\n');
    console.log(`  On this computer:   http://localhost:${port}`);
    if (process.env.CODESPACE_NAME) {
      // Inside GitHub Codespaces the Wi-Fi addresses are meaningless; .devcontainer/start.sh prints the share link.
      const domain = process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN || 'app.github.dev';
      console.log(`  Share this link:    https://${process.env.CODESPACE_NAME}-${port}.${domain}\n`);
      return;
    }
    const addrs = lanAddresses();
    for (const a of addrs) console.log(`  On your Wi-Fi:      http://${a}:${port}   <- open this on phones`);
    if (!addrs.length) console.log('  (No network interface found - phones need to be on the same Wi-Fi.)');
    console.log('');
  });
}

module.exports = { createServer };
