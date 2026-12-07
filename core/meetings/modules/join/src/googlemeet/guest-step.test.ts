/**
 * Google Meet pre-join "Continue as guest" step (TC-4634).
 *
 * Some lobbies show a "Continue as guest" button before the name field renders. The name-field wait
 * presses it at most once per page, after the refusal check, and a total miss records the lobby's
 * button count and label bitmask — never label text, page text, URLs or exception text.
 *
 * No browser, no live meeting, no Google.
 *
 * Run: npx tsx src/googlemeet/guest-step.test.ts
 */
import { JSDOM } from 'jsdom';
import { pressContinueAsGuestIfPresent, waitForAnySelector, joinGoogleMeeting } from './join';
import {
  googleContinueAsGuestSelectors,
  googleNameInputSelectors,
  googleLobbyLabelVocabulary,
  googleJoinRefusedIndicators,
} from './selectors';

let passed = 0, failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name}${detail ? ` — ${detail}` : ''}`); failed++; }
}

// ── Captured structured logs ────────────────────────────────────────────────
// logJSON writes one JSON line per call through console.log; capture them while still printing test output.
const logs: string[] = [];
const realLog = console.log.bind(console);
console.log = (...args: unknown[]) => {
  const line = args.map(String).join(' ');
  if (line.startsWith('{')) { logs.push(line); return; }
  realLog(...args);
};
const events = (name: string) => logs.map((l) => { try { return JSON.parse(l); } catch { return null; } })
  .filter((e) => e && e.event === name);

// ── jsdom-backed lobby scan ─────────────────────────────────────────────────
// evaluateHandle runs the REAL findLobbyPrimaryCta against a jsdom document, so the label bitmask is
// produced by the shipped scan and vocabulary, not by the mock.
function mountLobby(buttons: string[]): void {
  const dom = new JSDOM(`<!doctype html><html lang="en"><body>${buttons.map((b) => `<button>${b}</button>`).join('')}</body></html>`);
  (dom.window.Element as any).prototype.getBoundingClientRect = function () {
    return { width: 120, height: 40, top: 0, left: 0, right: 120, bottom: 40, x: 0, y: 0, toJSON() { return {}; } };
  };
  (globalThis as any).document = dom.window.document;
}

const GUEST = googleContinueAsGuestSelectors[0];
const NAME = googleNameInputSelectors[0];

/** Minimal Playwright Page stand-in. `visible` may change between polls via onPoll. */
function mockPage(state: { visible: Set<string>; buttons?: string[]; onPoll?: (poll: number) => void }) {
  let polls = 0;
  const handle = (sel: string) => ({ __sel: sel, dispose: async () => {}, click: async () => {} });
  const page: any = {
    url: () => 'https://meet.google.com/abc-defg-hij',
    locator: (sel: string) => ({
      first: () => ({
        isVisible: async () => state.visible.has(sel),
        elementHandle: async () => (state.visible.has(sel) ? handle(sel) : null),
      }),
    }),
    waitForTimeout: async () => { polls++; state.onPoll?.(polls); await new Promise((r) => setTimeout(r, 1)); },
    screenshot: async () => {},
    evaluate: async () => ({ lang: 'en', nav: 'en-US' }),
    evaluateHandle: async (fn: any, opts: any) => {
      mountLobby(state.buttons || []);
      const r = fn(opts);
      return {
        getProperty: async (k: string) => ({
          jsonValue: async () => r[k],
          asElement: () => (k === 'el' ? r.el : null),
        }),
        dispose: async () => {},
      };
    },
  };
  return page;
}

/** Guard used by joinGoogleMeeting's name wait: press the guest step through the given click. */
const guestGuard = (page: any, click: (h: any, l: string) => Promise<void>) =>
  async () => { await pressContinueAsGuestIfPresent(page, click); };

(async () => {
  console.log('\n=== 1. Guest step before the name field → pressed once, then the name field resolves ===');
  {
    logs.length = 0;
    const state = { visible: new Set([GUEST]) };
    const clicks: string[] = [];
    const page = mockPage(state);
    const click = async (h: any, label: string) => { clicks.push(label); state.visible.delete(GUEST); state.visible.add(NAME); };
    const hit = await waitForAnySelector(page, googleNameInputSelectors, 5000, 'name input', undefined, false, guestGuard(page, click), true);
    check('the guest step is clicked exactly once', clicks.length === 1 && clicks[0] === 'continue_as_guest', `clicks=${clicks}`);
    const ev = events('join.guest_step');
    check('join.guest_step success:true is emitted', ev.length === 1 && ev[0].success === true && ev[0].level === 'info', JSON.stringify(ev));
    check('the name input resolves', hit.selector === NAME, hit.selector);
  }

  console.log('\n=== 2. Classic lobby without the guest step → inert ===');
  {
    logs.length = 0;
    const page = mockPage({ visible: new Set([NAME]) });
    let clicks = 0;
    const hit = await waitForAnySelector(page, googleNameInputSelectors, 5000, 'name input', undefined, false,
      guestGuard(page, async () => { clicks++; }), true);
    check('no click', clicks === 0);
    check('no join.guest_step event', events('join.guest_step').length === 0);
    check('the name input resolves', hit.selector === NAME);
    check('pressContinueAsGuestIfPresent returns false', (await pressContinueAsGuestIfPresent(page, async () => { clicks++; })) === false && clicks === 0);
  }

  console.log('\n=== 3. A sticky guest button is pressed at most once per page ===');
  {
    logs.length = 0;
    const state = { visible: new Set([GUEST]), onPoll: (n: number) => { if (n >= 5) state.visible.add(NAME); } };
    const page = mockPage(state);
    let clicks = 0;
    const hit = await waitForAnySelector(page, googleNameInputSelectors, 5000, 'name input', undefined, false,
      guestGuard(page, async () => { clicks++; }), true);
    check('one click across several polls', clicks === 1, `clicks=${clicks}`);
    check('the name input resolves once it appears', hit.selector === NAME);
    check('a direct second call on the same page does not click', (await pressContinueAsGuestIfPresent(page, async () => { clicks++; })) === false && clicks === 1);
    const other = mockPage({ visible: new Set([GUEST]) });
    let otherClicks = 0;
    check('a new page instance gets its own single press',
      (await pressContinueAsGuestIfPresent(other, async () => { otherClicks++; })) === true && otherClicks === 1);
  }

  console.log('\n=== 4. A failed click is logged without its text and the wait continues ===');
  {
    logs.length = 0;
    const page = mockPage({ visible: new Set([GUEST]) });
    let attempts = 0;
    let message = '';
    try {
      await waitForAnySelector(page, googleNameInputSelectors, 300, 'name input', undefined, false,
        guestGuard(page, async () => { attempts++; throw new Error('SYNTH_DETACHED_901 https://meet.google.com/secret-code'); }), true);
    } catch (e: any) { message = String(e?.message || e); }
    check('the failed click is attempted once, never retried', attempts === 1, `attempts=${attempts}`);
    const ev = events('join.guest_step');
    check('join.guest_step success:false is emitted', ev.length === 1 && ev[0].success === false && ev[0].level === 'warn', JSON.stringify(ev));
    const all = logs.join('\n');
    check('logs carry no exception text or URL', !/SYNTH_DETACHED_901|secret-code|https:/.test(all));
    check('the wait ends in a name-entry selector miss',
      /^code=selector_not_found\b/.test(message) && /step=name_entry/.test(message), message);
    check('the miss message carries no exception text or URL', !/SYNTH_DETACHED_901|secret-code|https:/.test(message));
  }

  console.log('\n=== 5. A name-field miss records button counts and the label bitmask, never label text ===');
  {
    logs.length = 0;
    const bit = (s: string) => googleLobbyLabelVocabulary.indexOf(s);
    check('vocabulary bits are unchanged (continue as guest = 3, sign in = 4)', bit('continue as guest') === 3 && bit('sign in') === 4);
    const page = mockPage({ visible: new Set(), buttons: ['Continue as guest', 'Sign in', 'Synth Private Btn 901', 'SYNTH_PRIVATE_BTN_901'] });
    // 'Synth Private Btn 901' is an unknown label (counted in label_other); 'SYNTH_PRIVATE_BTN_901' is
    // dropped by the scan's ligature filter (underscore). Neither may appear anywhere.
    let message = '';
    try {
      await waitForAnySelector(page, googleNameInputSelectors, 300, 'name input', undefined, false, undefined, true);
    } catch (e: any) { message = String(e?.message || e); }
    const mask = (1 << 3) | (1 << 4);
    check('static code, step and selector set',
      /^code=selector_not_found\b/.test(message) && /step=name_entry selector_set=guest_name/.test(message), message);
    check('candidate count, label mask and unknown-label count',
      new RegExp(`candidate_count=3 label_mask=${mask} label_other=1`).test(message), message);
    const miss = events('join.selector_miss');
    check('join.selector_miss carries the same counts',
      miss.length === 1 && miss[0].candidate_count === 3 && miss[0].label_mask === mask && miss[0].label_other === 1, JSON.stringify(miss));
    const leak = /SYNTH_PRIVATE_BTN_901|Synth Private|Continue as guest|Sign in|https:|abc-defg-hij/i;
    check('no label text or URL in the error', !leak.test(message));
    check('no label text or URL in the logs', !leak.test(logs.join('\n')));

    // Without recordButtonsOnMiss the scan is not run: counts stay at -1.
    let plain = '';
    try { await waitForAnySelector(page, googleNameInputSelectors, 300, 'name input'); } catch (e: any) { plain = String(e?.message || e); }
    check('default miss keeps -1 counts', /candidate_count=-1 label_mask=-1 label_other=-1/.test(plain), plain);
  }

  console.log('\n=== 6. The refusal check runs before the guest-step press ===');
  {
    // Direct: a guard that throws first means the press is never reached.
    const page = mockPage({ visible: new Set([GUEST]) });
    let clicks = 0;
    const err = await waitForAnySelector(page, googleNameInputSelectors, 5000, 'name input', undefined, false, async () => {
      await (async () => { throw new Error('refused'); })();
      await pressContinueAsGuestIfPresent(page, async () => { clicks++; });
    }, true).then(() => null, (e: unknown) => e);
    check('a throwing guard ends the wait', (err as Error | null)?.message === 'refused');
    check('…without the guest-step click', clicks === 0);

    // End to end: joinGoogleMeeting on a refused lobby that also shows the guest step.
    const clicked: string[] = [];
    const refusedPage: any = mockPage({ visible: new Set([GUEST, googleJoinRefusedIndicators[0]]) });
    refusedPage.goto = async () => {};
    refusedPage.bringToFront = async () => {};
    refusedPage.locator = (sel: string) => ({
      first: () => ({
        isVisible: async () => sel === GUEST || sel === googleJoinRefusedIndicators[0],
        elementHandle: async () => ({ click: async () => { clicked.push(sel); }, dispose: async () => {} }),
      }),
    });
    const joinErr = await joinGoogleMeeting(refusedPage, 'https://meet.google.com/abc-defg-hij', 'Vexa Bot',
      { platform: 'google_meet', uiInteractionMode: 'synthetic' } as any).then(() => null, (e: unknown) => e);
    check('joinGoogleMeeting rejects with the refusal', (joinErr as any)?.name === 'GoogleJoinRefusedError', String(joinErr));
    check('…and never presses the guest step', clicked.length === 0, `clicked=${clicked}`);
  }

  console.log('\n=== 7. Re-knock navigation resets the per-page guest-step guard ===');
  {
    logs.length = 0;
    let guestClicks = 0;
    let refusedOnCall = false;
    const retryPage: any = mockPage({ visible: new Set([GUEST]) });
    retryPage.goto = async () => { refusedOnCall = false; };
    retryPage.bringToFront = async () => {};
    retryPage.locator = (sel: string) => ({
      first: () => ({
        isVisible: async () => sel === GUEST || (refusedOnCall && sel === googleJoinRefusedIndicators[0]),
        elementHandle: async () => ({
          click: async () => {
            if (sel === GUEST) {
              guestClicks++;
              refusedOnCall = true;
            }
          },
          dispose: async () => {},
        }),
      }),
    });
    const cfg = { platform: 'google_meet', uiInteractionMode: 'synthetic' } as any;
    const err1 = await joinGoogleMeeting(retryPage, 'https://meet.google.com/abc-defg-hij', 'Vexa Bot', cfg).then(() => null, (e: unknown) => e);
    check('first navigation pressed guest step once before refusal', (err1 as any)?.name === 'GoogleJoinRefusedError' && guestClicks === 1, `clicks=${guestClicks}`);
    const err2 = await joinGoogleMeeting(retryPage, 'https://meet.google.com/abc-defg-hij', 'Vexa Bot', cfg).then(() => null, (e: unknown) => e);
    check('second navigation on same Page resets guard and presses once again', (err2 as any)?.name === 'GoogleJoinRefusedError' && guestClicks === 2, `clicks=${guestClicks}`);
  }

  console.log = realLog;
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
