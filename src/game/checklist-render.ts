import { shownText } from '../dispatch/line-safe.js';
import type { TestChecklistItemView, TestChecklistView } from './checklist-types.js';
import { CHECKLIST_RENDER_MAX_BYTES } from './checklist.js';

/** One plain line for an agent check: its state is never a silent tick. */
function agentLine(item: TestChecklistItemView): string {
  const marker = item.state === 'passed' ? '[x]' : item.state === 'planned' ? '[ ]' : item.state === 'stale' ? '[stale]' : '[ ]';
  const label = item.required ? item.label : `${item.label} (optional)`;
  const detail = item.detail === undefined ? '' : ` — ${item.detail}`;
  return `- ${marker} ${item.id}: ${shownText(label, 160)}${shownText(detail, 220)}`;
}

/** One plain line for an owner check: never shown as passed; a waiver names
 * its reason instead. */
function ownerLine(item: TestChecklistItemView): string {
  const state = item.state === 'waived'
    ? item.detail ?? 'waived by owner'
    : item.state === 'failed'
      ? item.detail ?? 'agent cannot tick an owner check'
      : item.state === 'planned'
        ? 'planned — you check this before merge'
        : 'waits for you';
  const label = item.required ? item.label : `${item.label} (optional)`;
  return `- [ ] ${item.id}: ${shownText(label, 160)} — ${shownText(state, 220)}`;
}

function changedLines(view: TestChecklistView): string[] {
  const lines: string[] = [];
  const { changed } = view;
  if (changed.title !== null) lines.push(`- ${shownText(changed.title, 200)}`);
  if (changed.planName !== null) lines.push(`- Plan: ${shownText(changed.planName, 160)}`);
  if (changed.goal !== null) lines.push(`- Goal: ${shownText(changed.goal, 260)}`);
  if (changed.requirementIds.length > 0) {
    lines.push(`- Requirements: ${shownText(changed.requirementIds.join(', '), 240)}`);
  }
  if (changed.verify.length > 0) {
    lines.push(`- Verify: ${shownText(changed.verify.join(' | '), 260)}`);
  }
  if (changed.areas.length === 0) {
    lines.push('- Areas: not decided yet (planned from the briefing; the frozen diff decides at review)');
  } else {
    for (const area of changed.areas) {
      const paths = area.paths.length === 0 ? '' : `: ${shownText(area.paths.join(', '), 220)}`;
      lines.push(`- ${shownText(area.label, 100)} (${area.count})${paths}`);
    }
  }
  return lines;
}

interface Section {
  readonly heading: string;
  readonly items: readonly string[];
}

/** Render the one checklist text every surface shows, in at most
 * CHECKLIST_RENDER_MAX_BYTES. Headings and the no-pass owner rule survive
 * truncation; omitted lines are counted, never silently dropped. */
export function renderChecklistText(view: TestChecklistView): string {
  const sections: Section[] = [
    { heading: 'What changed', items: changedLines(view) },
    { heading: 'Agent checks', items: view.agentItems.length === 0 ? ['- (none)'] : view.agentItems.map(agentLine) },
    { heading: 'Owner checks (you)', items: view.ownerItems.length === 0 ? ['- (none)'] : view.ownerItems.map(ownerLine) },
  ];
  const assemble = (current: readonly Section[]): string => current
    .flatMap((section, index) => [...(index === 0 ? [] : ['']), section.heading, ...section.items])
    .join('\n');
  const mutable = sections.map((section) => ({ heading: section.heading, items: [...section.items] }));
  const omitted = new Map<string, number>();
  const count = (block: string, amount: number): void => { omitted.set(block, (omitted.get(block) ?? 0) + amount); };
  let text = assemble(mutable);
  while (Buffer.byteLength(`${text}\n`, 'utf8') > CHECKLIST_RENDER_MAX_BYTES) {
    // Drop the last ordinary line of the last section that still has one.
    let removed = false;
    for (let index = mutable.length - 1; index >= 0; index -= 1) {
      const section = mutable[index]!;
      if (section.items.length > 1) {
        section.items.pop();
        count(section.heading, 1);
        removed = true;
        break;
      }
    }
    if (!removed) break;
    const withNotes = mutable.map((section) => {
      const missing = omitted.get(section.heading) ?? 0;
      const items = [...section.items];
      const prior = items.at(-1);
      const note = `- … ${missing} more line(s) omitted (bounded to ${CHECKLIST_RENDER_MAX_BYTES} bytes)`;
      if (missing === 0) return { heading: section.heading, items };
      if (prior !== undefined && prior.startsWith('- … ')) items[items.length - 1] = note;
      else items.push(note);
      return { heading: section.heading, items };
    });
    text = assemble(withNotes);
  }
  // Final hard guarantee: the budget is a requirement even for a hostile view.
  if (Buffer.byteLength(`${text}\n`, 'utf8') > CHECKLIST_RENDER_MAX_BYTES) {
    let cut = text;
    while (Buffer.byteLength(`${cut}\n`, 'utf8') > CHECKLIST_RENDER_MAX_BYTES) cut = cut.slice(0, -1);
    return `${cut}\n- … truncated (bounded to ${CHECKLIST_RENDER_MAX_BYTES} bytes)`;
  }
  return text;
}

/** A short PR / briefing section: the same renderer text topped by the
 * checklist source. */
export function renderChecklistSummary(view: TestChecklistView): string {
  const title = view.source === 'review' && view.headSha !== null
    ? `Game test checklist — frozen at ${view.headSha.slice(0, 12)}`
    : 'Game test checklist — planned';
  return `${title}\n\n${renderChecklistText(view)}`;
}
