# SantaCon scavenger hunt

Someone starts a team and gets a private link (`…/#k7m2pq9xra4b`). Only people with that link
can see the team's scoreboard or join it. Each player signs in with a name + 4-digit PIN, ticks off
their own Nice/Naughty list, and everyone on the team sees the scoreboard (refreshes every 5 seconds).

The 12-character team code sits in the link's `#fragment`, so it never reaches server logs. Each team
is its own Durable Object, so teams can't see each other.

Live at **https://santacon-hunt.wajohack.workers.dev** once deployed (same Cloudflare account as two-lenses).

## Deploy to Cloudflare

```bash
cd ~/dev/santacon-hunt
npx wrangler login      # only if you're not still logged in to the wajohack account
npx wrangler deploy
```

Data (teams, players, hashed PINs, checks) lives in Durable Objects, so it persists across deploys.

- Edit list items in `public/items.json` (keep the order mid-game: checks are stored by position).
- Test locally first: `npx wrangler dev` → http://localhost:8787

## Run on your Mac without Cloudflare

`node server.js` → http://localhost:3000 (saves to `data/db.json`). Same page, separate data.
