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
 * ───────────────────────────────────────────────────────────────────────────────
 */

import {
  parseBlueprintDocument,
  type BlueprintCardRef,
  type BlueprintDocument,
} from '../../src/plans/blueprint-doc.js';

export interface PlanExample {
  readonly key: 'pantry' | 'bakery' | 'physio';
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

/** Pantry Pal, Saturday bread and Physio reminders, in the demo's order. */
export const PLAN_EXAMPLES: readonly PlanExample[] = [PANTRY, BAKERY, PHYSIO];

/** An example as GC stores it, parsed with the real parser. */
export function exampleDocument(example: PlanExample): BlueprintDocument {
  return parseBlueprintDocument(example.sent, { previous: null, cards: example.cards });
}
