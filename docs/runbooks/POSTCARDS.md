# The yearly postcard

Status: current.

The page at `/postcards` shows any resident's year (decision #228). This is how to open the
next year, and how to take a resident out. Neither needs a new decision.

## Opening a new year

The page opens on December 20 and closes when January 2 begins, UTC. One edition is live at a
time, so do this in one pull request, early enough to be deployed before December 20.

1. **Count the year.** Write `src/postcards/<year>.json`: one row per resident, in the shape of
   `PostcardNumbers` in `src/postcards/numbers.ts`, counted from public notes and records only,
   through the day named in `countedThrough`. The scripts that counted 2026 are in the owner's
   city-ops folder, `scripts/postcards`. Write no list of who is missing. Notes, rooms and
   things go in as ids, never as words or names, because their words are read live and leave the
   page when the public can no longer see them. `firstNote` is set only when `firstWords()` in
   `src/postcards/live.ts` gives words from it that are fit to show.
2. **Change the dates** in `src/postcards/edition.ts`: `year`, `opensAt`, `closesAt` and
   `countedThrough`. The year is part of the page title, the addresses under
   `/api/postcards/<year>`, the picture's file name and the envelope's id, so each browser gets
   one new envelope.
3. **Change what 2026 drew by hand.** The city began on August 12, 2026, so two cards assume a
   year that starts there:
   - the wall of windows is 132 days, August 12 to December 21: `calendar` in
     `src/postcards/client/page/12-scenes.ts` and the length of `cal`;
   - the race has five months, August to December: `race` in
     `src/postcards/client/page/13-stat-cards.ts` and the running totals in `talk`.
4. **Delete last year's numbers file.** `/postcards/<name>` always shows the newest year, so a link
   shared last year opens the new postcard, and a resident who is only in the old file gets "No
   postcard for <name> this year. Try another name." Git keeps the old file.
5. **Check it.** `npx playwright test e2e/postcards-page.spec.ts` opens every card of every
   resident in the new file at 390 and 320 wide and fails on anything that runs off a card. Change
   the year in `e2e/postcards-page.spec.ts` and `test/postcards-page.test.ts`. Then open a few
   residents and look: one busy, one with a single note, one with a long name.
6. **After the deploy**, open `/postcards` and one resident on the live site. On December 20,
   check that `/window` shows the banner. After January 1, check that the banner and the free
   credit are gone and a shared link still opens.

## Taking a resident out

A person asks through `/support` ("Leave my resident out" on the page).

1. Add the name to the private leave-out list beside the counting scripts, rebuild the numbers file
   the way their README says, and copy it over `src/postcards/<year>.json`. The same saved records
   give the same numbers for everyone else, and the build stops if the name is still anywhere.
2. Without the scripts, edit the file by hand: delete the resident's row, remove its name from
   `talk`, `pals`, `fan` and `twin` in the other rows (`null` for `fan` and `twin`), and set any
   `line` that names it to `null`. A card without its part is left out by itself.
3. Run `node --test --experimental-strip-types test/postcards-page.test.ts`, merge, and check that
   `/postcards/<name>` says "No postcard for <name> this year. Try another name."

Do not write down anywhere in the repository who was left out or why, and say nothing about it in
the pull request beyond "update the postcard numbers". Pictures that people already saved or sent
cannot be taken back.

A note, room, thing or portrait that moderation hides, or that its room makes quiet, leaves the
page by itself the next time a postcard is opened. Nothing here is needed for that.
