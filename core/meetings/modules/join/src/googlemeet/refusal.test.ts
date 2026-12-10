/**
 * The re-knock loop for Meet refusing a knock ("You can't join this video call", refusal.ts).
 * Ported from upstream Vexa-ai/vexa#1921 for TC-2443, plus the fork's abort and structured-log cases.
 *
 * Meet's refusal is flaky (upstream join harness, 29 Oct 2026: every refused bot got through on its
 * second or third knock), so a refused knock is retried up to GOOGLE_JOIN_MAX_KNOCKS within the same
 * lobby budget. Anything else ends the loop untouched.
 *
 * Run: npx tsx src/googlemeet/refusal.test.ts
 */
import {
  knockUntilGoogleAccepts, GoogleJoinRefusedError, GOOGLE_JOIN_MAX_KNOCKS, GOOGLE_JOIN_REFUSED,
  watchGoogleJoinRefusal, throwIfGoogleJoinRefused,
  GoogleKnockExpiredError, GOOGLE_MEET_MAX_REQUESTS,
} from './refusal';
import { AdmissionError } from '../shared/admission';
import { waitForAnySelector, waitForLobbyCta } from './join';

let passed = 0, failed = 0;
function check(name: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name}${detail ? ` (${detail})` : ''}`); failed++; }
}

const page: any = {};
const refused = () => new GoogleJoinRefusedError('CreateMeetingDevice answered HTTP 403', 1, 'CreateMeetingDevice');

/** Run `fn` while capturing the structured events it logs. */
async function captureEvents<T>(fn: () => Promise<T>): Promise<{ result: T | unknown; events: any[] }> {
  const events: any[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    if (args.length === 1 && typeof args[0] === 'string') {
      try {
        const record = JSON.parse(args[0]);
        if (record?.event) { events.push(record); return; }
      } catch { /* not a structured line */ }
    }
    original(...args);
  };
  try {
    const result = await fn().catch((e) => e);
    return { result, events };
  } finally {
    console.log = original;
  }
}

(async () => {
  console.log('\n=== knockUntilGoogleAccepts ===');

  // Refused, refused, then the host's lobby admits: three knocks, admitted.
  {
    let knocks = 0;
    const got = await knockUntilGoogleAccepts(page, 60_000, async () => {
      knocks++;
      if (knocks < 3) throw refused();
      return true;
    });
    check('refused twice, then admitted → admitted on knock 3', got === true && knocks === 3, `got=${got} knocks=${knocks}`);
  }

  // Refused every time: stops at the bound and says how many knocks Meet refused.
  {
    let knocks = 0;
    const err = await knockUntilGoogleAccepts(page, 60_000, async () => { knocks++; throw refused(); }).catch((e) => e);
    check(`refused every knock → stops after ${GOOGLE_JOIN_MAX_KNOCKS}`, knocks === GOOGLE_JOIN_MAX_KNOCKS, `knocks=${knocks}`);
    check('… typed denial', err instanceof GoogleJoinRefusedError && err.outcome === 'denial', String(err));
    check('… message names the refusal and the knock count',
      err?.message?.startsWith(`${GOOGLE_JOIN_REFUSED}: Google Meet refused the join on ${GOOGLE_JOIN_MAX_KNOCKS} of ${GOOGLE_JOIN_MAX_KNOCKS} knocks`) &&
      /never received a request/.test(err.message), err?.message);
    check('… keeps the refusing call', err?.call === 'CreateMeetingDevice', String(err?.call));
  }

  // A host denial, a lobby timeout, a crash or a cancelled join is not re-knocked.
  const abort = new AbortController();
  abort.abort(new Error('join cancelled by the orchestrator'));
  for (const [label, e] of [
    ['host denial', new AdmissionError('denial', 'Bot admission was rejected by meeting admin')],
    ['lobby timeout', new AdmissionError('lobby_timeout', 'still in the waiting room')],
    ['crash', new Error('Target page, context or browser has been closed')],
    ['cancelled join', abort.signal.reason],
  ] as const) {
    let knocks = 0;
    const err = await knockUntilGoogleAccepts(page, 60_000, async () => { knocks++; throw e; }).catch((x) => x);
    check(`${label} → one knock, error passed through unchanged`, knocks === 1 && err === e, `knocks=${knocks}`);
  }

  // Re-knocks share the issued lobby budget; an exhausted budget ends the loop.
  {
    let clock = 0;
    const budgets: number[] = [];
    const err = await knockUntilGoogleAccepts(page, 30_000, async (remaining) => {
      budgets.push(remaining);
      clock += 20_000;
      throw refused();
    }, () => clock).catch((x) => x);
    check('re-knock gets the remaining budget, not a fresh one', budgets[0] === 30_000 && budgets[1] === 10_000, JSON.stringify(budgets));
    check('… and the loop stops when the budget is spent', budgets.length === 2 && err instanceof GoogleJoinRefusedError, `knocks=${budgets.length}`);
  }

  // Admitted on the first knock: no re-knock.
  {
    let knocks = 0;
    const got = await knockUntilGoogleAccepts(page, 60_000, async () => { knocks++; return true; });
    check('admitted on knock 1 → one knock', got === true && knocks === 1, `knocks=${knocks}`);
  }

  // Every refused knock leaves one structured event that the bot's log sanitizer keeps (no free text).
  {
    let knocks = 0;
    const { result, events } = await captureEvents(() => knockUntilGoogleAccepts(page, 60_000, async () => {
      knocks++;
      if (knocks === 1) throw refused();
      if (knocks === 2) throw new GoogleJoinRefusedError('Meet showed "You can\'t join this video call"');
      return true;
    }));
    const refusedEvents = events.filter((e) => e.event === 'join.refused');
    check('two refused knocks → two join.refused events, then admitted', result === true && refusedEvents.length === 2, JSON.stringify(events));
    check('… each names the knock, the bound and the refusing call by static code',
      refusedEvents[0]?.attempt === 1 && refusedEvents[0]?.attempts_max === GOOGLE_JOIN_MAX_KNOCKS &&
      refusedEvents[0]?.refused_call === 'create_meeting_device' && refusedEvents[0]?.error_code === 'join_refused' &&
      refusedEvents[1]?.attempt === 2 && refusedEvents[1]?.refused_call === 'refusal_screen',
      JSON.stringify(refusedEvents));
  }

  console.log('\n=== the network signal ===');

  // throwIfGoogleJoinRefused carries the call the response listener saw.
  {
    const listeners: ((r: any) => void)[] = [];
    const blank: any = {
      on: (ev: string, fn: (r: any) => void) => { if (ev === 'response') listeners.push(fn); },
      locator: () => ({ first: () => ({ isVisible: async () => false }) }),
    };
    watchGoogleJoinRefusal(blank);
    watchGoogleJoinRefusal(blank); // idempotent per page
    check('the listener attaches once per page', listeners.length === 1, `listeners=${listeners.length}`);
    for (const fn of listeners) fn({ status: () => 403, url: () => 'https://meet.google.com/$rpc/google.rtc.meetings.v1.MeetingSpaceService/ResolveMeetingSpace' });
    const err = await throwIfGoogleJoinRefused(blank, 'lobby, name input').catch((e) => e);
    check('ResolveMeetingSpace 403 → typed refusal carrying the call', err instanceof GoogleJoinRefusedError && err.call === 'ResolveMeetingSpace', `${err?.name} ${err?.call}`);
  }

  console.log('\n=== the lobby waits ===');

  // The lobby waits stop on a refusal instead of running out their 120 s / 60 s budget (the pre-click
  // refusal: ResolveMeetingSpace 403 while the bot still waits for the name field, TC-2443).
  {
    const blank: any = {
      locator: () => ({ first: () => ({ isVisible: async () => false }) }),
      waitForTimeout: async () => {},
      screenshot: async () => {},
    };
    let polls = 0;
    const guard = async () => { if (++polls >= 3) throw refused(); };
    const t = Date.now();
    const nameErr = await waitForAnySelector(blank, ['input[type="text"]'], 120_000, 'name input', undefined, false, guard).catch((e) => e);
    check('name-input wait ends on the refusal guard, typed', nameErr instanceof GoogleJoinRefusedError && polls === 3 && Date.now() - t < 5_000, `${nameErr?.name} polls=${polls}`);
    polls = 0;
    const ctaErr = await waitForLobbyCta(blank, ['button:has-text("Ask to join")'], 60_000, 'join button', undefined, true, guard).catch((e) => e);
    check('join-button wait ends on the refusal guard, typed', ctaErr instanceof GoogleJoinRefusedError && polls === 3, `${ctaErr?.name} polls=${polls}`);
  }

  // A cancelled join still wins over the guard: the abort is checked first on every poll.
  {
    const blank: any = {
      locator: () => ({ first: () => ({ isVisible: async () => false }) }),
      waitForTimeout: async () => {},
      screenshot: async () => {},
    };
    const cancelled = new AbortController();
    cancelled.abort(new Error('join cancelled by the orchestrator'));
    let guarded = 0;
    const err = await waitForAnySelector(blank, ['input[type="text"]'], 120_000, 'name input', cancelled.signal, false, async () => { guarded++; throw refused(); }).catch((e) => e);
    check('aborted join → the abort, not a refusal', err === cancelled.signal.reason && guarded === 0, `${err?.name} guarded=${guarded}`);
  }

  console.log('\n=== Meet ended the request unanswered: ask again while the budget lasts ===');

  const expired = () => new GoogleKnockExpiredError('Meet showed "No one responded to your request to join the call"');
  const stillWaiting = () => new AdmissionError('lobby_timeout', 'Bot is still in the Google Meet waiting room after timeout — host did not admit');

  // Expired at 600 s, then the host admits the second request.
  {
    let clock = 0;
    const budgets: number[] = [];
    const got = await knockUntilGoogleAccepts(page, 900_000, async (remaining) => {
      budgets.push(remaining);
      if (budgets.length === 1) { clock += 600_000; throw expired(); }
      clock += 30_000;
      return true;
    }, () => clock);
    check('expired at 600 s, then admitted → admitted on request 2', got === true && budgets.length === 2, `got=${got} knocks=${budgets.length}`);
    check('… request 2 gets the 300 s left, not a fresh budget', budgets[1] === 300_000, JSON.stringify(budgets));
  }

  // Expired, then nobody answers request 2 either: our own budget ends it, and the verdict says when
  // each request was open.
  {
    let clock = 0;
    let knocks = 0;
    const err = await knockUntilGoogleAccepts(page, 900_000, async (remaining) => {
      knocks++;
      if (knocks === 1) { clock += 600_000; throw expired(); }
      clock += remaining;
      throw stillWaiting();
    }, () => clock).catch((e) => e);
    check('expired, then budget ran out → two requests, lobby_timeout', knocks === 2 && err instanceof AdmissionError && err.outcome === 'lobby_timeout', `knocks=${knocks} ${err?.outcome}`);
    check('… names both requests and their times',
      err?.message === 'Bot is still in the Google Meet waiting room after timeout — host did not admit; 2 join requests: 1) 00:00:00Z–00:10:00Z ended by Meet, 2) 00:10:00Z–00:15:00Z lobby budget ran out',
      err?.message);
  }

  // Under 60 s of budget left when Meet ends the request: no new request.
  {
    let clock = 0;
    let knocks = 0;
    const err = await knockUntilGoogleAccepts(page, 650_000, async () => { knocks++; clock += 600_000; throw expired(); }, () => clock).catch((e) => e);
    check('expired with 50 s left → no new request', knocks === 1 && err?.outcome === 'lobby_timeout', `knocks=${knocks}`);
    check('… the verdict keeps Meet\'s expiry words and says why it stopped',
      /^Google Meet ended the join request, nobody admitted the bot: .*; 1 join request: 1\) 00:00:00Z–00:10:00Z ended by Meet; not asking again: 50 s of the lobby budget left$/.test(err?.message ?? ''), err?.message);
  }

  // Meet ending a request within 2 minutes is not its 10-minute expiry: never a loop of requests.
  {
    let clock = 0;
    let knocks = 0;
    const err = await knockUntilGoogleAccepts(page, 900_000, async () => { knocks++; clock += 20_000; throw expired(); }, () => clock).catch((e) => e);
    check('ended after 20 s → no new request (no tight loop)', knocks === 1 && /not asking again: Meet ended it after 20 s$/.test(err?.message ?? ''), `knocks=${knocks} ${err?.message}`);
  }

  // A long budget: at most GOOGLE_MEET_MAX_REQUESTS requests.
  {
    let clock = 0;
    let knocks = 0;
    const err = await knockUntilGoogleAccepts(page, 3_600_000, async () => { knocks++; clock += 600_000; throw expired(); }, () => clock).catch((e) => e);
    check(`1 h budget, every request expires → ${GOOGLE_MEET_MAX_REQUESTS} requests, then stop`, knocks === GOOGLE_MEET_MAX_REQUESTS && new RegExp(`not asking again: ${GOOGLE_MEET_MAX_REQUESTS} requests made$`).test(err?.message ?? ''), `knocks=${knocks} ${err?.message}`);
  }

  // A host denial or an unsolved captcha on the second request ends it there: never asked again.
  for (const [label, e] of [
    ['host denial', new AdmissionError('denial', 'Bot admission was rejected by meeting admin')],
    ['captcha', new AdmissionError('denial', 'Bot faced a reCAPTCHA challenge that went unsolved for 120s alongside a rejection screen')],
  ] as const) {
    let clock = 0;
    let knocks = 0;
    const err = await knockUntilGoogleAccepts(page, 900_000, async () => {
      knocks++;
      if (knocks === 1) { clock += 600_000; throw expired(); }
      clock += 40_000;
      throw e;
    }, () => clock).catch((x) => x);
    check(`expired, then ${label} → two requests, denial`, knocks === 2 && err instanceof AdmissionError && err.outcome === 'denial', `knocks=${knocks} ${err?.outcome}`);
    check(`… ${label} message kept, requests named`, err?.message === `${e.message}; 2 join requests: 1) 00:00:00Z–00:10:00Z ended by Meet, 2) 00:10:00Z–00:10:40Z denied`, err?.message);
  }

  // A typed subclass after an expiry passes as it is: the embedder checks its type.
  {
    class TypedError extends AdmissionError { constructor() { super('join_failure', 'typed'); } }
    const typed = new TypedError();
    let clock = 0;
    let knocks = 0;
    const err = await knockUntilGoogleAccepts(page, 900_000, async () => {
      knocks++;
      if (knocks === 1) { clock += 600_000; throw expired(); }
      throw typed;
    }, () => clock).catch((x) => x);
    check('expired, then a typed AdmissionError subclass → the same error object', knocks === 2 && err === typed, `knocks=${knocks}`);
  }

  // Meet refuses every re-ask after the host let request 1 expire: the expiry is the verdict (the host
  // did see a request), not "the host never received a request".
  {
    let clock = 0;
    let knocks = 0;
    const err = await knockUntilGoogleAccepts(page, 900_000, async () => {
      knocks++;
      if (knocks === 1) { clock += 600_000; throw expired(); }
      clock += 10_000;
      throw refused();
    }, () => clock, { maxKnocks: 3 }).catch((x) => x);
    check('expired, then 3 refusals → 4 knocks, lobby_timeout (not a refusal)', knocks === 4 && err?.outcome === 'lobby_timeout' && !(err instanceof GoogleJoinRefusedError), `knocks=${knocks} ${err?.name} ${err?.outcome}`);
    check('… message keeps Meet\'s expiry words, names the request and the refusals',
      err?.message === 'Google Meet ended the join request, nobody admitted the bot; 1 join request: 1) 00:00:00Z–00:10:00Z ended by Meet; then Meet refused 3 knocks (CreateMeetingDevice answered HTTP 403)',
      err?.message);
  }

  // A refused knock followed by an expiry and an admission: both loops share one join.
  {
    let clock = 0;
    const seen: string[] = [];
    const got = await knockUntilGoogleAccepts(page, 900_000, async () => {
      if (seen.length === 0) { seen.push('refused'); clock += 10_000; throw refused(); }
      if (seen.length === 1) { seen.push('expired'); clock += 600_000; throw expired(); }
      seen.push('admitted');
      return true;
    }, () => clock);
    check('refused, expired, admitted → admitted on knock 3', got === true && seen.join(',') === 'refused,expired,admitted', seen.join(','));
  }

  // Every knock expiry emits one sanitized structured event (zero free text or URLs).
  {
    let clock = 0;
    let knocks = 0;
    const { result, events } = await captureEvents(() => knockUntilGoogleAccepts(page, 900_000, async () => {
      knocks++;
      if (knocks === 1) { clock += 600_000; throw expired(); }
      return true;
    }, () => clock));
    const expiredEvents = events.filter((e) => e.event === 'join.knock_expired');
    check('expired then admitted → one join.knock_expired event', result === true && expiredEvents.length === 1, JSON.stringify(events));
    check('… carries bounded numeric timing/attempt fields only',
      expiredEvents[0]?.error_code === 'knock_expired' &&
      expiredEvents[0]?.attempt === 1 &&
      expiredEvents[0]?.attempts_max === GOOGLE_MEET_MAX_REQUESTS &&
      expiredEvents[0]?.elapsed_ms === 600_000 &&
      expiredEvents[0]?.timeout_ms === 300_000 &&
      expiredEvents[0]?.ok === true &&
      !('why' in (expiredEvents[0] ?? {})) &&
      !('message' in (expiredEvents[0] ?? {})),
      JSON.stringify(expiredEvents));
  }

  console.log(`\n=== summary: ${passed} passed, ${failed} failed ===`);
  process.exit(failed > 0 ? 1 : 0);
})();
