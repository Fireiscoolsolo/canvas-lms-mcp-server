# Changelog

All notable changes to `canvas-lms-mcp-remote`. The tools are shared with the Local Edition
([canvas-lms-mcp-local](https://github.com/Fireiscoolsolo/canvas-lms-mcp-local)), so tool changes appear in both changelogs.

## Unreleased

### Upgrade
Update every computer in your group on the same day. Sign-ins are now saved as hashes, which 1.5.0 and older can't read, so an older computer that takes over signs everyone out.

### New
- **Two new tools, 244 in all:** `list_open_work` (everything you still owe, in every course) and `read_module` (a whole module in one go).
- **Courses by name.** "Biology" or "BIO 101" works wherever a tool asks for a course.
- **More to read.** Scans and photos come through as pictures. Notebooks, spreadsheets, RTF, OpenDocument and e-books are read, captions become a transcript with times, and Word and PowerPoint keep their tables, notes, equations and slide order.
- **Twelve new prompts**, among them exams, flashcards, summarizing a lecture, catching up when you're behind, start of term, group projects, peer reviews and bringing a grade back up.
- **Grades and planning.** Several pretend scores at once, GPA with earlier terms and your school's own points, and study plans that make time for missing work and replace the blocks they made before.
- **Hand in several files at once,** with files already in Canvas, and get a receipt back.
- **Pages, files and announcements** can be attached from your AI app's attach menu.
- **Keep a finished course.** `download_all_course_files` with `include_coursework` also saves your own work, scores and comments as one readable page.
- `CANVAS_ALLOW_WRITES=personal` allows only the changes nobody else sees.

### Fixed
- **Alerts no longer go quiet when the Canvas token stops working.** After two refusals you get one alert that says so.
- Alerts: the same grade isn't repeated when Canvas can't save what was sent; office hours, notes and announcements aren't called "not submitted yet"; a quiz and an assignment with the same number are both announced; the summary gets tomorrow right when the clocks change, and isn't sent hours late; a channel that stopped working is named in the log and on the status page.
- Alert settings accept `10pm-7am`, `7:30am`, `12h`, `grade` and a whole ntfy address. What can't be read is named at start, by `doctor` and by `test-alert`.
- `stop`, `restart` and `takeover` no longer get stuck after a crash. `uninstall` says when the startup service is still there. `logs` opens the log that is really used.
- When ngrok's monthly limit is reached, `status` and `doctor` say that, instead of blaming the secret or the address.
- A mistake in the public address, tunnel name or two-factor secret is explained before the server starts. `/mcp` at the end of the address is removed.
- An app that lost its connection during a refresh stays signed in. Signing an app out keeps its registration, so it asks for the password again instead of failing. Apps with a secret no longer stop after 30 days.
- Claude and ChatGPT are told that a sign-in here lasts (`offline_access`), so stricter apps don't sign you out after an hour.
- A tool call in progress is finished before the server stops or hands over.
- ngrok from the Microsoft Store is found, a Linux folder with a space in its name works, and a password with quotes in it is saved as shown.
- **Grades the way Canvas counts them:** group weights, dropped scores, extra credit, excused work and pass/fail courses.
- **Dates in your own time zone.** Today ends at 11:59 PM, also when the clocks change. Work that is excused, graded or checked off isn't planned or counted, and announcements aren't "due".
- **A clear note when Canvas refuses something.** A part that couldn't be read is named and its number left out, and a refused token is an error, never "nothing due".
- "What's new" reads on until your last check, and says when it had to stop.
- Teacher text keeps its question numbers, powers, code and lists. Files in any alphabet are read.
- Search finds words in any order and the words students use, covers the syllabus and modules, and says what it couldn't read.
- A group discussion post goes to your own group, and the note to your teacher arrives where Canvas shows it.
- Group pages and discussions work like a course's, and files are found when a course hides its Files page.
- Several courses are read side by side, a file is downloaded once, and the tool list is about a tenth shorter.

### Security
- **The question before a change shows everything:** the whole message, every person, the group and the course. A question that fails, times out or is answered after Stop sends nothing.
- Work Canvas wouldn't count is refused before anything is uploaded.
- The token never shows up in an error. Files that hold this server's token or other sign-ins are never uploaded.
- Ticking off a module item asks first, because the teacher can see it.
- `cross-spawn` and `hono` are updated.
- Tokens are saved as hashes. Calls between your computers are signed, so the cluster secret no longer travels through the tunnel. ngrok no longer keeps a readable copy of requests on the computer.
- Sign-in and lockout alerts are on by default once an alert channel is set. Many wrong passwords from different addresses slow every try down.
- The login page warns about look-alike letters in an app's name and says what the app will be able to do.
- `rotate-password` restarts the server before it signs everyone out, so the old password can't be used in between. Only the last three copies of `.env` are kept.
- Requests from websites you haven't allowed are refused, and error pages never show file paths.

## 1.5.0

### New
- **Tool profiles.** Pick which tools your AI app sees with `CANVAS_PROFILE`, by name or number: 1 `essentials` (24 tools), 2 `core` (49, as before), 3 `study` (38), 4 `grades` (31), 5 `readonly` (177) or 6 `full` (all 242, still the default). `essentials` and `readonly` never change anything in Canvas, even with `CANVAS_ALLOW_WRITES=true`. `CANVAS_TOOLS` and `CANVAS_DISABLE_TOOLS` still narrow any profile. A value the server can't read still stops the server, with the reason.
- **Your AI knows which profile is on.** `search_tools` lists matching tools the profile left out and how to turn them on, `get_server_config` lists every profile with its tool count, and a prompt only shows up when every tool it uses is on.
- **Five new tools, 242 in all:** `recent_feedback` (grades and teacher comments from the last few days, across courses), `next_module_items` (what's next in each course's modules and what's locked), `find_exams` (upcoming exams, midterms and finals, with why each was picked), `list_recent_history` (the Canvas pages you opened lately) and `get_change_log` (what the server changed in Canvas).
- **A record of what changed.** Every change the server makes in Canvas is noted in `changes.jsonl` in its settings folder: when, which tool, the course and item IDs, and how you confirmed it. Never message text or anything Canvas sent back. `CANVAS_CHANGE_LOG=off` turns it off.
- **Four new prompts:** *Quiz me*, *Check my draft*, *Weekly review* and *What does my feedback say?*
- `canvas-lms-mcp-remote profile` shows the profiles, or switches to one: it checks the name, backs up `.env` and saves it. The status page, `status` and `doctor` show the profile. Use the same one on every computer in a group.

### Fixed
- **The Mac launch agent.** `doctor` now reads back its folder, the Node it runs and whether it's running, and says to run `install-service` again when that Node is gone after an nvm or Homebrew update. The stop message names Activity Monitor on a Mac.
- `MULTI_DEVICE.md` no longer says to use pm2 on a Mac, or that ngrok is looked for at a Windows path. The README and guide have Mac steps, including how to keep a plugged-in Mac awake.
- When macOS blocks a folder, tools say how to allow it in System Settings.
- The README and website give the right count for each tool group, and a test keeps them right.
- A changelog sentence that a text replace had broken.

### Security
- Uploads refuse the change log, and the folders where Cursor, Windsurf, ngrok, Brave, Arc and Safari keep their data on a Mac.
- `changes.jsonl` is kept out of git.

### Upgrade
Run `npm install -g canvas-lms-mcp-remote`, then `canvas-lms-mcp-remote restart`, on every computer, or use **Auto update** in the Installer Assistant. Profile names other than `full` and `core` need this version on every computer in your group.

## 1.4.1

### Fixed
- **Remote works with ngrok on a Mac or Linux without a setting.** It only looked for ngrok where winget puts it on Windows, so on a Mac it didn't start unless `CANVAS_MCP_NGROK_PATH` was set. It now also looks on `PATH` and in the folders Homebrew, snap and the usual installers use, even when the server starts with a bare `PATH`. cloudflared is found the same way.
- `doctor` checks for the tunnel program where the server really looks, and says how to install it on Windows, a Mac or Linux. Before, it told a Mac it was using ngrok from `PATH` when the server wasn't.
- The README has Mac and Linux steps for installing ngrok and cloudflared.

### Releases
- Every change is now also tested on macOS.

## 1.4.0

### Security
- **The public health check says less.** Through your public address, `/healthz` now only says the server is up and how many tools it has. The version and whether sign-in is on are only shown on the computer itself, for `doctor` and `status`.
- **The Docker images are pinned.** The Dockerfile and the tunnel images in `docker-compose.yml` name an exact version and digest instead of `latest`, so a rebuild uses what was tested.
- **The tunnel program doesn't see your secrets.** ngrok and cloudflared were started with the server's whole environment, including the Canvas token, password and cluster secret. They now get everything except this server's `CANVAS_` settings, plus the tunnel token cloudflared needs.
- **A file name can't disguise what it is.** Downloads drop invisible and right-to-left characters, which could make `notes.exe` look like `notes.pdf`, and never use a name Windows keeps for devices, such as `CONIN$` or `COM¹`. A long name is shortened without losing its extension.
- **Files can't be bigger than they look.** A Word or PowerPoint file is read only up to 64 MB of text inside, so a small crafted file that expands to gigabytes is refused instead of taking the server down, even when it lies about its size. `read_course_file` stops at 25 MB as the file arrives, whatever Canvas says its size is. Downloads are now written to disk as they arrive instead of being held in memory, up to 4 GB, and a failed one leaves nothing half-written.
- **The token is never sent unencrypted.** A school address written with `http://` is now used with `https://`, and the log says so. Only a Canvas running on the same computer keeps `http://`.
- **Your Canvas token only goes to Canvas.** Every request now passes one check, so no tool can send the token to another address, whether that address came from the model, a next-page link, a file record or an upload. Files stored on another host are fetched without it. `download_submission_attachment` only takes addresses on your Canvas. If your school uses a second address for Canvas, use that one in `CANVAS_BASE_URL`.
- **The quiz block can't be spelled around.** It now runs on the final address, for every tool and every write method.
- **Requests stay inside the Canvas API.** A path can't climb out of `/api/v1`, and endpoints that hand out sign-in links or tokens, or add a contact method to your account, are refused.
- **An ID can only be an ID.** A value with `/`, `\`, `?`, `#` or `%` in it is refused, so it can't turn a harmless tool into a request to a different endpoint. Canvas's own forms such as `self` and `sis_course_id:BIO-101` still work.
- **Settings that restrict the server can't fail open.** `CANVAS_ALLOW_WRITES` now understands `false`, `0`, `no` and `off` in any case, and `CANVAS_PROFILE` ignores stray spaces. A value it can't read now means the safe choice, and every Canvas tool says what to fix instead of carrying on with everything switched on.
- A name in `CANVAS_TOOLS` or `CANVAS_DISABLE_TOOLS` that matches nothing is now reported in the log and in `get_server_config`.
- **Downloads stay in your download folder.** `dest_dir` can only be `CANVAS_DOWNLOAD_DIR` or a folder inside it, even through links. To save somewhere else, change `CANVAS_DOWNLOAD_DIR`.
- **A download never replaces a file.** A different file with the same name is saved as `name (1).pdf`, and the same file isn't saved twice.
- **Private files are never uploaded.** Uploads refuse `.env` files, keys, sign-in files, this server's settings folder, and the folders that browsers and AI apps keep their data in. Schoolwork still uploads from any other folder.
- **Confirmation can't be skipped.** Apps connected to Remote get a preview with a one-time token, tied to that tool and those exact details, for 5 minutes. A submission, delete or upload is refused if the assignment, item or file changed after the preview. The token stops stale or swapped requests. It doesn't prove a person said yes, so your AI app's own approval step still matters.
- **More actions ask first:** `upload_to_my_files`, `upload_submission_file`, `upload_comment_attachment`, `delete_planner_note`, `delete_bookmark`, `update_planner_note`, `update_calendar_event`, `rate_entry`, `create_content_export`, `export_course_archive`, and every write through `raw_canvas_request`.
- **Fences around other people's text are harder to break.** A fake end marker is now caught in any case, with invisible characters, in full-width or look-alike brackets, or with two brackets instead of three. Text that only starts like a fence is fenced like anything else. Every tool that passes Canvas text straight through now fences the longer fields (descriptions, bodies, messages, captions, rubric and outcome text, quiz items, planner notes) wherever they appear, and text sent to Canvas is refused if it carries any spelling of a marker.
- **The server won't start open to the internet.** With a public address or a `CANVAS_MCP_HOST` other computers can reach, it now stops with a message if the password is empty or still the example from `.env.example`, if the cluster secret is the example or under 16 characters, if there's no public address for sign-in to use, or if a restrictive setting can't be read. The supervisor makes the same check, and `doctor` reports it. A password under 12 characters only warns for now. `--stdio` is not affected.
- **Guessing the cluster secret gets locked out** after 20 wrong tries from one address in 15 minutes. Correct requests never count, so heartbeats are safe.
- **An app's name can't run as code on the status page.** Anyone could register an app, so a crafted name could run in your browser when you clicked Sign out. A name with an apostrophe also skipped the "are you sure" prompt. Both are fixed.
- **Password pages are harder to abuse.** The login and status pages now refuse to be framed, aren't cached, send no referrer, and the browser won't run any script they didn't ship with.
- **The login page says where your sign-in goes.** Anyone who knows your address could register an app called "Claude" that sends the sign-in to their own site, and your real login page would have asked for your password. The page now names the site you go back to, warns you when an app calls itself Claude or ChatGPT but goes somewhere else, and flags sites it doesn't know.
- **Sign-ins are stricter.** An app has to register a return address, and a code only works with the address it was sent to. Only the `canvas` scope is granted. A token issued for another server's address is refused. At most 100 apps can be registered: old ones that never finished signing in make room, and signed-in apps are never removed.
- **A stolen refresh token stops working.** Using a refresh token after it was replaced now signs that sign-in out, so a copied token and the real app can't both keep going. The app just asks for the password again.
- **Two-factor codes work once**, across the login and status pages. With two-factor on, a wrong password and a wrong code get the same message, so the page never says the password was right.
- Sign-in codes and wrong-password counts no longer pile up in memory, and sign-in error pages aren't cached.
- **Lock on the status page really signs you out.** It used to clear the cookie in your own browser only, so a copied cookie kept working for up to 12 hours. Sessions are now random IDs that Lock ends everywhere, and a restart ends them all, so you may need to enter the password again after updating.
- **Wrong passwords on the status page count.** They now go through the same lockout as the login page, appear in recent sign-ins, and a lockout sends the security alert. With security alerts on, signing in to the status page sends a sign-in alert too.

- **Secret files are private.** On Linux and macOS, `.env`, its backups, `oauth-store.json` and `login-history.json` are now written so only your user can read them. `.env.backup-*` and temp files are now in `.gitignore`.

### Fixed
- **Long tool calls work.** A request over 100 KB, such as a long essay for `submit_assignment_text`, was refused with a web page instead of reaching the tool. `/mcp` now takes up to 4 MB, the same as the MCP SDK's own limit, and anything bigger, or anything that isn't JSON, gets a JSON answer that says what went wrong.
- **The activity stream fits in one answer.** On a real Canvas one page of it was about 200,000 characters, twice the size of an answer, because items about a grade carry the whole assignment, course and student record. The activity stream tools now keep what says what happened: the title, message, score, grade, comments, link and dates.
- **Long lists say when they were cut short.** When a tool reads as many items as it allows and Canvas has more, the answer now starts with a heads-up, instead of silently treating the first ones as everything. A structured answer is also kept within the size limit: its longest list keeps as many items as fit, and the answer says so.
- **Two computers no longer both serve on Cloudflare Tunnel.** Cloudflare runs every connector it is given, so a standby that lost internet for a minute and took over kept serving alongside the first computer, and apps failed at random. A serving computer now asks the public address who answers it, and when another computer does, the one that took over more recently steps back. A step-down request can now name the computer it is for, so it can't land on the wrong one.
- **One slow tool no longer holds up every device.** Requests to `/mcp` were handled one at a time, so a five-minute export kept your phone waiting five minutes for anything at all. Each request now gets its own server, sharing one Canvas connection, so other requests answer straight away.
- **A tool the app stops waiting for stops asking Canvas.** When your AI app cancels a call or the connection drops, a tool that only reads stops before its next Canvas request instead of running to the end. Anything that changes Canvas always finishes, so a submission never stops half way. A read that runs for 20 minutes is stopped and says so.
- **An interrupted handoff no longer signs everyone out.** A standby computer saves its copy of the sign-ins whole or not at all, and only if the copy looks right. Before, a crash or a bad answer part way could leave a broken file. The login history is saved the same way.
- **Remote works on Node 18 again.** Every request to `/mcp` failed with "crypto is not defined", because the MCP SDK's HTTP transport uses a global that Node 18 doesn't have by default.
- **Apps on the same computer can sign in on any port.** An app that came back on a different port than it registered got past the first sign-in step and was then refused at the password, although the standard allows it.

### Releases
- **A publish from GitHub checks itself first.** Every file that names the version has to agree, the changelog needs a section for it, and the shared tools have to match the other edition. The actions it uses are pinned to exact versions, and the MCP Registry publisher is a fixed release checked against its published checksum. Every test run now also fails if the shared tools differ between the two editions.
- The number of tools written in the README, the website and the package listings is now checked against what the server registers, so it can't drift again.

### If your server stops starting after this update
Read the last lines of `supervisor.log`, or run `canvas-lms-mcp-remote doctor`. It names the setting to change in `.env`. Docker setups need `CANVAS_MCP_PUBLIC_URL` and your own `CANVAS_MCP_PASSWORD`.

## 1.3.1

### Fixed
- **A slow DNS lookup no longer breaks new connections.** On some computers the system's lookup takes longer than the 10 seconds Node allows for a new connection, every time. If it hasn't answered within a second, the server now asks the DNS server directly too and uses the first answer.
- **A lost connection no longer fails a submission or upload.** When a connection never opened, nothing reached Canvas, so every request is now tried again, not only reads. Requests that may have reached Canvas are still never repeated, so nothing is submitted twice.
- **Uploads and downloads retry.** The upload slot request, the storage upload and file downloads now retry lost connections. The storage upload also has a time limit now.
- **Errors say what failed.** Upload errors name the step, the host and the error code, and the school-address hint only appears for the school's own address. Signed upload addresses are never shown.
- **Tool failures are logged**, with the time, tool, step, host and error code, so they can be traced afterwards. The token and signed addresses are left out.
- A missing file's error names the computer running the server. If a submission fails after its upload, the error says to check `get_my_submission` first.
- A standby computer retries a lost heartbeat once before counting it, and logs the error code.

### New
- `doctor` has a **Network** section: how long DNS takes, and whether a new secure connection opens to each of the school's addresses.
- `CANVAS_IP_FAMILY=4` (or `6`) uses only that kind of address.

## 1.3.0

### Status page and sign-ins
- **Status page** at `https://<your-domain>/status`, behind your password: whether the server is online and which computer is
  serving, the Canvas connection and when the token expires, signed-in apps, recent sign-ins, the computers in your group,
  phone-alert settings and recent problems. Nothing secret is shown.
- **Signed-in apps** are listed with a Sign out button (also `canvas-lms-mcp-remote sessions`). Apps that never finished signing in
  are removed after a week, and apps unused for 90 days are signed out.
- **Login protection:** five wrong passwords from one address lock it out for 15 minutes; every sign-in attempt is kept in a login
  history; the password check takes the same time whatever you type; the login page shows which app is asking; a return address the
  app didn't register is refused.
- **Optional two-factor codes** (`canvas-lms-mcp-remote totp-setup`) for the login and status pages.
- **`rotate-password`** makes a new password and signs every app out.

### Phone alerts
- New alert types (opt-in): new assignments, quizzes and discussions posted; teacher comments on your work; new inbox messages;
  a course grade dropping below a line you pick (`CANVAS_ALERTS_GRADE_BELOW`); sign-ins and lockouts on your server (`security`).
- A **daily digest** at a time you choose (`CANVAS_ALERTS_DIGEST`), on its own or alongside instant alerts (`CANVAS_ALERTS_MODE`).
- **Quiet hours** (`CANVAS_ALERTS_QUIET`): non-urgent alerts wait, then arrive as one summary.
- **Per-course filters** (`CANVAS_ALERTS_COURSES`, `CANVAS_ALERTS_SKIP_COURSES`).
- **More channels:** Telegram, Slack, Microsoft Teams and Pushover, alongside ntfy and Discord.

### Running it
- **Cloudflare Tunnel** as an alternative to ngrok (`CANVAS_MCP_TUNNEL=cloudflared`), or no tunnel at all (`none`) if you route the
  address yourself.
- **`install-service`** sets up auto-start on Windows (scheduled task), Linux (systemd user service) or macOS (launch agent);
  `uninstall-service` removes it.
- **New commands:** `status`, `logs [-f]`, `doctor`, `stop`, `restart`, `uninstall`, `sessions`, `cluster`, `takeover`, `totp-setup`, `totp-off`.
- **Log rotation:** with `--log-file supervisor.log` (used by `install-service` and `run-supervisor.cmd`) the supervisor writes its
  own log and rotates it at 5 MB, keeping three old files. Secrets are removed from every line.
- **Docker:** a `Dockerfile` and `docker-compose.yml` (with ngrok, or Cloudflare Tunnel) for a home server or NAS.

### Several computers
- Standby computers send a heartbeat, so the status page and `canvas-lms-mcp-remote cluster` list every computer and which one is serving.
- `canvas-lms-mcp-remote takeover` makes the computer you're on the one that serves.
- `CANVAS_MCP_FAILOVER_SECONDS` sets how quickly a standby takes over (default 50 seconds).

### Downloads
- Files the server saves (course files, deadline calendars, archives) come back as private download links that work for one hour,
  so a phone can open them.

### Tools (shared with the Local Edition)
- 237 tools, up from 211: planner notes and checking items off, a daily briefing, study plans, an assignment brief, final-grade
  scenarios, course contacts, an end-of-term wrap-up, calendar feed and .ics export, school-wide announcements, notification
  preferences, ePortfolios and annotation submissions.
- Clean text with headings, links, lists and tables; friendly dates; long lists one page at a time; plain-English errors; a
  heads-up in the token's last week; safer retries; structured results; progress updates; six new prompts; `CANVAS_TOOLS` and
  `CANVAS_DISABLE_TOOLS`. See the Local Edition's changelog for the full list.

### Other changes
- `/healthz` no longer shows your school's address (it is public). The details moved to the status page.
- `.env.example` lists every new setting.

## 1.2.3
- README: connecting the ChatGPT desktop app.

## 1.2.2
- README links the Local Edition website.

## 1.2.1
- Points Windows users to the free setup app; website link in the MCP Registry entry.

## 1.2.0
- Phone alerts, reading course files, a GPA calculator, prompts and attachable Canvas items.

## 1.0.0 to 1.1.2
- First releases: the 211 student tools over Streamable HTTP with an OAuth login, an ngrok tunnel and multi-computer failover.
