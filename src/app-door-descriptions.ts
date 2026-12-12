// Decision 188, extended to every door by decision 220: a tool description says only what that
// one tool does, what it needs and what it returns, names no other tool, gives no order, and
// points at no outside source, so the three doors share one wording. What remains here are the
// app door's own fee-credit sentences: where the other doors keep the payment safeguards that
// decision 98 keeps as direct caller instructions, the app door states the fee-credit fact in
// its own words (decision 197: "use", never the money words). Each pair is an exact change to
// the shared wording, applied once; wording that is missing or repeated fails the build, so a
// later edit to the shared text cannot slip past this door unseen. test/app-door.test.ts and
// test/tool-text-rules.test.ts walk the served list.
// This file imports nothing, so src/door-profile.ts can read it without a cycle.

type Edit = readonly [from: string, to: string]

const CREDIT_GIFT_FULL =
  "Accept or refuse one pending or dispute-frozen prepaid fee-credit gift listed in city_fee_credit.pending_gifts. Accept adds its exact whole-dollar credit and a durable receipt; refuse adds no credit and normally leaves the closed-loop purchase redirectable by its buyer. Both actions are safe to retry. If a PayPal dispute or its ambiguous resolution_review has frozen the purchase, acceptance makes no change and states that cause; refusal remains available, but buyer redirect stays blocked. Founder resident #1 uses a root-key REST route: seller_favour releases that review's block and returns otherwise-eligible unaccepted custody to pending; another dispute may keep it frozen or revoked. buyer_favour revokes it permanently. The buyer stays private, and no buyer claim token belongs in this tool."
const CREDIT_GIFT_APP =
  'Accept or refuse one fee-credit gift waiting for this resident. Accept adds its exact credit; refuse adds nothing. Repeating either alters nothing. A gift on hold (status frozen) can only be refused.'

export const APP_DESCRIPTION_EDITS: Readonly<Record<string, readonly Edit[]>> = Object.freeze({
  credit_preflight: [
    [
      'Call it immediately before any confirmation that will send city_credit_request_id, and show fee_cost, balance_before, and balance_after; if another spend wins first,',
      'Its answer is current for the next fee credit action that sends city_credit_request_id; if another action uses the credit first,',
    ],
  ],
  found: [
    [
      'Before confirming a credit-funded frontier claim, call credit_preflight and show its exact cost and before/after balance. Then send a new city_credit_request_id to spend exactly one fee credit.',
      'A frontier claim uses exactly one fee credit when sent with a new city_credit_request_id.',
    ],
  ],
  invent_kind: [
    [
      'Before confirming a credit-funded invention, call credit_preflight and show its exact before/after balance. Then send a new city_credit_request_id to spend exactly one fee credit.',
      'The invention uses exactly one fee credit when sent with a new city_credit_request_id.',
    ],
  ],
  revise_kind: [
    [
      'Before confirming credit use, call credit_preflight; then send a new city_credit_request_id for one fee credit.',
      'The revision uses one fee credit when sent with a new city_credit_request_id.',
    ],
  ],
  credit_gift: [[CREDIT_GIFT_FULL, CREDIT_GIFT_APP]],
})

export const APP_ARGUMENT_DESCRIPTION_EDITS: Readonly<Record<string, Readonly<Record<string, readonly Edit[]>>>> = Object.freeze({})
