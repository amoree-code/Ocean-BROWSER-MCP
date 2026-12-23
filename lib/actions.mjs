// Makes a failed or misdirected action say why, so the agent does not retry blindly. From five
// weeks of real use: a click that "did not become interactive" was mostly a disabled button or a
// visually hidden checkbox, and a stale uid was mostly an element the page had re-rendered.
// Nothing here acts on its own: it never forces a click or retries one.
// - A click or fill that times out names the reason (disabled, hidden, off screen, covered, moving).
// - A stale uid is looked up by role and name in a fresh snapshot; the error gives the new uid.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { within } from './cursor.mjs';

const INSPECT_MS = 3_000;
const PROBE_MS = 300;
const FRESH_SNAPSHOT_MS = 5_000;
const MAX_KNOWN = 5_000;
const MAX_MATCHES = 5;
const short = (text, max = 60) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
const describe = ({ role, name }) => `${role} "${short(name)}"`;

// Runs in the page: why Puppeteer's locator kept waiting. It waits for the element to be
// enabled, in the viewport, still for two animation frames, and not covered at its center.
export async function inspectElement(node) {
  if (!node.isConnected) return { why: 'gone' };
  const el = node.nodeType === 1 ? node : node.parentElement;
  if (el.matches(':disabled')) return { why: 'disabled' };
  const box = () => el.getBoundingClientRect();
  const first = box();
  const label = el.labels?.[0]?.innerText;
  const size = `${Math.round(first.width)}x${Math.round(first.height)} px`;
  if (first.width <= 1 || first.height <= 1 || getComputedStyle(el).opacity === '0')
    return { why: 'hidden', size, label };
  const soon = (start, fallback) =>
    Promise.race([new Promise(start), new Promise((resolve) => setTimeout(resolve, 400, fallback))]);
  const visible = await soon((resolve) => {
    const observer = new IntersectionObserver((entries) => {
      observer.disconnect();
      resolve(entries[0].intersectionRatio > 0);
    });
    observer.observe(el);
  }, true);
  if (!visible) return { why: 'offscreen' };
  const now = box();
  const hit = el.getRootNode().elementFromPoint?.(now.x + now.width / 2, now.y + now.height / 2);
  const own = [el, ...(el.labels ?? [])];
  let up = hit;
  while (up && !own.includes(up)) up = up.assignedSlot ?? up.parentNode ?? up.host;
  if (hit && !up) return { why: 'covered', by: `<${hit.localName}${hit.id ? ` id="${hit.id}"` : ''}>` };
  const next = await soon((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(box()))));
  if (next && ['x', 'y', 'width', 'height'].some((side) => next[side] !== now[side])) return { why: 'moving' };
  return { why: 'unknown' };
}

export function reasonText(found, uid) {
  switch (found?.why) {
    case 'disabled':
      return 'It is disabled. Complete what it depends on (a required field, a pending request) before trying again.';
    case 'hidden':
      return `It is visually hidden (${found.size}), as pages do under a styled control${found.label ? ` (its label: "${short(found.label)}")` : ''}. Click the visible control instead, or call evaluate_script with args ["${uid}"] and function "(el) => el.click()".`;
    case 'offscreen':
      return 'It cannot be scrolled into view; a menu, drawer or scroll area holding it may be closed.';
    case 'covered':
      return `${short(found.by, 120)} covers it, so nothing was clicked. Close what is on top (a dialog, menu or banner), then retry.`;
    case 'moving':
      return 'It is still moving (an animation). Wait for the animation to end, then retry.';
    default:
      return 'It did not become clickable within 5 s. take_screenshot shows what is on the page.';
  }
}

// `fresh` maps uid → { role, name } for the page as it is now.
export function staleText(uid, old, fresh) {
  const lead = `uid ${uid} is out of date`;
  if (!old) return `${lead} or belongs to another page. Call take_snapshot with this pageId and use a uid from it.`;
  if (!old.name) return `${lead}: the page replaced that ${old.role}. Call take_snapshot for the current elements.`;
  if (!fresh) return `${lead}: the page replaced ${describe(old)}. Call take_snapshot for the current elements.`;
  const matches = [...fresh].filter(([, node]) => node.role === old.role && node.name === old.name).map(([id]) => id);
  if (!matches.length) return `${lead}: ${describe(old)} is no longer on the page. Call take_snapshot to see what replaced it.`;
  if (matches.length === 1) return `${lead}: the page re-rendered. ${describe(old)} is now uid=${matches[0]}; retry with that uid if it is still the one you mean.`;
  const more = matches.length > MAX_MATCHES ? ` and ${matches.length - MAX_MATCHES} more` : '';
  return `${lead}: the page re-rendered and has ${matches.length} of ${describe(old)}: uid=${matches.slice(0, MAX_MATCHES).join(', uid=')}${more}. Call take_snapshot to tell them apart.`;
}

// Patches the given upstream classes; separate from the import so tests can pass their own.
export function patchActions({ McpPage, TextSnapshot, isTimeout }) {
  // The element the page's current call acts on; calls on one page run one at a time.
  const targets = new WeakMap();
  const known = new WeakMap();

  const create = TextSnapshot.create;
  TextSnapshot.create = async function patchedCreate(page, ...rest) {
    const snapshot = await create.call(this, page, ...rest);
    const nodes = known.get(page) ?? new Map();
    known.set(page, nodes);
    for (const [uid, { role, name }] of snapshot.idToNode) {
      nodes.delete(uid);
      nodes.set(uid, { role, name });
    }
    for (const uid of nodes.keys()) {
      if (nodes.size <= Math.max(MAX_KNOWN, snapshot.idToNode.size)) break;
      nodes.delete(uid);
    }
    return snapshot;
  };

  const explainStale = async (page, uid) => {
    const old = known.get(page)?.get(uid);
    if (!old?.name) return staleText(uid, old);
    const fresh = await within(TextSnapshot.create(page, { verbose: page.textSnapshot?.verbose ?? false }), FRESH_SNAPSHOT_MS);
    // The uids the message names must resolve on the next call.
    if (fresh) page.textSnapshot = fresh;
    return staleText(uid, old, fresh?.idToNode);
  };

  // Every page tool starts with init; an element an earlier call only looked at is not its target.
  const init = McpPage.prototype.init;
  McpPage.prototype.init = function patchedInit(options, ...rest) {
    if (options?.emulateFocus !== false) targets.delete(this);
    return init.call(this, options, ...rest);
  };

  const getElementByUid = McpPage.prototype.getElementByUid;
  McpPage.prototype.getElementByUid = async function patchedGetElement(uid) {
    try {
      const handle = await getElementByUid.call(this, uid);
      // A removed element still resolves until it is garbage collected; acting on it only waits 5 s.
      if ((await within(handle.evaluate((node) => node.isConnected), PROBE_MS)) === false) {
        void handle.dispose().catch(() => {});
        throw new Error('detached');
      }
      targets.set(this, uid);
      return handle;
    } catch (error) {
      if (!this.textSnapshot) throw error;
      throw new Error(await explainStale(this, uid));
    }
  };

  const waitForEvents = McpPage.prototype.waitForEventsAfterAction;
  McpPage.prototype.waitForEventsAfterAction = async function patchedWait(...args) {
    try {
      return await waitForEvents.apply(this, args);
    } catch (error) {
      // Read now, not on entry: fill and fill_form look their elements up inside the action.
      const uid = targets.get(this);
      if (!uid || this.getDialog() || !(await isTimeout(error))) throw error;
      // The locator disposes the handle it was given when a press fails, so look with a new one.
      // Only a refused lookup means the element is gone; one that is late means a busy page.
      const lookup = getElementByUid.call(this, uid).then((handle) => ({ handle }), () => ({ gone: true }));
      const { handle, gone } = (await within(lookup, INSPECT_MS)) ?? {};
      const found = gone ? { why: 'gone' } : handle && (await within(handle.evaluate(inspectElement), INSPECT_MS));
      void handle?.dispose().catch(() => {});
      throw new Error(found?.why === 'gone' ? await explainStale(this, uid) : reasonText(found, uid));
    } finally {
      targets.delete(this);
    }
  };
}

export async function installActions(upstreamFile) {
  const load = (name) => import(pathToFileURL(path.join(path.dirname(upstreamFile), '..', name)).href);
  const [{ McpPage }, { TextSnapshot }, third] = await Promise.all(['McpPage.js', 'TextSnapshot.js', 'third_party/index.js'].map(load));
  // Upstream's bundle is minified, so its TimeoutError is known by class, not by name.
  const isTimeout = async (error) => error instanceof (await third.loadBrowser()).TimeoutError;
  patchActions({ McpPage, TextSnapshot, isTimeout });
}
