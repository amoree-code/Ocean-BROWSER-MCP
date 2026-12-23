import assert from 'node:assert/strict';
import { test } from 'node:test';
import { patchActions } from '../lib/actions.mjs';
import { compactTool, dietSnapshotText, relativeUrls } from '../bin/cli.mjs';

test('the shorter tool list keeps every argument, type, choice and requirement', () => {
  const uid = { type: 'string', description: 'The uid of an element on the page from the page content snapshot' };
  const tool = {
    name: 'evaluate_script',
    description: 'long',
    annotations: { readOnlyHint: false },
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        pageId: { type: 'number', description: 'Targets a specific page by ID.' },
        format: { type: 'string', enum: ['function', 'script'], description: 'long' },
        args: { type: 'array', items: uid, description: 'long' },
        timeout: { type: 'integer', minimum: -Number.MAX_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
        rate: { type: 'number', minimum: 1, maximum: 20, description: 'kept' },
      },
      required: ['pageId'],
      additionalProperties: false,
    },
  };
  const before = structuredClone(tool);
  const { inputSchema, annotations } = compactTool(tool);
  assert.deepEqual(tool, before);
  assert.deepEqual(annotations, before.annotations);
  assert.equal(inputSchema.$schema, undefined);
  assert.deepEqual(inputSchema.required, ['pageId']);
  assert.equal(inputSchema.additionalProperties, false);
  assert.deepEqual(inputSchema.properties.pageId, { type: 'number' });
  assert.deepEqual(inputSchema.properties.format.enum, ['function', 'script']);
  assert.deepEqual(inputSchema.properties.args.items, { type: 'string' });
  assert.deepEqual(inputSchema.properties.timeout, { type: 'integer' });
  assert.deepEqual(inputSchema.properties.rate, before.inputSchema.properties.rate);
  const upload = { type: 'string', description: 'The uid of the file input element or an element that will open file chooser' };
  assert.deepEqual(compactTool({ name: 'upload_file', inputSchema: { properties: { uid: upload } } }).inputSchema.properties.uid, upload);
  assert.deepEqual(compactTool({ name: 'unknown', description: 'x' }), { name: 'unknown', description: 'x' });
});

test('only links to the page\'s own site lose their origin', () => {
  const text = [
    'Navigated to http://a.test:81/x', '## Latest page snapshot',
    'uid=1_0 RootWebArea "Home" url="http://a.test:81/x"',
    '  uid=1_1 link "In" url="http://a.test:81/in?q=1"',
    '  uid=1_2 link "Port" url="http://a.test:8181/in"',
    '  uid=1_3 link "Out" url="https://b.test/"',
    '## Console', ' url="http://a.test:81/x"',
  ];
  const expected = text.with(3, '  uid=1_1 link "In" url="/in?q=1"');
  assert.equal(relativeUrls(text.join('\n')), expected.join('\n'));
  assert.equal(relativeUrls('no snapshot'), 'no snapshot');
});

test('a small page is diffed when that is shorter, and sent whole when it is not', () => {
  const body = Array.from({ length: 10 }, (_, i) => `  uid=1_${i} button "A button with a longer name ${i}"`);
  const text = (lines) => ['## Latest page snapshot', ...lines].join('\n');
  const next = body.with(4, '  uid=1_4 button "Changed"');
  const { text: diff } = dietSnapshotText(text(next), new Set(body));
  assert.match(diff, /changes only/);
  assert.match(diff, /Changed/);
  assert.ok(diff.length < text(next).length * 0.8);
  const mostly = body.map((line, i) => (i < 3 ? line : `${line} focused`));
  assert.equal(dietSnapshotText(text(mostly), new Set(body)).text, text(mostly));
});

test('a busy page is not reported as a stale uid', { timeout: 10_000 }, async () => {
  const timeout = new Error('timeout');
  let lookups = 0;
  const handle = { evaluate: async () => true, dispose: async () => {} };
  class McpPage {
    async init() {}
    getDialog() {}
    getElementByUid() {
      lookups += 1;
      return lookups === 1 ? Promise.resolve(handle) : new Promise(() => {}); // the second look never answers
    }
    async waitForEventsAfterAction() { throw timeout; }
  }
  class TextSnapshot {
    static async create() { return { idToNode: new Map([['1_1', { role: 'button', name: 'Save' }]]) }; }
  }
  patchActions({ McpPage, TextSnapshot, isTimeout: async (error) => error === timeout });
  const page = new McpPage();
  await TextSnapshot.create(page);
  await page.getElementByUid('1_1');
  await assert.rejects(page.waitForEventsAfterAction(), (error) => /did not become clickable/.test(error.message) && !/out of date/.test(error.message));
});
