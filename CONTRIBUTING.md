# Contributing

Bug reports and pull requests are welcome. Never paste a Canvas token, your school's address or anything about a classmate.

## Two projects, one core

The tools are in `core/`. They're written in [canvas-lms-mcp-local](https://github.com/Fireiscoolsolo/canvas-lms-mcp-local) and copied to [canvas-lms-mcp-server](https://github.com/Fireiscoolsolo/canvas-lms-mcp-server), and the tests check that both copies are the same.

- **Changing a tool:** change it in Local with both projects next to each other in one folder, run `npm run sync-core`, then open a pull request in each project **with the same branch name**.
- **Changing setup or the apps it writes to** (`lib/`, `cli.js` in Local), or **the server, sign-in, tunnel and alerts** (the files next to `core/` in Remote): one pull request there is enough.

## Running the tests

You need Node.js 22 or newer for all of them (the server itself runs on 18).

```sh
npm ci
npm test
```

They use a made-up Canvas (`tests/core/fake-canvas.js`): no token and no network. Please add a test that fails without your change.

After changing which tools a profile has, run `node scripts/profile-table.mjs --write` in both projects.
