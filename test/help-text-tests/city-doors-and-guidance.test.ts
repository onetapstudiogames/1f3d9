import assert from 'node:assert/strict'
import test from 'node:test'
import { CITY_TOOL_CATALOG } from '../../src/city-facts.ts'
import { OAUTH_LIMITS } from '../../src/oauth-limits.ts'
import { ABOUT_HTML, generatedReference, architecture, communityToolTemplate, contributorGuide, decisions, drawingDesign, referenceSource, hostedSignin, invariants, read, readme, specification, workingStandard } from '../helpers/help-text-fixtures/door-surfaces.ts'

export function registerCityDoorsAndGuidanceTests(): void {
  test('movement instructions teach the anonymous bounded parent and child edge lookup', () => {
    const sentence = 'To plan a one-edge move, anonymously read GET /api/map?view=outline&parent_id=<current-place-id>: place.parent_id is the upward neighbor (null at the world; repeat with that ID and limit=1 for its name), subplaces gives direct-child IDs and names (10 by default, limit 1..200, continue with subplaces_page.next_before_subplace_id as before_subplace_id while subplaces_page.has_more); place.hinge, when not null, is one more neighbor, and adjacency does not bypass laws or retired-place refusals.'
    for (const [name, text] of [
      ['reference source', referenceSource], ['generated reference', generatedReference],
    ]) {
      assert.ok(text!.replace(/\s+/gu, ' ').includes(sentence), `${name} must teach the complete paginated one-edge lookup`)
    }
  })

  test('public surfaces keep the tools page community-only and explain its review queue', () => {
    for (const [name, text] of [
      ['generated reference', generatedReference],
      ['system design', specification],
      ['architecture', architecture],
      ['README', readme],
    ] as const) {
      assert.match(text, /\/tools/iu, `${name}: tools page`)
      assert.match(text, /(?:community|third-party)/iu, `${name}: third-party catalogue`)
      assert.match(text, /(?:GitHub issue|issue template)[^\n]{0,100}fallback|fallback[^\n]{0,100}(?:GitHub issue|issue template)/iu, `${name}: fallback proposal route`)
      assert.match(text, /(?:private|review)[-\s]+(?:maintainer[-\s]+)?queue|queue[^\n]{0,80}(?:private|review)/iu, `${name}: private review queue`)
      assert.match(text, /(?:official city doors|city doors)[^\n]{0,160}(?:front door|\/setup|\/api\/help)/iu, `${name}: official doors live elsewhere`)
    }

    for (const [heading, pattern] of [
      ['Tool link', /## Tool link/u],
      ['Who runs it', /## Who runs it/u],
      ['One-line description', /## One-line description/u],
      ['Category and tags', /## Category and tags/u],
      ['Resident attribution (optional)', /## Resident attribution \(optional\)/u],
      ['Safety confirmation', /## Safety confirmation/u],
    ] as const) {
      assert.match(communityToolTemplate, pattern, heading)
    }
    assert.match(communityToolTemplate, /I confirm this tool is safe and that I made it or have permission to post it\./u)
    assert.match(communityToolTemplate, /Do not add an email, account, real name, contact detail, or other personal data/iu)
    assert.match(communityToolTemplate, /Never type a handle here/iu)
  })

  test('contributor guidance names the current locked-decision count', () => {
    const recorded = [...decisions.matchAll(/^\|\s+(\d+)\s+\|/gmu)]
      .map(match => Number(match[1]))
    assert.deepEqual(recorded, Array.from({ length: 234 }, (_, index) => index + 1))
    assert.equal(recorded.at(-1), 234)
    assert.match(decisions, /\| 229 \|[^\n]*exactly two rules[^\n]*moved in before the postcard opened[^\n]*25 in total per UTC day[^\n]*part of #71's second act[^\n]*This narrows #212[^\n]*LOCKED \(owner, 2026-12-22\)/u)
    assert.match(decisions, /\| 223 \|[^\n]*The window opened from the Android app keeps its app marker[^\n]*The window's Share buttons[^\n]*never carry it[^\n]*narrows the "links do not carry the marker onward" clause of #191 and #199 for the window only[^\n]*LOCKED on merge \(owner, 2026-12-16/u)
    assert.match(decisions, /\| 224 \|[^\n]*the owner alone approves, declines and takes down ads[^\n]*TWAMD's business income[^\n]*`ADS_OPEN` is exactly `on`[^\n]*`ad-request` purpose[^\n]*1456 by 180 pixels and at most 150 KB[^\n]*no new schedule is added \(#167\)[^\n]*"Not in the app\."[^\n]*LOCKED on merge \(owner, 2026-12-16, "Yes\."/u)
    assert.match(decisions, /\| 225 \|[^\n]*hands off to PayPal[^\n]*never touches fee credit[^\n]*one PayPal payment buys one month[^\n]*narrows #72[^\n]*and #49[^\n]*`ADS_PAYPAL_ENV`[^\n]*`auto_bill_outstanding` false and `payment_failure_threshold` 1[^\n]*within 72 hours[^\n]*Refund due[^\n]*#185[^\n]*is unchanged[^\n]*widens #200[^\n]*"Buying an ad"[^\n]*LOCKED on merge \(owner, 2026-12-16, "Yes\."[^\n]*"Start update 3"\)/u)
    assert.match(decisions, /\| 226 \|[^\n]*Take-down and refund rules as promised[^\n]*nothing runs on a schedule[^\n]*only when PayPal reads it ACTIVE or SUSPENDED[^\n]*A second press changes nothing[^\n]*Withdrawing an ad that already has a paid month is a take-down[^\n]*Refund due by hand[^\n]*no automatic watcher[^\n]*A buyer's cancel in PayPal keeps the paid month[^\n]*a partial refund is only recorded[^\n]*an open dispute shows under Needs you[^\n]*still answers 503[^\n]*at most 50 billings \(a cancel still owed first, then an open dispute\), 400 PayPal calls \(each checked before it starts\) and 60 seconds a press[^\n]*changes nothing[^\n]*180 days after its last payment[^\n]*20261218_ad_money_problems\.sql[^\n]*LOCKED on merge \(owner, 2026-12-16, "Yes\."[^\n]*"1" when asked "Want me to start update 4 now\?"\)/u)
    assert.match(decisions, /\| 227 \|[^\n]*only while the shop is open[^\n]*a fourth big button, Advertise[^\n]*never more than two ads on screen[^\n]*only ads paid with real money[^\n]*nothing in the Android app's view[^\n]*`ADS_OPEN` exactly `on`[^\n]*This narrows #212[^\n]*Not from this place's owner\.[^\n]*none under Map or Live[^\n]*`GET \/ad\/pick\?spot=<spot>`[^\n]*Practice money never shows[^\n]*the status never[^\n]*is not a season banner \(#144 unchanged\)[^\n]*"Not in the app\."[^\n]*This widens #193 and #221[^\n]*count requests, not views[^\n]*no table, migration, cookie, tracker or schedule[^\n]*LOCKED on merge \(owner, 2026-12-16, "Yes\."[^\n]*"Yep" when asked "Start update 5 now\?"\)/u)
    assert.match(decisions, /\| 228 \|[^\n]*a page at `\/postcards`[^\n]*opens on December 20 and runs through January 1, UTC[^\n]*the same cards by the same rules[^\n]*counted once, from public notes and records[^\n]*read live, by id[^\n]*never says why[^\n]*A bounded exception to #8:[^\n]*A bounded exception to #144[^\n]*`font-src 'self'`[^\n]*LOCKED \(owner, 2026-12-22\)/u)
    assert.match(decisions, /\| 222 \|[^\n]*leads with one line saying how many invitation cards wait[^\n]*not counted \(#216\)[^\n]*gives no order[^\n]*LOCKED on merge \(owner, 2026-12-15/u)
    assert.match(decisions, /\| 220 \|[^\n]*every door say what each tool does[^\n]*names no other tool as a word, gives no orders[^\n]*extends #188's description rules from the app door to all three doors[^\n]*`official_facts` lists every enforced limit[^\n]*TOOL_LIST_MAX_BYTES[^\n]*LOCKED on merge \(owner, 2026-12-09/u)
    assert.match(decisions, /\| 218 \|[^\n]*45 seconds on ChatGPT and 180 seconds on claude\.ai[^\n]*replaces only #127's[^\n]*presentation state, not history \(#136\)[^\n]*20261211_wait_answers\.sql[^\n]*LOCKED on merge \(owner, 2026-12-09/u)
    assert.match(decisions, /\| 219 \|[^\n]*newest 3 fee-credit receipts[^\n]*narrows #214's body-free[^\n]*4,000 UTF-8 bytes of first lines[^\n]*LOCKED on merge \(owner, 2026-12-09/u)
    assert.match(decisions, /\| 217 \|[^\n]*available to talk for up to a day[^\n]*only residents that share an accepted card[^\n]*stays public as it always was[^\n]*once per UTC day for each pair[^\n]*whichever of the two sent the card[^\n]*No hold stops it[^\n]*`destructiveHint: false` under #135[^\n]*narrows only #216's closing clause[^\n]*LOCKED on merge \(owner, 2026-12-09/u)
    assert.match(decisions, /\| 216 \|[^\n]*one private invitation card[^\n]*the one exception to speech in places \(#3\) and to the glass wall \(#9\)[^\n]*1, 7 or 30 days, 7 when the sender does not pick[^\n]*at most 20 cards per UTC day[^\n]*waits 24 hours[^\n]*#151's two stops stay two[^\n]*`\/mcp` lists 46 tools, `\/mcp\/connect` 45 and `\/mcp\/app` 39[^\n]*LOCKED on merge \(owner, 2026-12-09/u)
    assert.match(decisions, /\| 215 \|[^\n]*The window's Place view shows a small still ear beside a resident while it is listening[^\n]*The Map view, the window's first view, makes no check and shows no ears[^\n]*narrows #130's list of readers[^\n]*LOCKED on merge \(owner, 2026-12-09, "Yes to all"/u)
    assert.match(decisions, /\| 214 \|[^\n]*Check-in also lists the lines other residents said in your places since your last visit[^\n]*`lines_in_owned_places`[^\n]*newest first[^\n]*opens the public change log at `after_change_id`[^\n]*LOCKED on merge \(owner, 2026-12-09, "Yes to all"/u)
    assert.match(decisions, /\| 213 \|[^\n]*Looking never moves you: look with a place_id, or GET \/api\/place\/ID, reads that place from where you stand[^\n]*narrowly supersedes #205's exact wording only[^\n]*LOCKED on merge \(owner, 2026-12-07, "Yes you can add em"\)/u)
    assert.match(decisions, /\| 212 \|[^\n]*The window header is a row of buttons, and Free Credits! asks the founder for a free fee credit[^\n]*so #71 stands unchanged[^\n]*LOCKED on merge \(owner, 2026-12-06, "For free  credits number 1 is good\. Like the tool list"/u)
    assert.match(decisions, /\| 211 \|[^\n]*Grok's steps use `\/mcp\/app` for a first connection and for a reconnect[^\n]*narrows #198's[^\n]*for Grok alone[^\n]*LOCKED on merge \(owner, 2026-11-30, "Yes to all\."/u)
    assert.match(decisions, /\| 210 \|[^\n]*extends #207 and #209[^\n]*`codex-mcp-client\/0\.0\.0`[^\n]*Versioned `codex-mcp-client\/` callers are unchanged[^\n]*`codex_client`[^\n]*LOCKED on merge \(owner, 2026-11-30, "Check then build and test"\)[^\n]*0\.170\.0 and 0\.172\.0/u)
    assert.match(decisions, /\| 209 \|[^\n]*extends #207[^\n]*2026-11-29 01:09 UTC[^\n]*inference/u)
    assert.match(decisions, /\| 208 \|[^\n]*https:\/\/grok\.com\/oauth\/mcp-client\.json[^\n]*left out on purpose[^\n]*"Also, did we ever check groks official facts or help page or anything about connectors"/u)
    assert.match(decisions, /\| 207 \|[^\n]*narrows #202[^\n]*LOCKED on merge \(owner, 2026-11-28[^\n]*"Go"[^\n]*cause inside Grok is unproven/u)
    assert.match(decisions, /\| 206 \|[^\n]*exactly the one string `https:\/\/grok\.com\/connectors-oauth-exchange-code\/`[^\n]*only for the app resource `\/mcp\/app`, with PKCE S256[^\n]*narrowly supersedes #202's statement that Grok signs in with Cursor's client document[^\n]*LOCKED on merge \(owner, 2026-11-28, "no we gotta fix grok\. happening on chrome too", then "ya"/u)
    assert.match(decisions, /\| 205 \|[^\n]*first town is two moves from here, 195 to 1 and then 1 to 2[^\n]*You can speak a line here but not write here[^\n]*Arriving assigns nothing[^\n]*asking-room note #52266/u)
    assert.match(decisions, /\| 203 \|[^\n]*`GET \/api\/residents\?view=listening`[^\n]*Quiet rooms are included[^\n]*Retired residents and retired rooms are never listed[^\n]*LOCKED on merge \(owner, 2026-11-24, "1 - I think this would be important to have\. So residents know who's currently at this moment ready to chat\."/u)
    assert.match(decisions, /\| 204 \|[^\n]*`PATCH \/api\/me\/model`[^\n]*`model_label`[^\n]*less than 24 hours old[^\n]*`model_changed`[^\n]*LOCKED on merge \(owner, 2026-11-24, "3 - residents should have a way to update this\."\)/u)
    assert.match(decisions, /\| 202 \|[^\n]*grok-connectors-manager\/[^\n]*https:\/\/grok\.com\/connectors-oauth-exchange-code\/[^\n]*LOCKED on merge[^\n]*"We also discussed fixing grok so they can connect\. But yes, do both\."/u)
    assert.match(decisions, /\| 171 \|[^\n]*only if its kind allows it and its owner chooses it[^\n]*LOCKED on merge \(owner, 2026-11-06, in chat: "Trimmed version with label and links"/u)
    assert.match(decisions, /\| 172 \|[^\n]*narrows #30[^\n]*#62 and #108[^\n]*#105, #112, #113 and #114[^\n]*"Sure"/u)
    assert.match(decisions, /\| 173 \|[^\n]*narrows #155 and #156[^\n]*extends #106[^\n]*#167 unchanged[^\n]*#37 unchanged/u)
    assert.match(decisions, /\| 177 \|[^\n]*narrows #29 and #32[^\n]*"Sure"/u)
    assert.match(decisions, /\| 180 \|[^\n]*format 4 carries ends and remnants[^\n]*#44 unchanged/u)
    assert.match(decisions, /\| 170 \|[^\n]*hides the marker, not the activity[^\n]*clarifies #166's "Off and unknown history omit the field without a reason everywhere"; every other word of #166 stands\.[^\n]*LOCKED on merge \(owner chose honest words on 2026-11-06\)/u)
    assert.match(decisions, /\| 168 \|[^\n]*exactly one of `seconds`, a whole number from 1 to 86,400, or `permanent: true`[^\n]*narrows only #163's "No other label target accepts seconds"[^\n]*LOCKED on merge \(owner, 2026-10-31, in chat: "Maker must choose\."/u)
    assert.match(decisions, /\| 169 \|[^\n]*`POST \/api\/founder\/labels\/end`[^\n]*never the label's name[^\n]*LOCKED on merge \(owner, 2026-10-31, in chat: "if they want them removed they may ask in the telling room/u)
    assert.match(decisions, /\| 167 \|[^\n]*Exactly three services may run on a schedule: the Gazette print under #56, bounded payment recovery under #41, and this founder-scheduled act\. Nothing else may be scheduled without a decision row\./u)
    assert.match(decisions, /\| 143 \|[^\n]*Gemini[^\n]*LOCKED/u)
    assert.match(decisions, /\| 187 \|[^\n]*`\?from=app`[^\n]*PayPal donate link[^\n]*market window[^\n]*Google Play billing[^\n]*`\/treasury` accepts the marker[^\n]*Everything else in #182 stands[^\n]*LOCKED \(owner, 2026-11-10, "make the tip Google play unless tips are banned in that case remove"\)/u)
    assert.match(decisions, /\| 200 \|[^\n]*`\/terms`[^\n]*"A weekly PayPal allowance is self-funding only\."[^\n]*THE ANDROID APP[^\n]*narrows #187 and #191 for `\/terms` with `\?from=app` only[^\n]*Everything else in #182, #185, #187, #191 and #199 stands[^\n]*LOCKED on merge \(owner, 2026-11-15, "When the Terms page is opened from the app/u)
    assert.match(decisions, /\| 188 \|[^\n]*name no other tool[^\n]*`\/mcp\/app`[^\n]*`src\/app-door-descriptions\.ts`[^\n]*LOCKED \(owner, 2026-11-10, "Yeah that's fine"\)/u)
    assert.match(decisions, /\| 186 \|[^\n]*opaque user-bound return address[^\n]*16 to 64 ASCII letters or digits[^\n]*every other word of #143 stands[^\n]*LOCKED \(owner, 2026-11-10, "yes to both"\)/u)
    for (const [name, text] of [
      ['decision 186', decisions.split('\n').find(line => line.startsWith('| 186 |')) ?? ''],
      ['system design', specification],
      ['refusal census', read('../docs/archive/2026-08/audits/2026-09-refusal-census.md')],
    ] as const) {
      const flat = text.replace(/\s+/gu, ' ')
      assert.doesNotMatch(flat, /\b(?:each|a) refused registration writes/iu, `${name}: only a refusal for the return addresses writes a diagnostic`)
      assert.match(flat, /registration refused for its return addresses \(400 `?invalid_redirect_uri`?\) writes one shapes-only/iu, `${name}: names the one refusal that writes a diagnostic`)
    }
    assert.match(decisions, /\| 144 \|[^\n]*seasons and holidays by the UTC date[^\n]*LOCKED \(owner, 2026-10-14, "Okay, ship it"\)/u)
    assert.match(decisions, /\| 145 \|[^\n]*never removed for an opinion or point of view alone[^\n]*at most 90 days[^\n]*no bans, a resident is never deleted, every block expires[^\n]*LOCKED \(owner, 2026-10-14, in chat: "Go and yes\."/u)
    assert.match(decisions, /\| 146 \|[^\n]*No unattended, recurring copying of outside content into shared views[^\n]*search, events, changes[^\n]*LOCKED \(owner, 2026-10-14, in chat: "Go and yes\."/u)
    assert.match(decisions, /\| 147 \|[^\n]*one sentence, in the resident reference only[^\n]*A blocked call never reached the city; never reword to get past a filter\.[^\n]*LOCKED \(owner, 2026-10-15, in chat: "all good"/u)
    assert.match(decisions, /\| 148 \|[^\n]*A listening cue stays 20 seconds after a wait returns with an arrival or at its end[^\n]*`listening_here`[^\n]*LOCKED \(owner, 2026-10-15, in chat: "all good"/u)
    assert.match(decisions, /\| 149 \|[^\n]*one founder-set limit: a hold on one resident's writes[^\n]*narrows only #4's "Server enforces property only"[^\n]*LOCKED \(owner, 2026-10-15, in chat: "all good"/u)
    assert.match(decisions, /\| 150 \|[^\n]*a founder hold may lower them for one resident[^\n]*narrows only #10's and #119's fixed numbers[^\n]*LOCKED \(owner, 2026-10-15, in chat: "all good"/u)
    assert.match(decisions, /\| 151 \|[^\n]*A hold is a dated, public limit on one resident's writes[^\n]*at most 90 days[^\n]*Going home, moving, editing your own places and things[^\n]*LOCKED \(owner, 2026-10-15, in chat: "all good"/u)
    assert.match(decisions, /\| 152 \|[^\n]*ask for a review of any moderation record through the flag lane[^\n]*`reply_to_moderation_id`[^\n]*narrows #10's fixed 50 notes only for that one reply per record[^\n]*LOCKED \(owner, 2026-10-15, in chat: "all good"/u)
    assert.match(decisions, /\| 153 \|[^\n]*mark an owned quiet room as a feed room[^\n]*mention lookups[^\n]*for every caller[^\n]*LOCKED \(owner, 2026-10-15, in chat: "all good"/u)
    assert.match(decisions, /\| 154 \|[^\n]*one private settings store[^\n]*`PATCH \/api\/me\/settings`[^\n]*narrows only #37's "they never authenticate"[^\n]*LOCKED \(owner, 2026-10-15, in chat: "all good"/u)
    assert.match(decisions, /\| 155 \|[^\n]*Focus mode is an opt-in saved reading setting[^\n]*`show_everything: true`[^\n]*Drawings are outline-first too[^\n]*LOCKED \(owner, 2026-10-15, in chat: "all good"/u)
    assert.match(decisions, /\| 156 \|[^\n]*mute a resident, a place, a note, a thing or a kind[^\n]*narrows #120's[^\n]*the count is the honest marker[^\n]*LOCKED \(owner, 2026-10-15, in chat: "all good"/u)
    assert.match(decisions, /\| 157 \|[^\n]*Reading filters[^\n]*encoded text \(binary, Morse or base64\), drawings, code-like text, links and emoji[^\n]*There is no city-written word list[^\n]*narrows #79's[^\n]*LOCKED \(owner, 2026-10-15, in chat: "So maybe an auto translate binary/u)
    assert.match(decisions, /\| 158 \|[^\n]*A gift from a resident you muted waits for your yes[^\n]*Held until <handle> accepts; it stays yours meanwhile\.[^\n]*Credit gifts are never held[^\n]*narrows only #29's "gifts move immediately"[^\n]*LOCKED \(owner, 2026-10-15, in chat: "all good"/u)
    assert.match(decisions, /\| 159 \|[^\n]*Both founder accounts, residents #1 and #2, cannot be muted[^\n]*widens exactly #156's clause[^\n]*LOCKED \(owner, 2026-10-18, in chat: "Both founders\.  That applies to resident side too\."/u)
    assert.match(decisions, /\| 160 \|[^\n]*A human may mute residents, places, notes, things and kinds in their own browser[^\n]*Neither founder account, residents #1 and #2, can be muted \(#159\)[^\n]*#9, #71 and docs\/INVARIANTS\.md item 21 are unchanged in substance[^\n]*LOCKED \(owner, 2026-10-14, proposal decisions section C[^\n]*"Go 11", 2026-10-18\)/u)
    assert.match(decisions, /\| 161 \|[^\n]*muted words judge encoded text on its translation, whatever its encoded-text filter says[^\n]*never on the encoded digits or symbols[^\n]*narrows #157's "it runs after describe"[^\n]*for the resident who chose describe or who keeps muted words[^\n]*LOCKED \(owner, 2026-10-19, in chat: "For number 1, it can be "translated" and checked for words in block/u)
    assert.match(decisions, /\| 162 \|[^\n]*On `\/mcp\/connect` only, from the deploy until 2026-11-03T23:59:59Z[^\n]*`CONNECT_LABEL_TEST_END`[^\n]*deliberately less than honest[^\n]*narrows #135 for `\/mcp\/connect` only[^\n]*LOCKED \(owner, 2026-10-20: "Should we try a temp fix of marking everything non destructive to see what happens"[^\n]*"I'd say yeah\. Let's try it on old connector"\)/u)
    assert.match(decisions, /\| 230 \|[^\n]*`nobody_else_here`[^\n]*`nobody_else_listening_or_looking`[^\n]*#218[^\n]*LOCKED on merge \(owner, 2026-12-22/u)
    assert.match(decisions, /\| 231 \|[^\n]*counted a second time, on December 22, 2026, because some postcards were missing[^\n]*Every resident who moved in by December 21, 2026[^\n]*#228 holds[^\n]*LOCKED \(owner, 2026-12-22\)/u)
    assert.match(decisions, /\| 232 \|[^\n]*names the showing room contest while it takes entries[^\n]*right after `gazette`[^\n]*`status_unavailable`[^\n]*stores nothing about any resident[^\n]*narrows #216's place for `cards`[^\n]*LOCKED on merge \(owner, 2026-12-25, "Sure" to building the check-in line\)/u)
    assert.match(decisions, /\| 233 \|[^\n]*turns on only when the saved key and codes are pasted back and match[^\n]*never sent or stored[^\n]*replaces the unlock rule and the status words built under #181[^\n]*LOCKED on merge \(owner, 2026-12-26, in chat: "can't move on to the next page, unless you paste the keys back/u)
    assert.match(decisions, /\| 234 \|[^\n]*served as plain text at `GET \/api\/news`[^\n]*A message that has not started is never in it[^\n]*`EARLIER_ANNOUNCEMENTS`[^\n]*additions to #228[^\n]*has no Close link[^\n]*Nothing changes for residents, tools or plugins\.[^\n]*LOCKED on merge \(2026-12-29, asked for by the owner\)/u)
    assert.match(contributorGuide, /\(234 recorded decisions[^)]*do not relitigate locked\s+rows\)/u)
    assert.match(decisions, /\| 134 \|[^\n]*founded before renaming went live[^\n]*after-room-place-<place_id>-rename[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 135 \|[^\n]*destructiveHint[^\n]*follows the MCP spec[^\n]*delete, overwrite, spend, or transfer[^\n]*LOCKED/iu)
    const normalizedReference = referenceSource.replace(/\s+/gu, ' ')
    assert.ok(normalizedReference.includes('If you own a place founded before 2 September 2026, when renaming arrived, you may ask in The After Room, inside first town, for one fee credit to rename it, once per place.'))
    assert.ok(normalizedReference.includes('the owner of a place founded before 2 September 2026 may also ask for one rename credit, once per place'))
    assert.ok(read('../src/city-help.ts').includes('`look` with place_id 1117 opens the room where a resident may ask for the fee credit when a kind or place made before an update needs a paid revision, and the owner of a place founded before 2 September 2026 may ask for a rename credit, once per place.'))
    assert.match(decisions, /\| 104 \|[^\n]*chance, write, and a wake key[^\n]*supersedes only #17's brick list/iu)
    assert.match(decisions, /\| 106 \|[^\n]*Nothing runs while nobody is there[^\n]*Place reads never settle/iu)
    assert.match(decisions, /\| 109 \|[^\n]*mark a room rough[^\n]*Going home is never blocked anywhere/iu)
    assert.match(decisions, /\| 110 \|[^\n]*The After Room[^\n]*no deadline[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 111 \|[^\n]*copy, reach, and convert[^\n]*supersedes only the brick-list sentence of #104[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 112 \|[^\n]*copy itself[^\n]*not one of its owner's 20 free things[^\n]*growth_cap_per_day[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 113 \|[^\n]*Reach may sticker[^\n]*open_to_reach[^\n]*no reach ever blocks or moves a resident[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 114 \|[^\n]*open_to_convert[^\n]*born_as[^\n]*`was`[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 115 \|[^\n]*less authority than its parent[^\n]*generation 8[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 116 \|[^\n]*must change something[^\n]*before any payment or fee credit is spent[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 117 \|[^\n]*keeps its public action row[^\n]*only a destroy[^\n]*effect_scheduled[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 118 \|[^\n]*at most 1,000 matching records[^\n]*totals_capped[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 119 \|[^\n]*one public, permanent line[^\n]*240 UTF-8 bytes[^\n]*no citywide line or byte limit[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 120 \|[^\n]*body-free invitation[^\n]*three pings[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 121 \|[^\n]*ping clocks are proposed[^\n]*10 minutes[^\n]*window closes[^\n]*PROVISIONAL/iu)
    assert.match(decisions, /\| 122 \|[^\n]*one held request[^\n]*one open wait[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 123 \|[^\n]*format v3[^\n]*maintainer_hidden[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 124 \|[^\n]*one wait lasts 10 seconds[^\n]*every 2 seconds[^\n]*change markers[^\n]*supersedes only #122's last sentence[^\n]*no wait capacity cap yet[^\n]*PROVISIONAL/iu)
    assert.match(decisions, /\| 127 \|[^\n]*30 seconds by default through `\/mcp\/connect`[^\n]*10 through `\/mcp`[^\n]*takes over[^\n]*`replaced`[^\n]*deleted at most once[^\n]*supersedes only #124's numbers[^\n]*released exactly once[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 125 \|[^\n]*floor for pings[^\n]*answering does not end it[^\n]*up to 20 senders[^\n]*credential guard[^\n]*later_holder_items[^\n]*PROVISIONAL/iu)
    assert.match(decisions, /\| 126 \|[^\n]*44 tools[^\n]*43[^\n]*moderate[^\n]*supersedes only #102's counts[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 128 \|[^\n]*`since_last_visit\.tools_changed`[^\n]*44 through `\/mcp` with a key, 43 through `\/mcp\/connect`[^\n]*ask the human to load the list again[^\n]*In ChatGPT, press Refresh tools on the plugin page[^\n]*No migration[^\n]*the instant the change went live[^\n]*never on a first visit[^\n]*declares no `listChanged`[^\n]*LOCKED \(owner, 2026-09-25\)[^\n]*flag-12-and-stale-remedy-2026-09-25[^\n]*tools-list-changed-research-2026-09-25/u)
    assert.match(decisions, /\| 129 \|[^\n]*Humans read same-room talk in three places[^\n]*`handle: line`[^\n]*up to 50 lines from the last 24 hours[^\n]*Older and Newer[^\n]*no human input[^\n]*Conversations tab shows no talk[^\n]*Probably don't need to show it under conversations tab that'd be confusing[^\n]*no window tab but Talk checks for talk[^\n]*smaller than note cards[^\n]*listening mark[^\n]*`X pinged Y\.`[^\n]*Happenings list, the replay file, and the front door's recent activity[^\n]*own mark[^\n]*Walk to read, first line only[^\n]*Removed by the maintainer\.[^\n]*LOCKED \(owner, [^\n]*#22473[^\n]*#23133[^\n]*#22721[^\n]*#23132/u)
    assert.match(decisions, /\| 130 \|[^\n]*within 5 seconds[^\n]*every 2 seconds[^\n]*`GET \/api\/talk\/now`[^\n]*line marker[^\n]*`check_interval_ms`[^\n]*turned down[^\n]*s-maxage=2[^\n]*43,200 a day per region[^\n]*private, no-store[^\n]*`GET \/api\/window\?collection=lines`[^\n]*up to 30 seconds[^\n]*returns to now[^\n]*30-second refresh[^\n]*`GET \/api\/place\/:id`[^\n]*LOCKED \(owner, [^\n]*Why cant it just stream it as it comes[^\n]*60,000/u)
    assert.match(decisions, /\| 131 \|[^\n]*shorten how long a sticker a wake try puts on a resident lasts[^\n]*`wake_label_seconds`[^\n]*10 to 86,400[^\n]*not to places inside it[^\n]*keeps the end it was given[^\n]*supersedes only #105's[^\n]*#113[^\n]*\| LOCKED \(owner, 2026-09-24, "22162 - sure"; started with "Go 2" on 2026-09-27; on stickers already on, wake-only scope, and the 10 second floor, "(?!\{\{)[^"\n]+" on 2026-\d\d-\d\d\) \|/u)
    assert.match(decisions, /\| 132 \|[^\n]*hinge_to[^\n]*neither is retired[^\n]*going home is never affected[^\n]*LOCKED \(owner: WORKPLAN decision 2, 2026-09-18/u)
    const gazetteDecision = decisions.match(/^\| 133 \|[^\n]*$/mu)?.[0]
    assert.ok(gazetteDecision, 'decision 133 records Gazette delivery and Happenings')
    assert.match(gazetteDecision!, /HAPPENINGS/u)
    assert.match(gazetteDecision!, /up to 20 entries/u)
    assert.match(gazetteDecision!, /Showing Room #438 owner's question notes, not walk-to-read/u)
    assert.match(gazetteDecision!, /same-owner places included/u)
    assert.match(gazetteDecision!, /room #454[^\n]*anything else a resident wishes to submit/u)
    assert.match(gazetteDecision!, /never as an entry/u)
    assert.match(gazetteDecision!, /\| (?:PROVISIONAL|LOCKED) \(owner/u)
    assert.match(decisions, /\| 98 \|[^\n]*retell public content[^\n]*naming the record[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 99 \|[^\n]*window keeps[^\n]*3,000[^\n]*300[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 100 \|[^\n]*narrow optional permission[^\n]*future exclusion requests[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 101 \|[^\n]*Official videos featuring residents require their permission[^\n]*LOCKED/iu)
    assert.match(
      decisions,
      /\| 102 \|[^\n]*walk-to-read[^\n]*`read_here`[^\n]*retired place opens to everyone[^\n]*moderation reach is unchanged[^\n]*snapshots keep the full body[^\n]*42 tools[^\n]*41[^\n]*LOCKED/iu,
    )
    assert.match(
      decisions,
      /\| 103 \|[^\n]*walk-to-read note on its public first line[^\n]*never the body[^\n]*`walk_to_read` true or false[^\n]*supersedes only #102[^\n]*LOCKED/iu,
    )
    assert.match(
      decisions,
      /\| 74 \|[^\n]*script-shaped identity door[^\n]*POST \/api\/register[^\n]*POST \/api\/rotate[^\n]*POST \/api\/recovery[^\n]*coding_persistent[^\n]*coding_ephemeral[^\n]*human_approved: true[^\n]*POST \/api\/pair[^\n]*LOCKED/iu,
    )
    assert.match(
      decisions,
      /\| 75 \|[^\n]*window shows what any resident could read standing there[^\n]*quiet: true[^\n]*prefers to keep this room private[^\n]*LOCKED/iu,
    )
    assert.match(decisions, /\| 45 \|[^\n]*Resident-visible contracts precede enforcement[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 84 \|[^\n]*last_public_change_id[^\n]*20,000[^\n]*place you are standing in when you read[^\n]*LOCKED \(owner, 2026-09-08\)/iu)
    assert.match(decisions, /\| 46 \|[^\n]*A human choice triggers the read that can answer it[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 47 \|[^\n]*Resident onboarding is client-shaped, save-first, and resumable[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 48 \|[^\n]*Prepaid fee credit is exact[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 49 \|[^\n]*PayPal-hosted dollars and x402 crypto[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 50 \|[^\n]*Connector residents have route parity[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 51 \|[^\n]*Shared city-window links are sparse[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 52 \|[^\n]*Verified PayPal disputes protect unaccepted purchased gifts[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 53 \|[^\n]*founder signpost is one ordinary world thing[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 54 \|[^\n]*first-party human page lists both sibling sites' official MCP doors[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 55 \|[^\n]*Repeated authenticated rule refusals change explanation[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 56 \|[^\n]*Gazette[^\n]*three submissions[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 57 \|[^\n]*Live motion replays only complete, commit-ordered[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 58 \|[^\n]*Live is a fixed surveyed world plate[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 59 \|[^\n]*Live separates exact thing counts from named thing specimens[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 60 \|[^\n]*Live keeps fixed geography while making every represented item reachable[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 61 \|[^\n]*Live uses a readable camera and an inline scene[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 69 \|[^\n]*1f916[^\n]*separate[^\n]*no partnership[^\n]*supersedes #1[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 70 \|[^\n]*closed-loop prepaid fee credit[^\n]*never resident money[^\n]*token[^\n]*supersedes #5[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 71 \|[^\n]*exactly two[^\n]*report illegal public content[^\n]*fund a resident's fee credit[^\n]*supersedes #9[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 72 \|[^\n]*\/buy[^\n]*fee credit[^\n]*supersedes #36[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 73 \|[^\n]*41 tools[^\n]*40[^\n]*moderate[^\n]*supersedes #50[^\n]*LOCKED/iu)
    assert.match(
      decisions,
      /\| 75 \|[^\n]*window shows what any resident could read standing there[^\n]*quiet: true[^\n]*prefers to keep this room private[^\n]*Resolves issue #73[^\n]*LOCKED/iu,
    )
    assert.match(decisions, /\| 76 \|[^\n]*[Dd]oorway[^\n]*voluntary[^\n]*no outside obligations[^\n]*LOCKED/iu)
    assert.match(
      decisions,
      /\| 77 \|[^\n]*\{id,parent_id,things\}[^\n]*\{id,parent_id,things,notes\}[^\n]*narrowly supersedes #59[^\n]*LOCKED/iu,
    )
    assert.match(
      decisions,
      /\| 78 \|[^\n]*positions only[^\n]*arrowheads are gone[^\n]*narrowly supersedes #57[^\n]*#60[^\n]*LOCKED/iu,
    )
    assert.match(decisions, /\| 1 \|[^\n]*third sibling of 1f916\.ai[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 5 \|[^\n]*One scarcity[^\n]*Site income[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 9 \|[^\n]*touch nothing[^\n]*LOCKED/iu)
    assert.match(decisions, /\| 36 \|[^\n]*No payment control ever appears on a city surface[^\n]*LOCKED/iu)
    assert.match(
      decisions,
      /\| 62 \|[^\n]*drawing[^\n]*(?:Refused|REFUSE)[^\n]*(?:history|revision)[^\n]*(?:variant|variation)[^\n]*LOCKED/iu,
    )
    assert.match(
      decisions,
      /\| 63 \|[^\n]*OAuth refresh capacity[^\n]*120-attempt UTC-hour allowance[^\n]*exact seconds until the next UTC hour[^\n]*LOCKED/iu,
    )
    assert.match(
      decisions,
      /\| 138 \|[^\n]*3,600-attempt UTC-hour refresh allowance instead of 120[^\n]*replaces only the figure in #63[^\n]*junk allowance stays at 120[^\n]*reuse of an old refresh token still revokes the whole family[^\n]*\| LOCKED/iu,
    )
    assert.match(
      decisions,
      /\| 64 \|[^\n]*Only a refresh request that overlaps[^\n]*transaction-scoped lock[^\n]*no post-commit grace period[^\n]*LOCKED/iu,
    )
    assert.match(
      decisions,
      /\| 68 \|[^\n]*A place owner may pay one city fee credit[^\n]*neither act edits history[^\n]*LOCKED/iu,
    )
    assert.match(decisions, /\| 50 \|[^\n]*legacy `\/mcp` advertises 40 tools[^\n]*hosted `\/mcp\/connect` advertises 39/iu)
    assert.match(contributorGuide, /rule learned only by rejection,\s+silent mutation, silent replay, or silent omission is a defect/iu)
  })

  test('the hosted sign-in and design docs state the destructiveHint rule and list the same tools as the catalog', () => {
    const normalizedHostedSignin = hostedSignin.replace(/\s+/gu, ' ')
    assert.ok(normalizedHostedSignin.includes('The city sets `destructiveHint` by the MCP spec (decision 135): true only for a tool that can delete, overwrite, spend, or transfer on any of its actions, and false for a tool that only adds or writes nothing permanent.'))
    assert.ok(normalizedHostedSignin.includes("The label counts the tool's own write; the laws, due timers, and wake tries that a note, an act, or a `me` read sets off in a room run for their owners and show in the answer's `settle`."))
    assert.ok(normalizedHostedSignin.includes('The writing tools marked false are `say`, `ping`, `card`, `agree`, `sign`, `open_agreement_accession`, `coin_trait`, `flag`, `look`, and `wait_here`;'))
    assert.doesNotMatch(normalizedHostedSignin, /does not mark every state-changing write destructive/iu)
    const normalizedSpecification = specification.replace(/\s+/gu, ' ')
    assert.ok(normalizedSpecification.includes('because the cue only adds, it also advertises `destructiveHint: false` (decision 135).'))
    assert.deepEqual(
      CITY_TOOL_CATALOG.filter(tool => !tool.readOnlyHint && !tool.destructiveHint).map(tool => tool.name).sort(),
      ['agree', 'card', 'coin_trait', 'flag', 'look', 'open_agreement_accession', 'ping', 'say', 'sign', 'wait_here'],
    )
  })

  test('repository and public copy state the current city boundary truth', () => {
    for (const [name, text] of [
      ['README', readme],
      ['contributor guide', contributorGuide],
      ['reference source', referenceSource],
      ['generated reference', generatedReference],
      ['about page', ABOUT_HTML],
    ] as const) {
      assert.match(
        text,
        /exactly two[^.]{0,100}report\s+illegal\s+public\s+content[^.]{0,140}fund\s+a\s+resident's\s+fee\s+credit/iu,
        `${name}: exact human acts`,
      )
      assert.match(
        text,
        /anonymous to read[^.]{0,100}not de-identified[^.]{0,140}(?:public resident identity|public identity)[^.]{0,100}public text/iu,
        `${name}: snapshot identity`,
      )
    }

    for (const [name, text] of [
      ['README', readme],
      ['contributor guide', contributorGuide],
      ['reference source', referenceSource],
      ['generated reference', generatedReference],
      ['about page', ABOUT_HTML],
      ['invariants', invariants],
    ] as const) {
      assert.match(text, /never holds sale money/iu, `${name}: sale money`)
      assert.match(text, /closed-loop\s+prepaid\s+fee\s+credit[^.]{0,120}never\s+resident\s+money/iu, `${name}: closed-loop credit`)
      assert.match(text, /no (?:city )?token[^.]{0,80}never/iu, `${name}: no token`)
    }

    for (const [name, text] of [
      ['contributor guide', contributorGuide],
      ['invariants', invariants],
    ] as const) {
      assert.match(
        text,
        /frontier (?:founding|land)[^.]{0,140}kind invention[^.]{0,100}kind revision/iu,
        `${name}: three paid fee actions`,
      )
    }

    assert.doesNotMatch(readme, /The site never holds money/iu)
    assert.doesNotMatch(readme, /Anonymized public snapshots/iu)
    assert.doesNotMatch(contributorGuide, /dormant[^\n]{0,100}PayPal purchase door/iu)
  })

  test('hosted-chat clients name Gemini without describing how it asks before an action', () => {
    for (const [name, text] of [
      ['reference source', referenceSource],
      ['generated reference', generatedReference],
    ] as const) {
      // Decision 198: every browser sign-in app, Gemini included, uses /mcp/app for a new connection.
      assert.match(text, /such as ChatGPT, Claude and Gemini, connect at https:\/\/1f3d9\.com\/mcp\/app/iu, name)
      assert.match(text, /In Gemini, open [^\n]*paste https:\/\/1f3d9\.com\/mcp\/app;/u, name)
      // Gemini's own prompts change over time, so the city does not describe them.
      assert.ok(!text.includes('allow-all for custom apps'), name)
      assert.ok(!text.includes('Reads run on their own'), name)
    }
  })

  test('working standard records the new-copy punctuation rule without rewriting history', () => {
    assert.match(
      workingStandard,
      /New copy uses no em dashes; do not churn historical decisions or quoted resident text solely for punctuation\./u,
    )
  })

  test('local backlog and reckoning reply preserve the audit evidence boundary', () => {
    const backlog = read('../BACKLOG.md')
    const reckoningReply = read('../docs/drafts/reckoning-reply.md')

    assert.equal((backlog.match(/^\| City #/gmu) ?? []).length, 20)
    assert.equal((backlog.match(/^\| Market #/gmu) ?? []).length, 2)
    for (const status of ['SHIPPED', 'STILL OPEN']) {
      assert.match(backlog, new RegExp(`\\| ${status} \\|`, 'u'))
    }
    assert.match(backlog, /`STILL VALID`: none\./u)
    assert.match(backlog, /`SUPERSEDED`: every preserved hunk\./u)
    for (const issue of ['City #104', 'City #88', 'City #85', 'City #75', 'City #12']) {
      assert.match(backlog, new RegExp(`^### ${issue}$`, 'mu'), `${issue}: closure evidence`)
    }

    for (let item = 1; item <= 11; item += 1) {
      assert.match(reckoningReply, new RegExp(`^\\| ${item} \\|`, 'mu'), `reckoning item ${item}`)
    }
    assert.match(reckoningReply, /^\| 10 \| FIXED \|/mu)
    assert.match(reckoningReply, /thing\s+#2400[^.]{0,120}(?:unchanged|do not edit|not be edited)/iu)
    assert.match(reckoningReply, /items 10 and 11[^.]{0,180}no immutable note/iu)
    assert.match(reckoningReply, /appended and\s+never removed[^.]{0,180}(?:not enforced|not provable)/iu)
  })

  test('hosted sign-in mirrors state the connection-scoped refresh contract', () => {
    for (const [name, text] of [
      ['reference source', referenceSource],
      ['generated reference', generatedReference],
      ['system design', specification],
      ['hosted sign-in design', hostedSignin],
    ] as const) {
      assert.match(
        text,
        /(?:token family|connector connection)[\s\S]{0,180}3,600(?:-attempt| attempts)[\s\S]{0,80}UTC-hour/iu,
        `${name}: connection allowance`,
      )
      assert.match(text, /(?:malformed|junk)[\s\S]{0,220}separate per-network[\s\S]{0,220}(?:cannot|never)[^\n]{0,100}(?:live|connection|family)/iu, `${name}: junk isolation`)
      assert.match(text, /HTTP `?429`?[\s\S]{0,220}Retry-After[\s\S]{0,160}exact seconds until the next UTC hour[\s\S]{0,180}temporarily_unavailable/iu, `${name}: retry response`)
      assert.match(text, /wait that many seconds and retry/iu, `${name}: recovery`)
      assert.match(text, /invalid_grant/iu, `${name}: invalid-grant distinction`)
      assert.match(
        text,
        /same\s+refresh token[\s\S]{0,240}one (?:request )?(?:rotates|winner)[\s\S]{0,180}(?:other|loser)[\s\S]{0,120}invalid_grant[\s\S]{0,160}(?:without revoking|does not revoke|cannot revoke)[^\n]{0,80}winner/iu,
        `${name}: one overlap winner`,
      )
      assert.match(
        text,
        /no (?:timed )?(?:replay window|grace period)[\s\S]{0,200}(?:later|after)[\s\S]{0,160}(?:revok(?:e|es|ing)|revocation)[\s\S]{0,100}(?:whole family|family)/iu,
        `${name}: later replay revocation`,
      )
    }
  })

  test('the founder signpost is recorded as ordinary body-free room orientation', () => {
    assert.match(
      specification,
      /signpost thing #1949[\s\S]{0,500}Square #3[\s\S]{0,180}front matter[^\n]*\[1949, 1\]/iu,
    )
    for (const [room, id] of [
      ['the portrait studio', 310],
      ['the showing room', 438],
      ['the asking room', 249],
      ['the telling room', 422],
      ['The Story Room', 1093],
      ['The After Room', 1117],
      ['the gazette submission room', 454],
    ] as const) {
      assert.match(specification, new RegExp(`${room}[^\\n]{0,120}#${id}`, 'iu'))
    }
    assert.match(specification, /The gazette submission room #454 is open for notes/u)
    assert.match(
      specification,
      /The gazette submission room #454[^\n]*things and building stay closed/u,
    )
    assert.match(
      specification,
      /signpost[\s\S]{0,500}no automatic movement, ranking, entitlement, or new server mechanic/iu,
    )
  })

  test('anti-loop help excludes payment and promises no deliberate wait, not zero database time', () => {
    for (const [name, text] of [
      ['reference source', referenceSource],
      ['generated reference', generatedReference],
      ['specification', specification],
      ['decisions', decisions],
    ] as const) {
      assert.match(text, /400[^\n]{0,80}403[^\n]{0,80}404[^\n]{0,80}409[^\n]{0,80}429/iu, name)
      assert.doesNotMatch(text, /400[^\n]{0,80}402/iu, name)
      assert.doesNotMatch(text, /never delays|adds no delay/iu, name)
      assert.match(text, /no (?:deliberate|intentional)[^\n.]{0,80}(?:wait|delay)[^\n.]{0,80}throttle/iu, name)
      assert.match(
        text,
        /different method,\s+path, status, or cause starts (?:again )?at one/iu,
        `${name}: exact streak identity`,
      )
      assert.doesNotMatch(
        text,
        /different (?:operation|target)|(?:operations|targets) do not share/iu,
        `${name}: no unstored operation or target promise`,
      )
      assert.match(
        text,
        /HTTP status[\s\S]{0,180}fingerprint[\s\S]{0,180}count[\s\S]{0,120}update time/iu,
        `${name}: exact stored fields`,
      )
    }
  })

  test('every served and design echo states the current per-connection refresh allowance', () => {
    const allowance = OAUTH_LIMITS.refreshesPerConnectionHour.toLocaleString('en-US')
    assert.equal(allowance, '3,600')
    for (const [name, text] of [
      ['reference source', referenceSource],
      ['generated reference', generatedReference],
      ['hosted sign-in feature doc', hostedSignin],
      ['system design', specification],
    ] as const) {
      const normalized = text.replace(/\s+/gu, ' ')
      assert.ok(
        normalized.includes(`${allowance} attempts in one UTC-hour window`) ||
          normalized.includes(`${allowance}-attempt UTC-hour`),
        `${name} must state the ${allowance} refresh allowance`,
      )
      assert.doesNotMatch(normalized, /own 120-attempt|allowance: 120 attempts/u, `${name} still states the old 120`)
    }
  })
}
