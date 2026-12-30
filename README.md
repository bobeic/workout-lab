# Workout Lab

A personal workout logger that installs on a phone like an app (add to Home Screen).

- Follows the training plan: today's routine, short or full version, add-on sessions, weight suggestions by double progression.
- Saves every set on the phone first, so it works with no signal, then syncs to Supabase within a couple of seconds. An unfinished workout carries on from any device.
- When a workout is finished, one copy goes to Notion (Sessions and Sets), once the Notion key is set up.

## How it's built
Plain HTML and JavaScript, no build step. `app.js` holds the app, `sw.js` keeps it working offline, and GitHub Actions publishes it to GitHub Pages on every push to `main`.

Data sits in one Supabase table, `wk_rows`, reached only through the `wk_push` and `wk_pull` functions. Each device needs the private sync code, which is never stored in this repo. Open the app once with `#sync=YOUR_CODE` on the end of the address and it remembers it.
