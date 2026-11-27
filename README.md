# 🎤 Punchline Panic

A real-time multiplayer party game for 3–10 players. Everyone plays in their phone's browser, so nobody installs anything. Each player gets prompts like *"The worst thing to hear from your dentist: ___"*, writes the funniest answer they can, and then everyone votes on the matchups.

- **Phones-only mode** (default): every phone shows the matchups, votes and scores.
- **Big Screen mode** (optional): a laptop or TV shows the matchups and the scoreboard, and phones only show each player's own inputs.

## Quick start (same Wi-Fi)

Requires [Node.js](https://nodejs.org) 18 or newer.

```bash
npm install
npm start
```

The server prints something like:

```
  On this computer:   http://localhost:3000
  On your Wi-Fi:      http://192.168.1.23:3000   <- open this on phones
```

1. Open the **Wi-Fi URL** on your phone, set **How many players?** (3–10, including you) and tap **Create a new room**. You are now the **VIP**.
2. Friends open the same URL, enter the 4-letter room code and a nickname, and join. You can also tap **Invite friends** to share a link that fills in the code for them.
3. Once that many players have joined, the VIP taps **Start**. The room stops accepting new players when it's full. If someone can't make it, the VIP lowers the player count in the lobby and starts without them.

To use a TV or laptop as the Big Screen, open the URL on it and tap **📺 Use this device as the Big Screen**. From there you can either host a new room on that screen, in which case the first phone to join becomes the VIP, or show a room that already exists. If the computer running the server is also the Big Screen, it shows the Wi-Fi address for phones to use automatically.

> If phones can't connect, check that they are on the same Wi-Fi network as the computer (not a guest network) and that your firewall allows Node.js on port 3000. Set a different port with `PORT=8080 npm start`.

## How to play

| Phase | What happens |
|---|---|
| **Answer** (90 s) | Each player privately gets **2 prompts**, and every prompt goes to exactly **2 players**. Answers are limited to 80 characters. A prompt left blank counts as "No answer". |
| **Vote** (20 s per matchup) | Matchups are shown one at a time and answers are **anonymous**. The two authors can't vote on their own matchup. Everyone else picks the funnier answer. Only the number of missing votes is shown, so nobody can work out the authors from who isn't voting. |
| **Reveal** | Shows the vote split and who voted for each answer. Once the votes are in, **both authors are revealed**, and the winner gets a 👑. **Points = votes × 100 × round multiplier.** An answer that gets every vote earns a **Clean Sweep** bonus of +250 × the multiplier. If only one player answered, that player wins automatically with a Clean Sweep. |
| **Rounds** | Round 1 is ×1 and Round 2 is ×2. In the **Final Round** (×3), everyone answers one shared prompt and each player gets **3 votes** to spread across other players' answers. Authors are revealed with the results. Players can put more than one vote on the same answer, but can't vote for their own. |
| **Game over** | Final scoreboard and winner. The VIP can tap **Play again** to go back to the lobby with the same players. |

The phase moves on as soon as everyone has answered or voted, so nobody waits for the full timer. The VIP can tap **Next ▸** to skip ahead on reveal and scoreboard screens.

### VIP settings (lobby)
- **Players**: change how many players the room is waiting for (3–10). It can't go below the number already in the room. A room created from the Big Screen starts at 4.
- **Family friendly**: uses only the PG prompts (123 of the 180 built-in prompts).
- **Custom prompts**: add your own prompts (up to 120 characters each). They are used before the built-in ones.
- Tap ✕ next to a player to remove them.

### Reconnecting
Each phone stores a session token in `localStorage`. If a player refreshes, locks their phone or loses signal, they rejoin automatically with the same nickname and score, and any half-typed answer is restored. If a player clears their browser data or switches to another phone, they can rejoin by entering the same room code and the **same nickname**. This works only while that player is disconnected.

The game doesn't stall when someone disappears. If a disconnected player hasn't come back after about 20 seconds, the game stops waiting for them. Timers always move the game on in any case. If the VIP drops out, the VIP role passes to another connected player after about 15 seconds.

## Play via GitHub Codespaces (nothing to install)

[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/pro-hiker-1130/quipplash)

Codespaces runs the game on GitHub's computers. You only need a browser and a GitHub account, and friends can join from anywhere.

1. Click the button above, or on the repo page click **Code → Codespaces → Create codespace**.
2. Wait for the codespace to finish setting up (about a minute the first time). A terminal opens and prints:
   ```
   🎤  Punchline Panic is live! Send this link to your friends:
       https://<your-codespace>-3000.app.github.dev
   ```
3. Send that link to your friends. Open it on your own phone too and tap **Create a new room**.

The setup lives in `.devcontainer/`. It installs the dependencies, starts the server, and makes port 3000 **public** so friends can join without logging in to GitHub. If the terminal says it couldn't make the port public, open the **PORTS** tab, right-click port 3000 and choose **Port Visibility → Public**.

**Good to know:**
- **Keep the codespace tab open while you play.** A codespace stops after 30 minutes without activity *in the codespace itself*; people playing the game don't count. Raise the limit (up to 4 hours) under GitHub **Settings → Codespaces → Default idle timeout**.
- **To play again later,** open the same codespace from [github.com/codespaces](https://github.com/codespaces). The game starts again automatically and the link stays the same.
- **Free usage:** personal accounts get about 60 hours a month on the default 2-core machine. Stop the codespace when you're done (**github.com/codespaces → ⋯ → Stop codespace**) so it doesn't use up your hours.

## Deploy for free so friends can play over the internet

The server keeps game state in memory and runs as a single Node process, which is all it needs.

### Render (free tier)
1. Push this repo to GitHub.
2. On [render.com](https://render.com), choose **New + → Blueprint** and select the repo. The included `render.yaml` sets everything up. To set it up by hand instead, choose **New + → Web Service** with these settings:
   - Runtime: **Node**
   - Build command: `npm install`
   - Start command: `npm start`
   - Instance type: **Free**
3. Open the `https://punchline-panic-xxxx.onrender.com` URL and share it.

Free Render services go to sleep after about 15 minutes without traffic. The first visit after that takes 30–60 seconds while the service wakes up. Sleeping, or a redeploy, also ends any game in progress.

### Railway
1. On [railway.app](https://railway.app), choose **New Project → Deploy from GitHub repo** and select the repo.
2. Railway detects Node and runs `npm start`. It sets `PORT` automatically.
3. Under **Settings → Networking**, click **Generate Domain** and share that URL.

### Other hosts
Any host that runs a Node process and supports WebSockets will work, including Fly.io, Glitch and a VPS. The server listens on `process.env.PORT` (default 3000). Run a **single instance**: game state is in memory, so it can't be spread across several instances.

## Project layout

```
server/index.js   Express + Socket.IO server, socket events, LAN URL printout
server/game.js    All game rules and state (rooms, rounds, scoring, timers, views)
public/           Thin client: index.html, app.js (renders server state), style.css
prompts.json      180 original prompts ({ "text", "family" })
test/simulate.js  End-to-end test that plays full games with simulated socket clients
```

The server is the single source of truth. After every change it sends each client a **personalized view** of the game. Players never receive other players' prompts. Authors' identities aren't sent to phones until the votes are counted, so they can't be found by inspecting the page during voting either. The client only renders that view and sends actions.

## Tests

```bash
npm test
```

The test boots the real server with timers sped up and plays complete games with simulated clients. It covers 3, 5 and 10 players, the player-count setting, a Big Screen display, the family-friendly filter, custom prompts, missing answers and forfeits, refresh/reconnect, reclaiming a spot by nickname, the VIP handoff, players leaving mid-game, and Play again. At every step it checks the game rules: 2 prompts per player, 2 players per prompt, authors blocked from voting on their own matchup, the scoring and Clean Sweep math, the 80-character limit and the winner.

Set `TIME_SCALE=0.2 npm start` to play a quick manual game with every timer at 20% of its normal length.

## Adding prompts
Edit `prompts.json`. Each entry is `{ "text": "Your prompt here", "family": true }`. Set `family` to `false` for PG-13 prompts, which are hidden when Family friendly is on.
