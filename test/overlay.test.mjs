// What the owner sees and what the model pays for, against a throwaway headless Chrome.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fitSize, imageMax, shrinkImage } from '../bin/cli.mjs';
import { NO_CHROME, session } from '../test-support/session.mjs';

const PAGE = `<!doctype html><title>overlay</title><body style="font:16px system-ui">
<h1>Ocean test page</h1><p>Small text to read.</p>
<button style="position:absolute;left:300px;top:200px;width:120px;height:40px">Target</button>
<a href="/employees">Employees</a><a href="https://example.com/x">Elsewhere</a>
<iframe src="/frame" style="position:absolute;top:300px"></iframe>`;

// Runs in the page: where the pointer is and what the border looks like.
const LOOK = `() => {
  const pointer = document.querySelector('ocean-agent-pointer');
  const frame = document.querySelector('ocean-agent-frame');
  return JSON.stringify({ at: pointer?.style.transform, pointers: document.querySelectorAll('ocean-agent-pointer').length,
    pointer: pointer?.className, border: frame?.className, badge: frame?.textContent,
    inFrame: document.querySelector('iframe')?.contentDocument.querySelectorAll('ocean-agent-frame, ocean-agent-pointer').length });
}`;

describe('the overlay and the screenshots', { concurrency: true, skip: NO_CHROME }, () => {
  test("Ocean's pointer follows only Ocean, and the border stays on its tab", { timeout: 60_000 }, async () => {
    const { call, open, close } = await session({ shared: true, serve: (_, response) => response.setHeader('content-type', 'text/html').end(PAGE) });
    try {
      const page = await open();
      const run = async (source) => {
        const { text } = await call('evaluate_script', { pageId: page.pageId, function: source, waitForStableDom: false });
        return text;
      };
      const look = async () => JSON.parse(JSON.parse((await run(LOOK)).match(/"\{.*\}"/)[0]));

      assert.ok(!(await page.click('Target')).error);
      const clicked = await look();
      assert.equal(clicked.at, 'translate(360px, 220px)');
      assert.equal(clicked.pointers, 1);
      assert.match(clicked.badge, /^Ocean/);

      // The owner's hand: the same events the page gets from a real mouse.
      await run("() => { for (const type of ['mousemove', 'mousedown']) document.body.dispatchEvent(new MouseEvent(type, { clientX: 20, clientY: 30, bubbles: true })); }");
      assert.equal((await look()).at, clicked.at);

      // Still there after the bright phase: watched from the page, since every call lights it up.
      const rested = await run("() => new Promise((resolve) => setTimeout(() => resolve(document.querySelector('ocean-agent-frame').className + '|' + document.querySelector('ocean-agent-pointer').className), 3000))");
      assert.match(rested, /"on\|on( down)?"/);

      await call('navigate_page', { pageId: page.pageId, type: 'reload' });
      const reloaded = await look();
      assert.match(reloaded.border, /\bon\b/);
      assert.equal(reloaded.at, clicked.at);
      assert.equal(reloaded.inFrame, 0);

      // For a person to look at: OVERLAY_SHOT=<file> keeps the overlay in one screenshot.
      if (process.env.OVERLAY_SHOT) {
        await run('() => { window.__oceanAgent.hide = () => {}; }');
        const { content } = await call('take_screenshot', { pageId: page.pageId });
        writeFileSync(process.env.OVERLAY_SHOT, Buffer.from(content.find((item) => item.type === 'image').data, 'base64'));
      }
    } finally {
      await close();
    }
  });

  test("a tab that still has 0.3.0's overlay gets the new one", { timeout: 60_000 }, async () => {
    const old = `<script>
      const pointer = document.createElement('ocean-agent-pointer');
      document.documentElement.append(pointer);
      document.addEventListener('mousemove', (event) => { pointer.style.transform = 'translate(' + event.clientX + 'px, ' + event.clientY + 'px)'; }, true);
      window.__oceanAgent = { ping() {}, hide() {}, show() {} };
    </script>`;
    const { call, open, close } = await session({ shared: false, serve: (request, response) => response.setHeader('content-type', 'text/html').end(request.url === '/' ? PAGE + old : 'frame') });
    try {
      const page = await open();
      assert.ok(!(await page.click('Target')).error);
      const { text } = await call('evaluate_script', {
        pageId: page.pageId,
        waitForStableDom: false,
        function: `async () => {
          document.body.dispatchEvent(new MouseEvent('mousemove', { clientX: 20, clientY: 30, bubbles: true }));
          await new Promise((resolve) => setTimeout(resolve, 3000));
          const pointers = [...document.querySelectorAll('ocean-agent-pointer')];
          return [pointers.length, pointers[0].style.transform, document.querySelector('ocean-agent-frame').className].join('|');
        }`,
      });
      assert.match(text, /1\|translate\(360px, 220px\)\|on"/);
    } finally {
      await close();
    }
  });

  test('a 2x screenshot is scaled down inline and kept whole on disk', { timeout: 60_000, skip: process.platform !== 'darwin' && 'needs sips' }, async () => {
    const { call, open, close } = await session({ shared: false, serve: (_, response) => response.setHeader('content-type', 'text/html').end(PAGE) });
    try {
      const { pageId } = await open();
      const snapshot = (await call('take_snapshot', { pageId })).text;
      assert.match(snapshot, /RootWebArea "overlay" url="http:\/\/127/);
      assert.match(snapshot, /link "Employees" url="\/employees"/);
      assert.match(snapshot, /link "Elsewhere" url="https:\/\/example\.com\/x"/);

      await call('emulate', { pageId, viewport: '1754x1028x2' });
      const whole = await call('take_screenshot', { pageId, fullPage: true });
      assert.equal(shrinkImage(whole.content.find((item) => item.type === 'image'), 1399, { widthOnly: true }).from.width, 1400);

      const { content } = await call('take_screenshot', { pageId });
      const image = content.find((item) => item.type === 'image');
      assert.equal(image.mimeType, 'image/jpeg');
      assert.equal(shrinkImage(image, 1399).from.width, 1400);
      const [, file, size] = content.map((item) => item.text ?? '').join('\n').match(/Preview: (\S+) \(full size, (\S+)\)/);
      assert.equal(size, '3508x2056');
      assert.ok(existsSync(file));
      assert.equal(shrinkImage({ data: readFileSync(file).toString('base64') }).from.width, 3508);
    } finally {
      await close();
    }
  });
});

test('screenshots fit the limit; a full-page or element one is limited by width only', () => {
  assert.deepEqual(fitSize(3508, 2056, 1400), { width: 1400, height: 821 });
  assert.deepEqual(fitSize(1170, 2532, 1400), { width: 647, height: 1400 });
  assert.equal(fitSize(720, 3686, 1400, true), undefined);
  assert.deepEqual(fitSize(1440, 3000, 1400, true), { width: 1400, height: 2917 });
  assert.equal(fitSize(1280, 720, 1400), undefined);
  assert.equal(fitSize(3508, 2056, 0), undefined);
  assert.equal(imageMax({}), 1400);
  assert.equal(imageMax({ OCEAN_BROWSER_IMAGE_MAX: '0' }), 0);
  const broken = { type: 'image', data: 'AAAA' };
  assert.equal(shrinkImage(broken), undefined);
  assert.equal(shrinkImage(broken, 1400, { platform: 'linux' }), undefined);
});
