// The action messages and safety defaults against a real, throwaway headless Chrome (never the
// owner's browser). Skipped where Chrome is not installed; CHROME_PATH points at another build.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { NO_CHROME, session } from '../test-support/session.mjs';

const PAGE = `<!doctype html><title>probe</title><body>
<button onclick="this.textContent='Clicked'">Okay</button>
<button disabled>Send</button><input aria-label=Name><input aria-label=Locked disabled>
<input type=checkbox id=agree aria-label=Agree style="position:absolute;width:1px;height:1px;opacity:0;clip:rect(0,0,0,0)">
<input type=radio aria-label=Star style="position:absolute;width:0;height:0;margin:0;opacity:0">
<div style="position:fixed;top:-200px;left:0"><button>Offscreen</button></div>
<div style="position:relative;width:120px;height:30px"><button style="width:120px;height:30px">Covered</button><div id=cover style="position:absolute;inset:0"></div></div>
<label>Terms <input type=checkbox aria-label=Terms></label>
<button><span style="pointer-events:none">Inner</span></button>
<button onclick="alert('hi')">Alert</button>
<button onclick="box.innerHTML='<button>Save</button>'">Rerender</button><div id=box><button>Save</button></div>
<x-host></x-host><button id=mv style="position:relative;display:block;margin-top:40px">Moving</button>
<script>
document.querySelector('x-host').attachShadow({mode:'open'}).innerHTML='<button>Shadow</button>';
if(location.search){let i=0;(function f(){mv.style.left=(i++%200)+'px';requestAnimationFrame(f)})()}
</script>`;

describe('a real browser', { concurrency: true, skip: NO_CHROME }, () => {
  for (const shared of [true, false])
    test(`actions explain themselves (${shared ? 'shared daemon' : 'in process'})`, { timeout: 60_000 }, async () => {
      const { call, open, close } = await session({ shared, serve: (_, response) => response.setHeader('content-type', 'text/html').end(PAGE) });
      try {
        const page = await open();
        const waits = await Promise.all([open(), open(), open(), open(), open(), open('?moving'), open(), open()]);
        // Clicks that must stay plain successes: no false reason.
        for (const name of ['Okay', 'Terms', 'Inner', 'Shadow']) {
          const { error, text } = await page.click(name);
          assert.ok(!error && /^Successfully clicked/.test(text), `${name}: ${text}`);
        }
  
        const stale = page.uid('Save');
        await page.click('Rerender');
        const old = await call('click', { pageId: page.pageId, uid: stale });
        assert.ok(old.error);
        const next = old.text.match(/button "Save" is now uid=(\S+);/)?.[1];
        assert.ok(next, old.text);
        const retried = await call('click', { pageId: String(page.pageId), uid: next });
        assert.ok(!retried.error, retried.text);
  
        // Each of these waits upstream's 5 s, so each has its own tab.
        const cases = [['Send', /It is disabled/], ['Agree', /visually hidden \(1x1 px\)/], ['Star', /visually hidden \(0x0 px\)/], ['Offscreen', /cannot be scrolled into view/], ['Covered', /<div id="cover"> covers it/], ['Moving', /still moving/]];
        const field = (i, tool, args) =>
          call(tool, { pageId: waits[i].pageId, ...args }).then(({ error, text }) => assert.ok(error && /It is disabled/.test(text), `${tool}: ${text}`));
        await Promise.all([
          field(6, 'fill', { uid: waits[6].uid('Locked'), value: 'x' }),
          field(7, 'fill_form', { elements: [{ uid: waits[7].uid('Name'), value: 'ok' }, { uid: waits[7].uid('Locked'), value: 'x' }] }),
          ...cases.map(async ([name, expected], i) => {
            const { error, text } = await waits[i].click(name);
            assert.ok(error && expected.test(text), `${name}: ${text}`);
          }),
        ]);
        // The way out the "hidden" message offers works.
        const agreed = await call('evaluate_script', { pageId: waits[1].pageId, args: [waits[1].uid('Agree')], function: '(el) => { el.click(); return el.checked; }' });
        assert.match(agreed.text, /true/);
  
        const dialog = await page.click('Alert');
        assert.ok(!dialog.error && /dialog/.test(dialog.text), dialog.text);
        await call('handle_dialog', { pageId: page.pageId, action: 'accept' });
      } finally {
        await close();
      }
    });

  test('the safety defaults and wrapper patches hold on the pinned upstream', { timeout: 60_000 }, async () => {
    const serve = (request, response) => {
      response.setHeader('content-type', 'text/html');
      if (request.url === '/slow') return setTimeout(() => response.end('<title>slow</title>late'), 12_000);
      if (request.url === '/api') response.setHeader('set-cookie', 'sid=SECRET-COOKIE');
      return response.end('<title>home</title><button>One</button>');
    };
    const { call, open, url, close } = await session({ shared: true, serve, extra: { OCEAN_BROWSER_BLOCKED: '*://*:*/blocked*' } });
    try {
      const { pageId } = await open();
      const slow = await open();
      const evaluate = (source) => call('evaluate_script', { pageId, function: source });
      const late = call('navigate_page', { pageId: slow.pageId, type: 'url', url: `${url}slow` });

      assert.match((await evaluate('() => typeof window.__oceanAgent')).text, /object/);

      await evaluate("async () => { for (let i = 0; i < 2; i += 1) await fetch('/api', { headers: { authorization: 'Bearer SECRET-TOKEN' } }); }");
      const requests = await call('list_network_requests', { pageId });
      const ids = [...requests.text.matchAll(/reqid=(\d+) .*\/api/g)].map((match) => Number(match[1]));
      assert.equal(ids.length, 2, requests.text);
      const detail = (await call('get_network_request', { pageId, reqid: ids[1] })).text;
      assert.match(detail, /authorization/i);
      assert.doesNotMatch(detail, /SECRET/);

      const thrown = await evaluate("async () => {\n  const missing = document.querySelector('.none');\n  const back = () => missing.click();\n  back();\n}");
      assert.ok(thrown.error, thrown.text);
      assert.doesNotMatch(thrown.text, /%2F|node_modules/);

      const file = await call('navigate_page', { pageId, type: 'url', url: 'file:///etc/hosts' });
      assert.doesNotMatch(file.text, /Successfully navigated/);
      const blocked = await call('navigate_page', { pageId, type: 'url', url: `${url}blocked` });
      assert.doesNotMatch(blocked.text, /Successfully navigated/);

      // An element an earlier call only looked at is not blamed for a later timeout.
      const again = await open();
      await call('take_screenshot', { pageId: again.pageId, uid: again.uid('One') });
      const timedOut = await call('navigate_page', { pageId: again.pageId, type: 'url', url: `${url}slow`, timeout: 1000 });
      assert.doesNotMatch(timedOut.text, /Successfully navigated|clickable|disabled|covers|moving/);

      // 12 s is past upstream's 10 s and within this package's 30 s.
      assert.match((await late).text, /Successfully navigated/);
    } finally {
      await close();
    }
  });
});
