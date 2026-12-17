# Release checklist (music video studio)

Run through this before every production deploy. It takes about 20 minutes and catches what the type checker can't.

## 1. Before you deploy

- `pnpm typecheck` and `pnpm test` in `be`; `pnpm exec tsc --noEmit -p .` and `pnpm lint` in `fe`.
- New files in `be/src/studio/migrations/`? They run in the `migrate` service on deploy. Read them once: they must be safe to run on live data.
- Never run migrations or write tests against `be/.env`'s database from a laptop: it is the production database.

## 2. Deploy in this order

1. **Backend first** (`migrate`, then `api` and `worker`): the front end may call new endpoints or a new stage.
2. **Then the front end** (`web`).
3. Watch the worker log for the first render after the deploy.

Memory: the worker runs inside `WORKER_MEM_LIMIT` (docker-compose, default 3g), and ffmpeg inside `FFMPEG_MAX_PARALLEL` (default 3) and `FFMPEG_THREADS` (default 4) from `be/.env`. Lower them on a small server; raise them on a big one.

## 3. Walk the main path (a test project)

1. **Song**: upload a short song, set genre and vision, approve.
2. **Characters**: add the lead with photos; add a supporting character; give a look; try "Browse looks" and "Replan".
3. **Capture links**: send yourself a lip-sync link and a "face and feeling only" link; record one part on each; delete a recording on the link and record it again.
4. **Venues & props**: add a venue with a real photo and a prop; approve.
5. **Scenes**: write a scene with `@` (a character, a look, the venue, the prop); write one that keeps the artist out ("the night the artist was born").
6. **Storyboard**:
   - generate one scene;
   - drag a scene card (the playhead follows), fold and resize a lane, drag a text and an effect to the edge (the timeline scrolls);
   - make an overlay ("Show over another scene"), drag it on the lane and on the monitor, change its style and background.
7. **Shoot**: pick a take; make a "New scene" from an unused take; lock.
8. **Export**: export a marked section; download it; check the overlay, the texts and the lip sync in the file.
9. **Guide**: open a stage's "?" → "Read the full guide": it lands on the right section.

## 4. After the deploy

- No new error mails within the first hour.
- `prune-activity-logs` ran at boot (super admin → jobs).
