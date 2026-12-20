/**
 * "How it works", drawn by Gru (owner 2026-12-20; docs/UI.md "How it works
 * in Gru's chat"). When the owner asks Gru how something works, Gru reads
 * the code, the docs or the board and draws it; a card in his chat opens it.
 * It is the Blueprint's diagram (./plan-flow.ts, `FlowDiagram`), so what the
 * owner learned there works the same here: the lanes, the road, the large
 * view, Play with its pick at a decision, behind the scenes on request, the
 * key, a step's panel.
 *
 * What is a plan's is left out: no dashed steps, no check or pen badges, no
 * versions or "changed since", no cards or assumptions a step came from, no
 * "Change this step", no deck. A step's panel says what the drawing says
 * about it (what happens, who does it, where it leads), with **Ask Gru about
 * this step**: the words go to Gru's chat as the owner's message about that
 * step (`about: {kind: 'explainer', id, step}`), and the panel says when
 * they went and offers the chat in one press. A refusal or a lost
 * connection keeps the words and says what happened. The view names, at its
 * foot, what Gru read to draw it and when he drew it.
 *
 * On the card the same diagram is the small still picture of the road (its
 * place in the Blueprint's column): a tap on it opens the large view, as
 * Open does.
 */

import '../styles/gru-flow.css';
import type { ExplainerDocument } from '../../../src/explainers/explainer-doc.js';
import type { FlowStep } from '../../../src/plans/blueprint-doc.js';
import { ASK_CONFIRM_WAIT_MS, EMPTY_ASK_LINE, UNCONFIRMED_LINE } from '../lib/for-you-ask.js';
import { ChatRefusedError, ChatUnavailableError, ChatUnconfirmedError } from '../lib/chat-client.js';
import { FlowDiagram, laneName, roadSummary, type PanelContent, type StepState, type Talk } from './plan-flow.js';
import { el } from './dom.js';

export interface GruFlowHooks {
  /** Send the owner's words about a step to Gru's chat now: resolves with
   * the server's stamp, or throws or rejects with why not (ChatClient.ask). */
  readonly ask: (text: string, step: FlowStep) => Promise<{ readonly at: string | null }>;
  /** "Go to the chat": the large view is put away; bring the chat into
   * view with the focus in it. */
  readonly toChat: () => void;
  /** Where the focus goes back to when what opened the view is gone (the
   * chat drew its card again meanwhile): this drawing's Open button now, or
   * null. */
  readonly home: () => HTMLElement | null;
  /** The large view was put away. */
  readonly closed?: () => void;
  /** How long "Sending to Gru…" stands before the panel says Gru has not
   * confirmed (default {@link ASK_CONFIRM_WAIT_MS}). */
  readonly confirmWaitMs?: number;
}

/** A road's step on a drawing, in the words of its panel. */
interface Lead {
  readonly label: string | null;
  readonly to: string;
}

/** The line at the view's foot: what Gru read, and when he drew it. */
export function drawnFromLine(drawing: Pick<ExplainerDocument, 'sources' | 'createdAt'>): string {
  const when = new Date(drawing.createdAt);
  const at = Number.isNaN(when.getTime())
    ? ''
    : ` · Gru drew it on ${when.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })} at ${when.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
  return `Drawn from: ${drawing.sources.join(', ')}${at}`;
}

/** The ask's failure in words, the words kept (the FOR YOU box's rule). */
function askFailure(error: unknown): string {
  if (error instanceof ChatRefusedError || error instanceof ChatUnavailableError || error instanceof ChatUnconfirmedError) return error.message;
  return 'Gru’s chat did not take the message, so nothing was sent.';
}

const sentence = (text: string): string => (/[.?!…]$/u.test(text) ? text : `${text}.`);

/** One drawing: its picture on a card, and its large view. */
export class GruFlow extends FlowDiagram {
  // Set right after the diagram is made: the heading is asked for while it is.
  private drawing: ExplainerDocument | null;
  private hooks: GruFlowHooks;
  private readonly from = el('p', 'gru-flow__from');

  constructor(mount: HTMLElement, drawing: ExplainerDocument, hooks: GruFlowHooks) {
    super(mount, false);
    this.drawing = drawing;
    this.hooks = hooks;
    this.root.classList.add('gru-flow');
    this.from.textContent = drawnFromLine(drawing);
    this.foot.append(this.from);
    this.drawFlow(drawing.flow);
  }

  get isOpen(): boolean {
    return this.large;
  }

  /** The large view, from `opener` (the card's Open or Play); `play`: it
   * opens already playing. */
  open(opener: HTMLElement | null, play = false): void {
    if (this.large || this.disposed) return;
    this.openLarge(opener);
    if (play) this.startPlaying();
  }

  /** A tap on the picture opens it as Open does: the focus comes back to Open. */
  protected override openLarge(opener: HTMLElement | null): void {
    super.openLarge(opener === this.largeButton ? this.hooks.home() : opener);
  }

  protected override closeLarge(returnFocus: boolean): void {
    const was = this.large;
    super.closeLarge(returnFocus);
    if (was) this.hooks.closed?.();
  }

  protected override homeFocus(): HTMLElement {
    return this.hooks.home() ?? super.homeFocus();
  }

  /** A drawing shows whole in the window when it can: Play, the road, a
   * decision's ways and the foot without scrolling (lead, round 2). */
  protected override wholeInWindow(): boolean {
    return true;
  }

  // ── What the layer says ──

  protected stateOf(step: FlowStep): StepState {
    return { dashed: false, chosen: false, sub: step.sub, laneKind: this.laneKind(step), changed: false };
  }

  protected headingText(): string {
    return this.drawing?.title ?? 'How it works';
  }

  protected paintAround(): void {
    const flow = this.flow!;
    const layout = this.layout!;
    this.headNote.replaceChildren(...flow.lanes.map((lane) => el('span', lane.app ? 'pp-chip pp-chip--rev' : 'pp-chip', lane.name)));
    this.paintKey([], flow.steps.some((step) => step.behind));
    this.alt.textContent = roadSummary(this.headingText(), flow, layout.graph, 0, layout.behind,
      this.large ? 'Each step follows as a button that opens what happens there.' : 'Open it to play it through and open each step.');
  }

  protected stepNotes(): readonly string[] {
    return [];
  }

  protected playWords(step: FlowStep, state: StepState): string {
    return sentence(`${step.title}${state.sub === null ? '' : ` (${state.sub})`}`);
  }

  protected panelContent(step: FlowStep): PanelContent {
    const graph = this.layout!.graph;
    const lane = laneName(this.flow!.lanes, step);
    const leads: Lead[] = (graph.out.get(step.id) ?? []).map((way) => ({ label: way.label, to: graph.steps.get(way.to)?.title ?? way.to }));
    return {
      key: [step, leads],
      lane,
      body: () => this.factsOf(step, lane, leads),
      talk: () => this.askBox(step),
    };
  }

  /** What the drawing says about a step: what happens, who does it, where it leads. */
  private factsOf(step: FlowStep, lane: string, leads: readonly Lead[]): HTMLElement[] {
    const kids: HTMLElement[] = [];
    if (step.behind) {
      const chips = el('div', 'plan-flow__p-chips');
      chips.append(el('span', 'pp-chip pp-chip--park', 'Behind the scenes'));
      kids.push(chips);
    }
    const title = el('h4', 'plan-flow__p-title', step.title);
    title.tabIndex = -1;
    kids.push(title);
    if (step.sub !== null) kids.push(el('p', 'plan-flow__p-sub', step.sub));
    if (step.what !== null) kids.push(el('p', 'plan-flow__p-what', step.what));
    if (step.behind) kids.push(el('p', 'plan-flow__p-note', 'Behind the scenes: you only see this step when you ask to.'));
    const facts = el('dl', 'gru-flow__facts');
    const row = (term: string, ...detail: (string | HTMLElement)[]): void => {
      const dd = el('dd', '');
      dd.append(...detail);
      facts.append(el('dt', 'lbl', term), dd);
    };
    row('Who does it', step.behind ? this.behindWho() : lane);
    if (step.kind === 'end') row('Where it leads', 'Here it ends.');
    else if (step.kind === 'decision') {
      const list = el('ul', 'gru-flow__ways');
      for (const lead of leads) {
        const item = el('li', '');
        item.append(el('b', '', lead.label ?? ''), ` → ${lead.to}`);
        list.append(item);
      }
      row('Where it leads', `It goes one of ${leads.length === 3 ? 'three' : 'two'} ways:`, list);
    } else if (leads[0] !== undefined) row('Where it leads', `Next: ${leads[0].to}`);
    kids.push(facts);
    return kids;
  }

  /** Who does a step behind the scenes: the app the drawing is about (its
   * own product's, not GC, when the owner asked about that), else nobody
   * named. */
  private behindWho(): string {
    const app = this.drawing?.flow.lanes.find((lane) => lane.app === true);
    return app === undefined ? 'Behind the scenes' : `${app.name}, behind the scenes`;
  }

  /** "Ask Gru about this step": the box, Ask Gru, and the line that says how it went. */
  private askBox(step: FlowStep): Talk {
    const wrap = el('div', 'plan-flow__talk gru-flow__ask');
    const box = el('textarea', 'plan-flow__talk-box');
    box.id = `${this.id}-ask-${step.id}`;
    const label = el('label', 'lbl', 'Ask Gru about this step');
    label.htmlFor = box.id;
    box.rows = 3;
    // No maxLength: a paste is never cut short in silence; the chat says
    // when it is too long, and the words stay.
    box.placeholder = `What do you want to know about “${step.title}”?`;
    box.value = this.drafts.get(step.id) ?? '';
    box.addEventListener('input', () => this.drafts.set(step.id, box.value));
    const ask = el('button', 'plan-flow__btn', 'Ask Gru');
    ask.type = 'button';
    ask.setAttribute('aria-label', `Ask Gru about: ${step.title}`);
    const toChat = el('button', 'plan-flow__btn plan-flow__btn--2 gru-flow__to-chat', 'Go to the chat');
    toChat.type = 'button';
    toChat.hidden = true;
    toChat.addEventListener('click', () => this.goToChat());
    const status = el('p', 'plan-flow__talk-status');
    status.setAttribute('role', 'status');
    status.id = `${box.id}-status`;
    box.setAttribute('aria-describedby', status.id);
    const acts = el('div', 'plan-flow__acts');
    acts.append(ask, toChat);
    wrap.append(label, box, acts, status);
    const talk: Talk = { stepId: step.id, wrap, box, buttons: [ask], status };
    ask.addEventListener('click', () => void this.send(talk, step, toChat));
    box.addEventListener('keydown', (event) => {
      // ⌘/Ctrl+Enter sends, as in the FOR YOU box and PLAN's.
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        void this.send(talk, step, toChat);
      }
    });
    return talk;
  }

  /** The words go to Gru's chat about this step. They are put away only
   * when they are still what the box holds; a failure keeps them. */
  private async send(talk: Talk, step: FlowStep, toChat: HTMLButtonElement): Promise<void> {
    if (talk.buttons.some((button) => button.disabled)) return;
    const text = talk.box.value.trim();
    if (text === '') {
      talk.status.textContent = EMPTY_ASK_LINE;
      talk.box.focus();
      return;
    }
    toChat.hidden = true;
    let settled: Promise<{ readonly at: string | null }>;
    try {
      settled = this.hooks.ask(text, step);
    } catch (error) {
      this.tell(talk, `Not sent: ${askFailure(error)} Your words are still here.`, { lead: `Your question about “${step.title}” was not sent: ${askFailure(error)}`, words: text });
      return;
    }
    for (const button of talk.buttons) button.disabled = true;
    talk.box.readOnly = true;
    talk.status.textContent = 'Sending to Gru…';
    // No ack and no refusal for a while (Gru's session may be starting):
    // say so plainly; a late ack still settles it.
    const wait = setTimeout(() => {
      if (talk.box.readOnly) talk.status.textContent = UNCONFIRMED_LINE;
    }, this.hooks.confirmWaitMs ?? ASK_CONFIRM_WAIT_MS);
    try {
      await settled;
      if ((this.drafts.get(step.id) ?? '').trim() === text) this.drafts.delete(step.id);
      if (talk.box.value.trim() === text) talk.box.value = '';
      this.tell(talk, 'Sent. Gru answers in the chat, under your question.', null);
      toChat.hidden = false;
    } catch (error) {
      this.tell(talk, `Not sent: ${askFailure(error)} Your words are still here.`, { lead: `Your question about “${step.title}” was not sent: ${askFailure(error)}`, words: text });
    } finally {
      clearTimeout(wait);
      talk.box.readOnly = false;
      for (const button of talk.buttons) button.disabled = false;
    }
  }

  /** Put the large view away and bring the chat into view. */
  private goToChat(): void {
    this.closeLarge(false);
    this.hooks.toChat();
  }
}
