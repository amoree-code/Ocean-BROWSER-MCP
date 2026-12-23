import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createResponseFilter, errorKind, normalizeArgs, reasonText, staleText, tidyErrorText } from '../bin/cli.mjs';

const line = (message) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`;
const reply = (filter, id, name, args, text, isError) => {
  filter.observeInput(line({ id, method: 'tools/call', params: { name, arguments: args } }));
  return JSON.parse(filter.transformOutput(line({ id, result: { content: [{ type: 'text', text }], isError } }))).result.content[0].text;
};

test('argument shapes with one meaning are fixed; a missing pageId never is', () => {
  assert.deepEqual(normalizeArgs('wait_for', { pageId: '7', text: 'Saved' }), { pageId: 7, text: ['Saved'] });
  assert.deepEqual(normalizeArgs('upload_file', { filePath: '/a' }), { filePaths: ['/a'] });
  assert.deepEqual(normalizeArgs('get_network_request', { pageId: 1, reqId: 4 }), { pageId: 1, reqid: 4 });
  assert.equal('pageId' in normalizeArgs('take_snapshot', {}), false);
  assert.deepEqual(normalizeArgs('fill', { pageId: 'x', value: '12' }), { pageId: 'x', value: '12' });
  assert.equal(normalizeArgs('list_pages', undefined), undefined);
});

test('a stale uid names its replacement only when there is exactly one', () => {
  const save = { role: 'button', name: 'Save' };
  const fresh = (...ids) => new Map(ids.map((id) => [id, save]));
  assert.match(staleText('1_1', save, fresh('2_0')), /now uid=2_0/);
  assert.match(staleText('1_1', save, fresh('2_0', '2_1')), /has 2 of button "Save": uid=2_0, uid=2_1\. Call take_snapshot/);
  assert.match(staleText('1_1', save, fresh()), /no longer on the page/);
  assert.match(staleText('1_1', undefined), /another page/);
});

test('a disabled element is never offered a way around', () => {
  assert.doesNotMatch(reasonText({ why: 'disabled' }, '1_1'), /evaluate_script/);
  assert.match(reasonText({ why: 'hidden', size: '1x1 px', label: 'I agree' }, '1_1'), /label: "I agree".*\["1_1"\]/);
});

test('errors: the browser prompt is named, internal paths are dropped, the kind is known', () => {
  const connect = 'Tool "new_page" timed out after 60000ms waiting for the browser connection to be established. The connection attempt will be retried automatically on the next tool call.';
  assert.match(tidyErrorText(connect), /Allow remote debugging/);
  assert.equal(errorKind('new_page', connect), 'connect');
  assert.equal(
    tidyErrorText("Error: x\nback (pptr:evaluateHandle;performEvaluation%20(file%3A%2F%2F%2FUsers%2Fme%2Fscript.js%3A233%3A73):6:61)"),
    'Error: x\nback (script:6:61)',
  );
  assert.equal(errorKind('click', 'Error: uid 1_1 is out of date: …'), 'stale-uid');
  assert.equal(errorKind('evaluate_script', "Error: Cannot read properties of null (reading 'click')"), 'script');
});

test('a line the size cap hid is not called unchanged later', () => {
  const env = { OCEAN_BROWSER_STATE_DIR: mkdtempSync(path.join(os.tmpdir(), 'obm-')), OCEAN_BROWSER_SNAPSHOT_MAX_CHARS: '3000' };
  const filter = createResponseFilter(env);
  const buttons = Array.from({ length: 40 }, (_, i) => `  uid=1_${i} button "B${i}"`);
  const hidden = '  uid=1_900 StaticText "Balance is 40"';
  const filler = Array.from({ length: 90 }, (_, i) => `  uid=1_${100 + i} StaticText "filler text ${i}"`);
  const big = ['## Latest page snapshot', ...buttons, hidden, ...filler].join('\n');
  assert.doesNotMatch(reply(filter, 1, 'take_snapshot', { pageId: 1 }, big), /Balance/);
  const later = reply(filter, 2, 'wait_for', { pageId: 1 }, ['## Latest page snapshot', ...buttons, hidden].join('\n'));
  assert.match(later, /changes only/);
  assert.match(later, /Balance is 40/);
});

test('saved files are private to the owner and the log holds the kind, not the text', () => {
  const dir = path.join(mkdtempSync(path.join(os.tmpdir(), 'obm-')), 'state');
  const filter = createResponseFilter({ OCEAN_BROWSER_STATE_DIR: dir });
  reply(filter, 1, 'click', { pageId: 1, uid: '1_1' }, 'Error: uid 1_1 is out of date: secret-name', true);
  const log = readFileSync(path.join(dir, 'usage.jsonl'), 'utf8');
  assert.equal(JSON.parse(log).kind, 'stale-uid');
  assert.doesNotMatch(log, /secret-name/);
  if (process.platform === 'win32') return;
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(path.join(dir, 'usage.jsonl')).mode & 0o777, 0o600);
});
