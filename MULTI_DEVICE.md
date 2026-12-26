# Multi-Device Setup Guide

This guide covers two different things that both count as "multiple devices":

| | What it means | Effort |
|---|---|---|
| **[Part 1: Use it from many devices](#part-1-use-it-from-many-devices)** | Your phone, laptop, desktop and web app all reach the **same** server | ~2 minutes |
| **[Part 2: Host it on several computers](#part-2-host-it-on-several-computers-automatic-failover)** | Two or more computers each run the server. One serves at a time, and another takes over automatically when it turns off or sleeps | ~10 minutes per extra computer |

Finish the main [README setup](README.md#quick-start) on your **first** computer before starting.

---

## Part 1: Use it from many devices

The server has one public address (`https://<your-domain>/mcp`), so any device or AI app that supports remote MCP servers can use it.

### Web, desktop and mobile apps
1. In your AI app's settings, find **Connectors** (sometimes called *Integrations* or *MCP servers*) and choose **Add custom connector**.
2. Name it **Canvas** and enter `https://<your-domain>/mcp`.
3. Click **Connect**. A login page opens. Enter your `CANVAS_MCP_PASSWORD`.

If your app syncs connectors to your account, it also shows up in that app's desktop and mobile versions. If an app ever asks you to connect again, enter the same password. You only do this once per app, because tokens refresh automatically after that.

### Command-line and editor clients
Add an **HTTP** (Streamable HTTP) MCP server named `canvas` with the URL `https://<your-domain>/mcp`. When the client asks you to authenticate, a browser window opens. Enter your password there.

> [!NOTE]
> Seeing ngrok's **"You are about to visit…"** page during login is normal on ngrok's free plan. Click **Visit Site**. It only appears in real browsers, never for your AI app's own requests.

---

## Part 2: Host it on several computers (automatic failover)

### What you get
- **Turn on any computer, or all of them, and it just works.** Exactly one is **active**: it runs the server and holds the ngrok tunnel. The others wait in **standby**.
- **If the active computer sleeps, shuts down or goes offline,** a standby computer notices (within about a minute on Cloudflare, about 5 minutes on ngrok's free plan) and takes over the tunnel automatically.
- **Nobody gets logged out.** Standby computers keep a fresh copy of the login tokens (`oauth-store.json`), so devices stay connected after a takeover.
- **No cloud sync needed.** The computers coordinate entirely through your public ngrok address, using a shared secret.

```
            ┌─────────────── your-domain.ngrok-free.dev ───────────────┐
            │                                                           │
   ┌────────▼─────────┐   GET /internal/whoami (every 25 s)   ┌─────────┴────────┐
   │  Computer A      │ ◄──────────────────────────────────── │  Computer B      │
   │  ACTIVE          │   GET /internal/handoff (every ~100 s)│  STANDBY         │
   │  server + ngrok  │ ────────── oauth-store.json ────────► │  supervisor only │
   └──────────────────┘                                       └──────────────────┘
          If A stops answering twice in a row, B starts its server and claims the tunnel.
```

### Rules every computer must follow

| Setting | Same on every computer? | Notes |
|---|:-:|---|
| `CANVAS_MCP_PUBLIC_URL` | **Must match** | The one shared ngrok domain |
| `CANVAS_MCP_CLUSTER_SECRET` | **Must match** | If it doesn't match, the computers reject each other (`403`) |
| `CANVAS_MCP_PASSWORD` | **Must match** | Otherwise new logins fail whenever the mismatched computer is active |
| ngrok **account** (authtoken) | **Must match** | A static domain belongs to one ngrok account |
| `CANVAS_BASE_URL` | Same | Your school |
| `CANVAS_PROFILE` | Same | Otherwise the tools your apps see change whenever another computer takes over. `doctor` shows each computer's profile |
| `CANVAS_API_TOKEN` | either | Recommended: a **separate token per computer**, so you can revoke one without breaking the others |

---

### Step 1: Install on the new computer

Install [Node.js](https://nodejs.org) (18 or newer), then run these one at a time:

```bash
npm install -g canvas-lms-mcp-remote
mkdir canvas-mcp
cd canvas-mcp
canvas-lms-mcp-remote init
```

That folder is this computer's **settings folder**. Run every later command from it.

### Step 2: Bring over your settings safely

Fill in the `.env` that `init` made with the **same** values as your first computer for the four shared settings:

```ini
CANVAS_API_TOKEN=token_for_this_computer
CANVAS_BASE_URL=https://yourschool.instructure.com
CANVAS_MCP_PUBLIC_URL=https://your-domain.ngrok-free.dev
CANVAS_MCP_PASSWORD=paste_your_password_from_the_first_computer
CANVAS_MCP_CLUSTER_SECRET=paste_your_secret_from_the_first_computer
```

> [!IMPORTANT]
> **Move secrets carefully.** Type them in, or use a password manager or a USB drive. **Don't** email them, put them in cloud storage, or commit them. If you made a temporary copy to move the file, delete it afterwards.

Don't copy `oauth-store.json`. The new computer downloads a fresh copy from the active computer automatically.

### Step 3: Install ngrok with the same account

On Windows, in PowerShell:

```powershell
winget install --id Ngrok.Ngrok -e
ngrok update
```

On a Mac, with [Homebrew](https://brew.sh):

```bash
brew install ngrok
```

Then sign ngrok in with the **same** authtoken as your first computer. It's on your [ngrok dashboard](https://dashboard.ngrok.com/get-started/your-authtoken); put it in place of `YOUR_AUTHTOKEN`:

```bash
ngrok config add-authtoken YOUR_AUTHTOKEN
```

> [!WARNING]
> **Run `ngrok update` on Windows.** The winget package is often too old for ngrok's free plan and fails with `ERR_NGROK_121` (agent version too old). `ngrok version` should report **3.20 or newer**.

The server finds ngrok by itself on your `PATH` and in the usual install folders. If yours is somewhere else, add `CANVAS_MCP_NGROK_PATH=` and its full path to `.env`.

### Step 4: Start it automatically

From your settings folder:

```bash
canvas-lms-mcp-remote install-service
```

It starts the server now and every time you log in, and restarts it if it crashes. That's a scheduled task on Windows, a launch agent on a Mac and a systemd user service on Linux. No administrator rights are needed. The log goes to `supervisor.log` in the settings folder.

- **Mac:** a Mac that sleeps stops serving, and another computer takes over. To keep it awake while it's plugged in, turn on **Prevent automatic sleeping on power adapter when the display is off** (System Settings → Battery → Options; on a desktop Mac, System Settings → Energy).
- **Linux:** to keep it running while you're logged out, also run `loginctl enable-linger "$USER"`.

### Step 5: Check that it worked

Wait about 15 seconds, then run:

```bash
canvas-lms-mcp-remote doctor
```

It checks your settings, token, tunnel and startup, and says how to fix what's wrong. Then see all your computers and which one is serving:

```bash
canvas-lms-mcp-remote cluster
```

The status page at `https://<your-domain>/status` shows the same list. `canvas-lms-mcp-remote logs` shows the end of the log, where you should find **one** of these. Both are correct:

| Log says | Meaning |
|---|---|
| `becoming active`, then `active and serving at https://…` | No other computer was serving, so this one took over |
| `… is already active and healthy — syncing data and starting in standby` | Another computer is active. This one copied the login tokens and is standing by |

To move serving to the computer you're on, run `canvas-lms-mcp-remote takeover`. To make failover faster or slower, set `CANVAS_MCP_FAILOVER_SECONDS` in every computer's `.env` (the default is 50, or 330 on ngrok).

### Step 6: Test failover in both directions

On the computer that's serving now:

```bash
canvas-lms-mcp-remote stop
```

Within about 1.5 minutes on Cloudflare, or 6 on ngrok, the other computer's log should show:

```
heartbeat failed (1/2) …
heartbeat failed (2/2) …
active instance appears to be gone — taking over
becoming active
active and serving at https://…
```

Ask your assistant something about Canvas. It should still work, without logging in again.

Bring the first computer back:

```bash
canvas-lms-mcp-remote restart
```

It should report that the other computer is already active and settle into **standby** without interrupting anything. Then repeat the test the other way round.

### Adding a third (or fourth) computer
Repeat Steps 1–6 on that computer. There's no limit: one computer is active and all the others stand by.

---

## How failover behaves

| Situation | What happens |
|---|---|
| A computer boots while another is healthy | It copies the login tokens and goes to **standby**. It never takes over from a healthy computer |
| The active computer sleeps, shuts down or loses internet | Standby computers check every **25 s** on Cloudflare and every **5 minutes** on ngrok, whose free plan allows 20,000 requests a month (`CANVAS_MCP_FAILOVER_SECONDS` changes this). After a failed check they ask again 25 s later. After **2** failed checks, plus a random 0–4 s delay so two standby computers don't both take over, one takes over |
| The sleeping computer wakes up | Its ngrok can't reconnect because the domain is taken (`ERR_NGROK_334`), so it **steps back to standby on its own** |
| Two computers try to become active at once | ngrok lets only one hold the domain. The other detects this and returns to standby |
| Two computers both serve on Cloudflare Tunnel | Cloudflare runs both connectors, so this can happen after a standby loses internet for a minute. Each serving computer asks the public address who answers it every **25 s**. When another computer answers, the one that took over more recently returns to standby. If each computer's checks only ever reach itself, which can happen when the computers are far apart, neither can tell: `canvas-lms-mcp-remote status` on each computer shows it, and `canvas-lms-mcp-remote restart` on the one that shouldn't serve brings it back in standby |
| The server crashes on the active computer | The supervisor restarts it after 3 s |
| The supervisor itself crashes | The startup service starts it again within about a minute |

> [!TIP]
> Someone has to be awake to serve requests. If all your computers are laptops that sleep, the connector is offline until one wakes up. Setting one plugged-in computer to never sleep gives you an always-on primary.

---

## Restarting

After you change `.env`, or when something seems stuck, run this from the settings folder. It stops the server and its tunnel, and starts them again:

```bash
canvas-lms-mcp-remote restart
```

## Updating every computer

On each computer, from its settings folder:

```bash
npm install -g canvas-lms-mcp-remote@latest
canvas-lms-mcp-remote restart
```

Do all of them on the same day. You can go one at a time, because the others cover for it, but computers on different versions may not be able to read each other's sign-ins.

**Running from a git copy instead?** The repo folder is your settings folder, and `node cli.js` takes the place of `canvas-lms-mcp-remote` in every command here. To update, run `git pull`, `npm install` and `node cli.js restart`.

## Changing secrets

| Change | What to do |
|---|---|
| **Password** | On one computer, run `canvas-lms-mcp-remote rotate-password`. It makes a new password, restarts the server and signs every app out. Then put the same `CANVAS_MCP_PASSWORD` in the `.env` of **every other** computer and restart each one, or the old password works again when one of them takes over |
| **Sign one app out** | `canvas-lms-mcp-remote sessions` lists them, and `canvas-lms-mcp-remote sessions sign-out <id>` signs one out |
| **Log everyone out** | `canvas-lms-mcp-remote sessions sign-out-all`, on any computer |
| **Two-factor codes** | `canvas-lms-mcp-remote totp-setup` on one computer, then the same `CANVAS_MCP_TOTP_SECRET` in the others' `.env`, and restart each one |
| **Cluster secret** | Change `CANVAS_MCP_CLUSTER_SECRET` on **every** computer at the same time, then restart each one |
| **Canvas token** | Change `CANVAS_API_TOKEN` on that computer only, then restart it |
| **ngrok authtoken** | Run `ngrok config add-authtoken` with the new one on **every** computer |

To make a strong random value:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

---

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `ERR_NGROK_334 … already online` in the log | Another computer holds the tunnel. **This is normal** for a standby computer. If no computer should be active, a leftover `ngrok.exe` is holding the domain, so [restart](#restarting) |
| `ERR_NGROK_121` (agent version too old) | Run `ngrok update` |
| `ERR_NGROK_3200` (endpoint offline) | No computer holds the tunnel right now. Wait about 6 minutes for a standby computer to take over, then run `canvas-lms-mcp-remote status` on each computer |
| `heartbeat failed … HTTP 403`, or "The server refused the cluster secret" | `CANVAS_MCP_CLUSTER_SECRET` doesn't match. It must be identical on every computer |
| Devices asked to log in again after a takeover | The token copy failed. Look for `could not sync session data` in the log of the computer that took over. Check its internet connection and the cluster secret |
| `ngrok failed to start … (checked path: …)` | ngrok isn't installed at that path. Set `CANVAS_MCP_NGROK_PATH` in `.env` |
| Every computer stays in standby and nobody serves | Check that each computer's ngrok uses the **same account**, and that nothing else is using port 3939 |
| Port 3939 already in use | An older copy is still running. [Restart](#restarting), or set `CANVAS_MCP_PORT` to another port on that computer |
| New devices can't log in, but only sometimes | The computers have different passwords. Make `CANVAS_MCP_PASSWORD` identical everywhere |
