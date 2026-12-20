/**
 * ──────────────────────── DEV TOOLING AND TEST FIXTURES ────────────────────────
 * The three example plans of the Plan room's flow demo (#693 phase 2, the
 * 2026-12-16 ruling): Pantry Pal, Saturday bread and Physio reminders, as
 * Blueprint documents the way the planner sends them (fields she may leave
 * out, left out). The mock planner writes Pantry Pal's (web/mock/plans.ts);
 * the backend's tests parse all three (test/plans-ledger.test.ts), and the
 * flow's layout tests can draw them.
 *
 * Each names the cards its plan has: a dashed step (`unsure`) waits on an
 * open card, and `decidedBy` names answered cards and assumptions.
 * `exampleDocument` parses one with the real parser, so a fixture that
 * breaks a rule fails loudly wherever it is used.
 *
 * The build plan (#693 phase 3) adds two more, for every later step of the
 * hand-off to reuse: `PANTRY_AGREED`, Pantry Pal settled (both cards
 * answered, the Blueprint agreed) with its build plan (`PANTRY_BUILD`), and
 * `largestBuildDocument`, a document at every limit of the build plan whose
 * text fills the Blueprint's whole allowance.
 * ───────────────────────────────────────────────────────────────────────────────
 */

import {
  BLUEPRINT_DOCUMENT_MAX_CHARS,
  BLUEPRINT_REQUIREMENT_MAX_CHARS,
  BLUEPRINT_SECTION_MAX_CHARS,
  BUILD_HEIST_BECAUSE_MAX_CHARS,
  BUILD_HEIST_GOAL_MAX_CHARS,
  BUILD_HEIST_TITLE_MAX_CHARS,
  BUILD_HEIST_VERIFY_MAX_CHARS,
  BUILD_MAX_AFTER,
  BUILD_MAX_COVERS,
  BUILD_MAX_HEISTS,
  parseBlueprintDocument,
  type BlueprintCardRef,
  type BlueprintDocument,
} from '../../src/plans/blueprint-doc.js';

export interface PlanExample {
  readonly key: 'pantry' | 'pantry-agreed' | 'bakery' | 'physio';
  readonly name: string;
  /** The plan's cards, as far as its document names them. */
  readonly cards: readonly BlueprintCardRef[];
  /** The document as the planner sends it. */
  readonly sent: Readonly<Record<string, unknown>>;
}

/** Pantry Pal's document. `said` is what the owner first told her, quoted
 * in "what this is" the way the mock planner's first draft does. */
export function pantryPalDocument(said: string | null = null): Record<string, unknown> {
  const told = said === null || said.trim() === '' ? '' : `What you told me: ${said.trim()}\n\n`;
  return {
    shape: 'drafting',
    sections: {
      what: `${told}Pantry Pal is one shared pantry list for a household, so nobody buys a double.`,
      who: 'The two people who share a kitchen, each on their own phone.',
      done: 'You open it and it already knows what you need. Nobody buys a double for a month.',
      scope: '**In:** the shared list, scanning or typing what runs low, ticking it off in the shop.\n\n**Out:** prices, recipes and meal plans.',
      how: 'A web app you add to the home screen, with one shared list on a small server.',
    },
    requirements: [
      { id: 'R1', text: 'Both people see the same list on their own phone.' },
      { id: 'R2', text: 'A change made by one shows for the other within a minute.' },
      { id: 'R3', text: 'Adding something takes one scan or a few typed letters.' },
      { id: 'R4', text: 'Ticking off works with no signal and catches up later.' },
    ],
    assumptions: [
      { key: 'household', says: 'One household of two people; no sharing beyond it.', on: 'who', quote: 'two people' },
      { key: 'sync-speed', says: 'Within a minute is fast enough; it need not be instant.', on: 'R2', quote: 'within a minute' },
      { key: 'quiet-buzz', says: "Your partner's phone buzzes quietly when you add something." },
      { key: 'retry-often', says: 'With no signal, the phone tries again every few seconds.' },
      { key: 'newest-wins', says: 'When two changes clash, the newest one wins.' },
    ],
    ideas: [
      { key: 'expiry-reminders', text: 'Remind you before food goes off.' },
      { key: 'recipes', text: 'Suggest a recipe from what is in the pantry.' },
    ],
    flow: {
      lanes: [
        { id: 'you', name: 'You' },
        { id: 'app', name: 'Pantry Pal', app: true },
        { id: 'partner', name: 'Your partner' },
      ],
      steps: [
        { id: 'start', icon: 'flag', lane: 'you', kind: 'start', title: 'Running low', what: 'It starts the way it always does: one of you notices the oat milk is nearly gone.', next: 'add' },
        { id: 'add', icon: 'barcode', lane: 'you', kind: 'step', title: 'You add oat milk', sub: 'scan it or type it', what: 'You open Pantry Pal from your home screen and add oat milk. You signed in once with an emailed link, so there is no password.', next: 'save', unsure: 'sign-in', requirements: ['R3'] },
        { id: 'save', icon: 'list', lane: 'app', kind: 'step', title: 'It goes on the shared list', sub: 'one list for both', what: 'Pantry Pal puts oat milk on the one list you both share.', next: 'server', unsure: 'data-storage', requirements: ['R1'] },
        { id: 'server', icon: 'server', behind: true, kind: 'step', title: 'A small server keeps the list', sub: 'a coffee a month', what: 'The list lives on a small server, not on either phone, so both phones show the same thing.', next: 'buzz' },
        { id: 'buzz', icon: 'bell', lane: 'partner', kind: 'step', title: 'Their phone buzzes', sub: 'a quiet buzz', next: 'see', decidedBy: ['quiet-buzz'] },
        { id: 'see', icon: 'eye', lane: 'partner', kind: 'step', title: 'Your partner sees it', sub: 'within a minute', what: "Your partner's phone shows oat milk on the list within a minute.", next: 'tick', decidedBy: ['sync-speed'], requirements: ['R2'] },
        { id: 'tick', icon: 'check', lane: 'partner', kind: 'step', title: 'They tick it off', sub: 'in the shop', what: 'In the shop, your partner opens the list and ticks oat milk off. One tap.', next: 'signal' },
        { id: 'signal', icon: 'signal', lane: 'partner', kind: 'decision', title: 'Signal in the shop?', what: 'Shops often have poor signal. Pantry Pal checks whether the tick can be sent now.', branches: [{ label: 'Yes', to: 'sync' }, { label: 'No signal', to: 'hold', side: true }], requirements: ['R4'] },
        { id: 'sync', icon: 'sync', behind: true, kind: 'step', title: 'Sync sends the tick', sub: 'takes a second', next: 'update' },
        { id: 'hold', icon: 'phone', lane: 'partner', kind: 'step', title: 'Their phone keeps the tick', sub: 'nothing is lost', what: 'No signal? Their phone keeps the tick safe, and they carry on.', next: 'retry', requirements: ['R4'] },
        { id: 'retry', icon: 'clock', behind: true, kind: 'step', title: 'It tries again', sub: 'every few seconds', next: 'update', decidedBy: ['retry-often'] },
        { id: 'update', icon: 'listcheck', lane: 'app', kind: 'step', title: 'The list updates', sub: 'for you both', next: 'home', decidedBy: ['newest-wins'] },
        { id: 'home', icon: 'home', lane: 'you', kind: 'step', title: 'You see it ticked off', sub: 'at home', next: 'end', requirements: ['R2'] },
        { id: 'end', icon: 'done', lane: 'you', kind: 'end', title: 'No doubles bought', what: 'One shared picture of the pantry, so nobody buys a double.' },
      ],
    },
  };
}

const PANTRY: PlanExample = {
  key: 'pantry',
  name: 'Pantry Pal',
  // The mock planner's first two cards (web/mock/plans.ts).
  cards: [{ key: 'data-storage', status: 'open' }, { key: 'sign-in', status: 'open' }],
  sent: pantryPalDocument(),
};

const BAKERY: PlanExample = {
  key: 'bakery',
  name: 'Saturday bread',
  cards: [{ key: 'ordering', status: 'answered' }, { key: 'cutoff', status: 'answered' }, { key: 'late-orders', status: 'open' }],
  sent: {
    sections: {
      what: 'One order page for the cafés a small bakery supplies, so no Saturday order is lost in a text.',
      who: 'A small bakery, its driver, and the cafés it bakes for.',
      done: 'Every café has its bread on the counter by opening, and no order was lost.',
      scope: '**In:** ordering, the weekly cut-off, the baker\'s totals and the driver\'s route.\n\n**Out:** payments and invoices.',
    },
    requirements: [
      { id: 'R1', text: 'A café orders on a simple page, with no app to install.' },
      { id: 'R2', text: 'Orders for Saturday close on Thursday at 6 pm.' },
      { id: 'R3', text: 'The baker sees the totals by loaf on Friday at 7 am.' },
      { id: 'R4', text: 'The driver gets the stops in order.' },
      { id: 'R5', text: 'Every café has its bread by 8 am.' },
      { id: 'R6', text: 'Cafés pay online when they order.', dropped: true },
    ],
    assumptions: [
      { key: 'nightly-totals', says: 'Totals are counted every night at midnight.', on: 'R3', quote: 'totals by loaf' },
      { key: 'shortest-route', says: 'Stops are put in the order of the shortest drive.' },
    ],
    ideas: [{ key: 'standing-orders', text: 'Let a café repeat last week\'s order with one tap.' }],
    flow: {
      lanes: [
        { id: 'cafes', name: 'Cafés' },
        { id: 'app', name: 'Order page', app: true },
        { id: 'baker', name: 'Baker' },
        { id: 'driver', name: 'Driver' },
      ],
      steps: [
        { id: 'start', icon: 'flag', lane: 'cafes', kind: 'start', title: 'A new week', next: 'order' },
        { id: 'order', icon: 'basket', lane: 'cafes', kind: 'step', title: 'A café orders its bread', sub: 'loaves and rolls', next: 'list', decidedBy: ['ordering'], requirements: ['R1'] },
        { id: 'list', icon: 'list', lane: 'app', kind: 'step', title: "On Saturday's list", sub: 'with every order', next: 'cutoff' },
        { id: 'cutoff', icon: 'clock', lane: 'app', kind: 'decision', title: 'Before Thu 6 pm?', branches: [{ label: 'In time', to: 'tally' }, { label: 'Late', to: 'late', side: true }], decidedBy: ['cutoff'], requirements: ['R2'] },
        { id: 'tally', icon: 'sheet', behind: true, kind: 'step', title: 'Totals add up overnight', sub: 'every night', next: 'totals', decidedBy: ['nightly-totals'] },
        { id: 'late', icon: 'question', lane: 'baker', kind: 'step', title: 'Late order: what then?', next: 'totals', unsure: 'late-orders' },
        { id: 'totals', icon: 'sheet', lane: 'baker', kind: 'step', title: 'Baker sees the totals', sub: 'Friday, 7 am', next: 'bake', requirements: ['R3'] },
        { id: 'bake', icon: 'oven', lane: 'baker', kind: 'step', title: 'Bakes it all', sub: 'Saturday, 3 am', next: 'plan' },
        { id: 'plan', icon: 'map', behind: true, kind: 'step', title: 'Stops put in order', sub: 'shortest drive', next: 'route', decidedBy: ['shortest-route'] },
        { id: 'route', icon: 'map', lane: 'driver', kind: 'step', title: 'Driver gets the route', sub: 'stops in order', next: 'deliver', requirements: ['R4'] },
        { id: 'deliver', icon: 'van', lane: 'driver', kind: 'step', title: 'Delivers', sub: 'by 8 am', next: 'end', requirements: ['R5'] },
        { id: 'end', icon: 'done', lane: 'cafes', kind: 'end', title: 'Bread on the counter' },
      ],
    },
  },
};

const PHYSIO: PlanExample = {
  key: 'physio',
  name: 'Physio reminders',
  cards: [{ key: 'reminder-channel', status: 'answered' }, { key: 'rebooking', status: 'answered' }, { key: 'no-show-charge', status: 'open' }],
  sent: {
    shape: 'drafting',
    sections: {
      what: 'Reminders for a physio clinic\'s patients, so fewer appointments are missed.',
      who: 'A physio clinic\'s front desk and its patients.',
      done: 'Fewer empty slots each week, and no extra work for the front desk.',
      scope: '**In:** reminder texts, replies, moving an appointment, a follow-up after a no-show.\n\n**Out:** the booking system itself.',
      today: null,
      how: null,
    },
    requirements: [
      { id: 'R1', text: 'A patient gets a text two days before the appointment.' },
      { id: 'R2', text: 'A patient confirms by replying YES, or moves the appointment from a link.' },
      { id: 'R3', text: 'The front desk sees who confirmed on the day\'s list.' },
      { id: 'R4', text: 'After a no-show, the patient gets a kind text with a link to book again.' },
    ],
    assumptions: [
      { key: 'reminder-time', says: 'Reminders go out at 10 am.', on: 'R1', quote: 'two days before' },
      { key: 'yes-words', says: 'YES, Y and OK all count as yes.', on: 'R2', quote: 'replying YES' },
    ],
    ideas: [],
    flow: {
      lanes: [
        { id: 'desk', name: 'Front desk' },
        { id: 'app', name: 'Reminders', app: true },
        { id: 'patient', name: 'Patient' },
      ],
      steps: [
        { id: 'start', icon: 'flag', lane: 'desk', kind: 'start', title: 'Booked', next: 'wait' },
        { id: 'wait', icon: 'clock', behind: true, kind: 'step', title: 'Waits until two days before', next: 'remind', decidedBy: ['reminder-time'] },
        { id: 'remind', icon: 'message', lane: 'app', kind: 'step', title: 'Reminder text goes out', sub: 'two days before', next: 'reply', decidedBy: ['reminder-channel'], requirements: ['R1'] },
        { id: 'reply', icon: 'message', lane: 'patient', kind: 'decision', title: 'Patient replies', branches: [{ label: 'Confirms', to: 'read' }, { label: 'Moves it', to: 'move', side: true }], requirements: ['R2'] },
        // Moving it loops back to a new reminder: loops are fine.
        { id: 'move', icon: 'calendar', lane: 'patient', kind: 'step', title: 'Picks a new time', sub: 'from open slots', next: 'remind', decidedBy: ['rebooking'] },
        { id: 'read', icon: 'sync', behind: true, kind: 'step', title: 'The reply is read for you', next: 'confirmed', decidedBy: ['yes-words'] },
        { id: 'confirmed', icon: 'listcheck', lane: 'desk', kind: 'step', title: 'Shows as confirmed', sub: "on the day's list", next: 'came', requirements: ['R3'] },
        { id: 'came', icon: 'check', lane: 'desk', kind: 'decision', title: 'Did they come?', branches: [{ label: 'Yes', to: 'seen' }, { label: 'No-show', to: 'follow', side: true }] },
        { id: 'seen', icon: 'done', lane: 'patient', kind: 'end', title: 'Seen on time' },
        { id: 'follow', icon: 'message', lane: 'app', kind: 'step', title: 'A kind follow-up text', sub: 'the same day', next: 'charge', requirements: ['R4'] },
        { id: 'charge', icon: 'question', lane: 'desk', kind: 'step', title: 'Charge for the missed slot?', next: 'rebook', unsure: 'no-show-charge' },
        { id: 'rebook', icon: 'calendar', lane: 'patient', kind: 'end', title: 'Books again' },
      ],
    },
  },
};

/** Pantry Pal for a whole family: six lanes (the most a flow holds), the
 * decision and the steps behind the scenes of Pantry Pal's own flow, so its
 * road is taller than a 1440 by 900 window's large view at full size. The
 * mock planner draws it instead of Pantry Pal's after `/__plan-flow-tall`
 * (web/mock/plans.ts); it names the same cards and assumptions. */
export function pantryPalFamilyFlow(): Record<string, unknown> {
  return {
    lanes: [
      { id: 'you', name: 'You' },
      { id: 'app', name: 'Pantry Pal', app: true },
      { id: 'kids', name: 'The kids' },
      { id: 'partner', name: 'Your partner' },
      { id: 'shop', name: 'The corner shop' },
      { id: 'gran', name: 'Grandma' },
    ],
    steps: [
      { id: 'start', icon: 'flag', lane: 'you', kind: 'start', title: 'Running low', what: 'It starts the way it always does: one of you notices the oat milk is nearly gone.', next: 'add' },
      { id: 'add', icon: 'barcode', lane: 'you', kind: 'step', title: 'You add oat milk', sub: 'scan it or type it', what: 'You open Pantry Pal from your home screen and add oat milk. You signed in once with an emailed link, so there is no password.', next: 'save', unsure: 'sign-in', requirements: ['R3'] },
      { id: 'save', icon: 'list', lane: 'app', kind: 'step', title: 'It goes on the shared list', sub: 'one list for the family', what: 'Pantry Pal puts oat milk on the one list the whole family shares.', next: 'server', unsure: 'data-storage', requirements: ['R1'] },
      { id: 'server', icon: 'server', behind: true, kind: 'step', title: 'A small server keeps the list', sub: 'a coffee a month', what: 'The list lives on a small server, not on any one phone, so every phone shows the same thing.', next: 'buzz' },
      { id: 'buzz', icon: 'bell', lane: 'kids', kind: 'step', title: 'The kids see it too', sub: 'on the family tablet', next: 'see', decidedBy: ['quiet-buzz'] },
      { id: 'see', icon: 'eye', lane: 'partner', kind: 'step', title: 'Your partner sees it', sub: 'within a minute', what: "Your partner's phone shows oat milk on the list within a minute.", next: 'tick', decidedBy: ['sync-speed'], requirements: ['R2'] },
      { id: 'tick', icon: 'check', lane: 'partner', kind: 'step', title: 'They tick it off', sub: 'in the shop', what: 'In the shop, your partner opens the list and ticks oat milk off. One tap.', next: 'signal' },
      { id: 'signal', icon: 'signal', lane: 'partner', kind: 'decision', title: 'Signal in the shop?', what: 'Shops often have poor signal. Pantry Pal checks whether the tick can be sent now.', branches: [{ label: 'Yes', to: 'sync' }, { label: 'No signal', to: 'hold', side: true }], requirements: ['R4'] },
      { id: 'sync', icon: 'sync', behind: true, kind: 'step', title: 'Sync sends the tick', sub: 'takes a second', next: 'update' },
      { id: 'hold', icon: 'phone', lane: 'partner', kind: 'step', title: 'Their phone keeps the tick', sub: 'nothing is lost', what: 'No signal? Their phone keeps the tick safe, and they carry on.', next: 'retry', requirements: ['R4'] },
      { id: 'retry', icon: 'clock', behind: true, kind: 'step', title: 'It tries again', sub: 'every few seconds', next: 'update', decidedBy: ['retry-often'] },
      { id: 'update', icon: 'listcheck', lane: 'app', kind: 'step', title: 'The list updates', sub: 'for everyone', next: 'pack', decidedBy: ['newest-wins'] },
      { id: 'pack', icon: 'basket', lane: 'shop', kind: 'step', title: 'The shop packs the rest', sub: 'what was not ticked', next: 'home' },
      { id: 'home', icon: 'home', lane: 'gran', kind: 'step', title: 'Grandma sees it ticked off', sub: 'in big letters', next: 'end', requirements: ['R2'] },
      { id: 'end', icon: 'done', lane: 'you', kind: 'end', title: 'No doubles bought', what: 'One shared picture of the pantry, so nobody buys a double.' },
    ],
  };
}

/** Pantry Pal, Saturday bread and Physio reminders, in the demo's order. */
export const PLAN_EXAMPLES: readonly PlanExample[] = [PANTRY, BAKERY, PHYSIO];

/** An example as GC stores it, parsed with the real parser. */
export function exampleDocument(example: PlanExample): BlueprintDocument {
  return parseBlueprintDocument(example.sent, { previous: null, cards: example.cards });
}

/** Pantry Pal's build plan: five heists in three waves. Shared list and
 * Barcode scanning run first, at the same time; Quick add waits on both and
 * Live updates on Shared list; Offline ticks comes last. R3 is built by two
 * heists. */
export const PANTRY_BUILD: Readonly<Record<string, unknown>> = {
  heists: [
    {
      key: 'shared-list',
      title: 'Shared list',
      goal: 'One list on a small server that both phones open. Each of you signs in once with an emailed link; there is no password.',
      verify: 'Two people, signed in on two phones, add to the list and both see the same items.',
      covers: ['R1'],
    },
    {
      key: 'barcode-scanning',
      title: 'Barcode scanning',
      goal: "Scanning a barcode with the phone's camera finds the product's name, and a few typed letters suggest it.",
      verify: 'Scanning a packet of oat milk fills in "Oat milk"; typing "oat" suggests it.',
      covers: ['R3'],
    },
    {
      key: 'quick-add',
      title: 'Quick add',
      goal: 'Adding something takes one scan or a few typed letters, and it lands on the shared list.',
      verify: 'One scan puts oat milk on the list both phones show.',
      covers: ['R3'],
      after: ['shared-list', 'barcode-scanning'],
      because: 'it puts what you scan on the shared list',
    },
    {
      key: 'live-updates',
      title: 'Live updates',
      goal: 'A change made on one phone shows on the other within a minute, with a quiet buzz.',
      verify: 'An item added on one phone shows on the other within a minute.',
      covers: ['R2'],
      after: ['shared-list'],
      because: 'it sends each change to the list both phones share',
    },
    {
      key: 'offline-ticks',
      title: 'Offline ticks',
      goal: 'Ticking something off works with no signal: the phone keeps the tick and sends it when the signal returns.',
      verify: 'With the phone offline a tick stays; back online, the other phone shows it ticked.',
      covers: ['R4'],
      after: ['live-updates'],
      because: 'a tick made with no signal catches up through the same updates',
    },
  ],
};

/** Pantry Pal with no repository yet (#693, docs/PLAN-ROOM.md, "A plan
 * without a repository"): GC creates pantry-pal when the owner approves, and
 * the first heist sets it up; every other heist waits on it. */
export const PANTRY_NEW_REPO_BUILD: Readonly<Record<string, unknown>> = {
  heists: [
    {
      key: 'set-up',
      title: 'Set up the repository',
      goal: 'The new repository gets its test runner, a first test, and CI that runs the tests on every pull request, so each heist after it can be checked.',
      verify: 'CI runs the first test on this pull request, and it passes.',
      covers: [],
    },
    ...(PANTRY_BUILD['heists'] as readonly Record<string, unknown>[]).map((heist) => (heist['after'] === undefined
      ? { ...heist, after: ['set-up'], because: 'it needs the repository set up, with its tests and CI' }
      : heist)),
  ],
};

/** Pantry Pal's build plan in one heist: the smallest the waves view draws. */
export const PANTRY_ONE_HEIST_BUILD: Readonly<Record<string, unknown>> = {
  heists: [{
    key: 'whole-app',
    title: 'The whole app',
    goal: 'One shared list both phones open, with scanning, live updates and ticks that work with no signal.',
    verify: 'Two people on two phones add by scanning, see each other\'s changes within a minute, and tick things off in a shop with no signal.',
    covers: ['R1', 'R2', 'R3', 'R4'],
  }],
};

/** Each wave of a 30-heist Pantry Pal: title, requirement, and the index in
 * the wave before of what it waits for, with why. */
const WIDE_WAVES: readonly (readonly (readonly [string, string, readonly number[], string | null])[])[] = [
  [
    ['Accounts', 'R1', [], null],
    ['Shared list', 'R1', [], null],
    ['Barcode scanning', 'R3', [], null],
    ['Product names', 'R3', [], null],
    ['Home screen', 'R1', [], null],
    ['Settings', 'R1', [], null],
  ],
  [
    ['Sign-in link', 'R1', [0], 'it signs you in to your account'],
    ['Invite your partner', 'R1', [0, 1], 'your partner joins your list through your account'],
    ['Quick add', 'R3', [1, 2], 'it puts what you scan on the shared list'],
    ['Typed suggestions', 'R3', [3], 'it suggests from the product names'],
    ['Live updates', 'R2', [1], 'it sends each change to the list both phones share'],
    ['Item photos', 'R3', [2], 'a photo comes from the scan'],
    ['Categories', 'R1', [1], 'it sorts what is on the list'],
    ['Search', 'R1', [4], 'it starts from the home screen'],
  ],
  [
    ['Offline ticks', 'R4', [4], 'a tick made with no signal catches up through the same updates'],
    ['Undo', 'R2', [4], 'an undo travels like any change'],
    ['Sort by aisle', 'R1', [6], 'aisles come from the categories'],
    ['Quantities', 'R3', [2], 'you set how many as you add'],
    ['Notes on items', 'R2', [4], 'a note reaches the other phone with the item'],
    ['Dark mode', 'R1', [7], 'it changes every screen, search too'],
    ['Price memory', 'R3', [3], 'a price is kept with the suggested name'],
  ],
  [
    ['Shopping trips', 'R4', [0, 2], 'a trip collects the ticks you made in the shop'],
    ['Recipe ideas', 'R3', [3], 'ideas come from what you have'],
    ['Expiry reminders', 'R2', [4], 'a reminder rides on the notes'],
    ['Weekly summary', 'R1', [6], 'it adds up the week by price'],
    ['Shared history', 'R2', [1], 'history keeps every undo'],
  ],
  [
    ['Export the list', 'R1', [3], 'it writes out the week'],
    ['Widgets', 'R1', [0], 'a widget shows the next trip'],
    ['Push alerts', 'R2', [2], 'an alert carries the reminder'],
    ['Archive old items', 'R1', [4], 'it moves what the history no longer needs'],
  ],
];

const slug = (title: string): string => title.toLowerCase().replaceAll(/[^a-z0-9]+/gu, '-').replaceAll(/^-|-$/gu, '');

/** Pantry Pal's build plan in 30 heists over five waves, the most a build
 * plan holds (`BUILD_MAX_HEISTS`): the waves view at its fullest. */
export function pantryWideBuild(): Readonly<Record<string, unknown>> {
  const heists = WIDE_WAVES.flatMap((wave, index) => wave.map(([title, covers, after, because]) => ({
    key: slug(title),
    title,
    goal: `${title} in Pantry Pal, on both phones.`,
    verify: `Someone uses ${title.toLowerCase()} on their phone and it works as it says.`,
    covers: [covers],
    ...(after.length === 0 ? {} : { after: after.map((at) => slug(WIDE_WAVES[index - 1]![at]![0])), because }),
  })));
  if (heists.length !== BUILD_MAX_HEISTS) throw new Error(`pantryWideBuild: ${heists.length} heists, not ${BUILD_MAX_HEISTS}`);
  return { heists };
}

/** Pantry Pal settled: the owner answered both cards, so its dashed steps
 * are drawn as decided by them; the owner agreed to the requirements and
 * to how it is built; and it carries its build plan. */
export function pantryPalAgreedDocument(): Record<string, unknown> {
  const document = pantryPalDocument();
  const flow = document['flow'] as { readonly lanes: unknown; readonly steps: readonly Record<string, unknown>[] };
  return {
    ...document,
    shape: 'agreed',
    flow: {
      ...flow,
      steps: flow.steps.map((step) => {
        // Signing in decides the shared list too: both of you sign in to
        // open it. An answer is named on every step it decides.
        const also = step['id'] === 'save' ? ['sign-in'] : [];
        if (typeof step['unsure'] !== 'string') return also.length === 0 ? step : { ...step, decidedBy: [...((step['decidedBy'] as readonly string[] | undefined) ?? []), ...also] };
        const { unsure, ...rest } = step;
        return { ...rest, decidedBy: [...((rest['decidedBy'] as readonly string[] | undefined) ?? []), unsure, ...also] };
      }),
    },
    build: PANTRY_BUILD,
  };
}

/** Pantry Pal agreed, with no repository yet: its build starts by setting
 * one up. */
export function pantryPalNewRepoDocument(): Record<string, unknown> {
  return { ...pantryPalAgreedDocument(), build: PANTRY_NEW_REPO_BUILD };
}

export const PANTRY_AGREED: PlanExample = {
  key: 'pantry-agreed',
  name: 'Pantry Pal',
  cards: [{ key: 'data-storage', status: 'answered' }, { key: 'sign-in', status: 'answered' }],
  sent: pantryPalAgreedDocument(),
};

/** `count` characters of plain words, `tag` first so each text differs. */
function filler(tag: string, count: number): string {
  const words = `${tag} `.padEnd(count, 'abcdefghi ');
  return `${words.slice(0, count - 1)}.`;
}

/** `filler` for a name: it ends in a letter, as a heist's title does. */
function fillerName(tag: string, count: number): string {
  return `${filler(tag, count).slice(0, -1)}z`;
}

/**
 * The largest document the build plan allows: the most heists, each at the
 * longest title, goal, verify and reason, covering the most requirements
 * and waiting on the most heists, with every requirement at its longest.
 * "How it is built" is at its longest too, and "What is there today" takes
 * what is left of the Blueprint's whole allowance, so the document holds
 * exactly `BLUEPRINT_DOCUMENT_MAX_CHARS` characters of text: one character
 * more anywhere is refused.
 */
export function largestBuildDocument(): Record<string, unknown> {
  const requirementIds = Array.from({ length: BUILD_MAX_COVERS }, (_, index) => `R${index + 1}`);
  const requirements = requirementIds.map((id) => ({ id, text: filler(`Requirement ${id}`, BLUEPRINT_REQUIREMENT_MAX_CHARS) }));
  const keys = Array.from({ length: BUILD_MAX_HEISTS }, (_, index) => `heist-${index + 1}`);
  const heists = keys.map((key, index) => {
    const after = keys.slice(Math.max(0, index - BUILD_MAX_AFTER), index);
    return {
      key,
      title: fillerName(`Heist ${index + 1}`, BUILD_HEIST_TITLE_MAX_CHARS),
      goal: filler(`Goal ${index + 1}`, BUILD_HEIST_GOAL_MAX_CHARS),
      verify: filler(`Check ${index + 1}`, BUILD_HEIST_VERIFY_MAX_CHARS),
      covers: requirementIds,
      ...(after.length === 0 ? {} : { after, because: filler(`reason ${index + 1}`, BUILD_HEIST_BECAUSE_MAX_CHARS) }),
    };
  });
  const sections = { what: 'The largest build plan.', who: 'A test.', done: 'It fits.', scope: 'Everything.' };
  const used = Object.values(sections).reduce((total, text) => total + text.length, 0)
    + requirements.reduce((total, requirement) => total + requirement.text.length, 0)
    + heists.reduce((total, heist) => total + heist.title.length + heist.goal.length + heist.verify.length + (heist.because?.length ?? 0), 0);
  const rest = BLUEPRINT_DOCUMENT_MAX_CHARS - used;
  const how = Math.min(rest, BLUEPRINT_SECTION_MAX_CHARS);
  const today = rest - how;
  if (how < 1 || today < 1 || today > BLUEPRINT_SECTION_MAX_CHARS) {
    throw new Error(`largestBuildDocument: "how" and "today" would hold ${how} and ${today} characters; the limits changed, so change this fixture`);
  }
  return { shape: 'agreed', sections: { ...sections, today: filler('Today', today), how: filler('How', how) }, requirements, build: { heists } };
}
