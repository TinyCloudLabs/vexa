import { Page } from "playwright";
import { log, logJSON, callAwaitingAdmissionCallback, callBlockedCallback } from "../_host";
import { BotConfig } from "../_host";
import { checkEscalation, triggerEscalation, getEscalationExtensionMs } from "../shared/escalation";
import {
  googleInitialAdmissionIndicators,
  googleWaitingRoomIndicators,
  googleRejectionIndicators,
  googleKnockExpiredIndicators,
  googleConsentPromptIndicators
} from "./selectors";

// AdmissionError + AdmissionOutcome moved to ../shared/admission so every platform (jitsi/zoom/
// teams) throws the SAME typed error the JoinDriver maps, without one platform depending on another.
import { AdmissionError } from "../shared/admission";
import { throwIfGoogleJoinRefused, checkForGoogleJoinRefused, GoogleJoinRefusedError, GoogleKnockExpiredError } from "./refusal";
import { detectGeminiNotice, handleGeminiNotice, hasBlockingNoticeDialog, hasModalDialog } from "./gemini-notice";
export { detectGeminiNotice, handleGeminiNotice, hasBlockingNoticeDialog, hasModalDialog };
import { createAdmissionBlockedReporter, type AdmissionBlockReason } from "./admission-blocked";
import { observedPageContext } from "./diagnostics";

const admissionBlocked = createAdmissionBlockedReporter({
  now: Date.now,
  emit: (event) => logJSON({ level: "info", ...event }),
});

// A LIVE reCAPTCHA challenge is a VISIBLE, challenge-sized `iframe[src*="recaptcha"]` —
// the "I'm not a robot" anchor or the opened bframe. Frame-URL presence is NOT a
// challenge: Google Meet loads reCAPTCHA Enterprise INVISIBLY on every normal join (a
// background bot-scoring frame whose iframe is display:none), so a `/recaptcha/` frame
// exists on clean joins and on host-denial screens alike. A live challenge keeps the bot
// ON the page (instead of quitting) so it can be solved by a human over VNC or an agent
// over CDP — after which the normal admission poll proceeds into the meeting.
const CAPTCHA_MIN_WIDTH = 120;
const CAPTCHA_MIN_HEIGHT = 40;
export async function hasRecaptchaChallenge(page: Page): Promise<boolean> {
  try {
    const frames = page.frames().filter(f => (f.url() || "").includes("/recaptcha/"));
    if (frames.length === 0) return false;
    const iframes = page.locator('iframe[src*="recaptcha"]');
    const count = await iframes.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const el = iframes.nth(i);
      if (!(await el.isVisible().catch(() => false))) continue;
      // Size guard: a scoring/telemetry stub can be a 1x1 or 0x0 visible node; a real
      // challenge widget is at least checkbox-sized. Unmeasurable box → keep the
      // conservative "stay for solve" reading (the stay is now bounded, see below).
      const box = typeof (el as any).boundingBox === "function"
        ? await (el as any).boundingBox().catch(() => null)
        : null;
      if (!box) return true;
      if (box.width >= CAPTCHA_MIN_WIDTH && box.height >= CAPTCHA_MIN_HEIGHT) return true;
    }
    return false;
  } catch {
    return false;
  }
}

// EXPLICIT host-denial copy. `googleRejectionIndicators` mixes two very different things:
// unambiguous "the host said no" text, and generic error affordances ("Try again",
// "Go back", "Access denied") that also render on Google's bot-block / invalid-state
// pages. Only the second kind may ever be re-read as bot-detection; an explicit denial is
// the host's answer and no captcha on the page can overturn it.
const EXPLICIT_HOST_DENIAL_COPY = [
  "denied your request",
  "request to join was denied",
  "you were denied",
  "weren't allowed to join",
  "weren’t allowed to join",
  "not allowed to join",
  "not admitted",
  "ask to join again",
];
export function isExplicitDenialIndicator(selector: string): boolean {
  const s = (selector || "").toLowerCase();
  return EXPLICIT_HOST_DENIAL_COPY.some(copy => s.includes(copy));
}

// Bound on the stay-for-solve path. Suppressing a rejection indicator because a captcha
// is on screen is a WAGER that a human/agent will solve it; the wager must expire, or the
// bot polls until the admission timeout and the meeting never reaches a terminal state.
export const CAPTCHA_SOLVE_GRACE_MS = 120_000;
// First moment we suppressed a rejection indicator for this page. Per-page (WeakMap) so a
// bot's pages never share the clock and nothing leaks after the page is gone.
const captchaSuppressionSince = new WeakMap<object, number>();

export type GoogleRejectionReason = "host_denial" | "error_page" | "captcha_unsolved";
export type GoogleRejectionVerdict = {
  rejected: boolean;
  reason: GoogleRejectionReason | null;
  selector: string | null;
};

/**
 * Classify the page into a rejection verdict. The discrimination rule, in order:
 *
 *  1. EXPLICIT host-denial copy visible → REJECTED (`host_denial`), whatever else is on
 *     the page. A reCAPTCHA element cannot overturn a host's "no" (#840).
 *  2. Ambiguous error affordance + LIVE captcha challenge → not rejected, stay for solve,
 *     but only within CAPTCHA_SOLVE_GRACE_MS of the first suppression.
 *  3. Grace expired → REJECTED (`captcha_unsolved`): terminal beats hanging.
 *  4. Ambiguous error affordance, no live challenge → REJECTED (`error_page`) — the
 *     pre-existing #444 conflation, unchanged by this fix.
 */
export async function classifyGoogleRejection(
  page: Page,
  now: number = Date.now(),
): Promise<GoogleRejectionVerdict> {
  const isVisible = async (selector: string): Promise<boolean> => {
    try {
      return await (await page.locator(selector).first()).isVisible();
    } catch {
      return false;
    }
  };
  try {
    // PASS 1 — explicit host denials, scanned BEFORE anything ambiguous so the verdict
    // does not depend on the order of googleRejectionIndicators.
    for (const selector of googleRejectionIndicators) {
      if (!isExplicitDenialIndicator(selector)) continue;
      if (!(await isVisible(selector))) continue;
      captchaSuppressionSince.delete(page as unknown as object);
      logJSON({ level: "warn", event: "admission.rejected", platform: "google_meet", admitted: false, error_code: "host_denial" });
      return { rejected: true, reason: "host_denial", selector };
    }

    // PASS 2 — ambiguous error affordances; these, and only these, may be re-read as
    // bot-detection while a live challenge is on screen.
    for (const selector of googleRejectionIndicators) {
      if (isExplicitDenialIndicator(selector)) continue;
      try {
        if (!(await isVisible(selector))) continue;

        if (await hasRecaptchaChallenge(page)) {
          const since = captchaSuppressionSince.get(page as unknown as object) ?? now;
          captchaSuppressionSince.set(page as unknown as object, since);
          const waited = now - since;
          if (waited < CAPTCHA_SOLVE_GRACE_MS) {
            logJSON({ level: "info", event: "admission.waiting", platform: "google_meet", waiting_room: false, error_code: "captcha_pending", elapsed_ms: waited });
            return { rejected: false, reason: null, selector };
          }
          captchaSuppressionSince.delete(page as unknown as object);
          logJSON({ level: "warn", event: "admission.rejected", platform: "google_meet", admitted: false, error_code: "captcha_unsolved", elapsed_ms: waited });
          return { rejected: true, reason: "captcha_unsolved", selector };
        }

        captchaSuppressionSince.delete(page as unknown as object);
        logJSON({ level: "warn", event: "admission.rejected", platform: "google_meet", admitted: false, error_code: "error_page" });
        return { rejected: true, reason: "error_page", selector };
      } catch (e) {
        // Continue checking other selectors
        continue;
      }
    }
    captchaSuppressionSince.delete(page as unknown as object);
    return { rejected: false, reason: null, selector: null };
  } catch {
    log("Google Meet admission check failed");
    return { rejected: false, reason: null, selector: null };
  }
}

// Function to check if bot has been rejected from the meeting
export async function checkForGoogleRejection(page: Page, now: number = Date.now()): Promise<boolean> {
  return (await classifyGoogleRejection(page, now)).rejected;
}

// Helper function to check for any visible and enabled admission indicators
/**
 * Diagnostic: dump the exact DOM truth the admission oracle keys on, so a live
 * run can be cross-checked against the host participant list (no false pos/neg).
 * Gated on DEBUG_ADMISSION so it never runs in production.
 */
/**
 * Count REAL participant tiles, excluding the self "Backgrounds and effects" panel.
 *
 * Google Meet gives the local effects/self-preview element a `data-participant-id`
 * too (its label leads with the "visual_effects" icon ligature / "Backgrounds and
 * effects"), so it is present in BOTH the lobby and the call. Raw `[data-participant-id]`
 * count is therefore >=1 even in the lobby (verified live 2026-06-12 vs host ground
 * truth) — making admission depend entirely on the waiting-room negative guard.
 * A REAL participant tile (self once in-call, or any remote) has a human-name label.
 * Presence of >=1 such tile is a POSITIVE admitted signal independent of that guard.
 */
const EFFECTS_TILE = /visual_effects|backgrounds and effects/i;
export async function countRealParticipantTiles(page: Page): Promise<number> {
  try {
    const labels = await page.locator("[data-participant-id]").evaluateAll(
      els => els.map(e => e.getAttribute("aria-label") || (e.textContent || "").trim()),
    );
    return labels.filter(l => l && !EFFECTS_TILE.test(l)).length;
  } catch {
    return 0;
  }
}

export async function dumpAdmissionState(page: Page, _tag: string): Promise<void> {
  if (!process.env.DEBUG_ADMISSION) return;
  try {
    const waitingRoom = await checkForWaitingRoomIndicators(page).catch(() => null);
    const participantCount = await page.locator("[data-participant-id]").count().catch(() => 0);
    const selfCount = await page.locator("[data-self-name]").count().catch(() => 0);
    const recaptchaFrames = page.frames().filter(f => (f.url() || "").includes("/recaptcha/")).length;
    const realTiles = await countRealParticipantTiles(page);
    log(`[ADMIT-DUMP] waiting_room=${waitingRoom === true} real_tiles=${realTiles} participant_tiles=${participantCount} self_name_count=${selfCount} recaptcha_frames=${recaptchaFrames}`);
  } catch {
    log("[ADMIT-DUMP] failed");
  }
}

export async function checkForGoogleAdmissionIndicators(page: Page): Promise<boolean> {
  await dumpAdmissionState(page, "check");
  // 1. NEGATIVE GUARD: If any waiting room indicator is visible,
  // the bot is NOT admitted — lobby toolbar buttons are false positives.
  const inWaitingRoom = await checkForWaitingRoomIndicators(page);
  if (inWaitingRoom) {
    log(`⚠️ Waiting room indicator visible — suppressing admission (lobby buttons are false positives)`);
    admissionBlocked.suppressed("waiting_room_indicator");
    return false;
  }

  // 1b. NEGATIVE GUARD: a Gemini "take notes" consent prompt is a pre-admission
  // consent gate. Meeting controls can be visible behind it, but the bot is not
  // truly participating until a human accepts/declines — reporting admitted here
  // yields "status active, 0 transcriptions" (Vexa-ai/vexa#429). Suppress admission.
  const consentReason = await consentPromptReason(page);
  if (consentReason) {
    log(`⚠️ Gemini consent prompt visible — suppressing admission (consent pending; bot not truly in the call)`);
    admissionBlocked.suppressed(consentReason);
    return false;
  }

  // 1c. NEGATIVE GUARD: the post-admission Gemini / transcription / recording NOTICE (TC-1606). Observed
  // live: Meet shows an admitted anonymous guest a modal ("This video call is being transcribed. Gemini is
  // taking notes." / "...is being recorded", [Leave] [Join now]) and the guest is NOT in the call until
  // "Join now" is pressed, even though the call chrome and the host's tile are already rendered behind it.
  // Reporting admitted here would be the #429 "active, nobody in the call" failure. The wait loops press
  // "Join now" (handleGeminiNotice); until the dialog is gone this stays false.
  if ((await detectGeminiNotice(page)).present || (await hasBlockingNoticeDialog(page)) || (await hasModalDialog(page))) {
    log(`⚠️ Gemini notice dialog visible — suppressing admission (guest is held outside the call until it is dismissed)`);
    admissionBlocked.suppressed("modal_dialog");
    return false;
  }

  // Wake the UI before probing. Google Meet auto-hides the in-call toolbar
  // (mic/camera/present/leave) after a few seconds of no pointer activity — and the
  // bot never moves a real mouse. Once admitted (especially when a participant is
  // *presenting*, which restyles the chrome), every toolbar selector reads
  // isVisible:false, so the bot wrongly concludes "not admitted", keeps polling, and
  // false-escalates to a blocking-state escalation / needs_human_help while actually sitting
  // in the call (observed live: meeting in-progress, "X (Presenting)" visible, 0
  // transcripts). A synthetic pointer move re-reveals the toolbar so isVisible() is
  // meaningful again. Best-effort; ignore failures.
  try {
    await page.mouse.move(640, 360);
    await page.mouse.move(960, 540);
  } catch { /* headless/no-input edge — fall through to presence checks */ }

  // 2. DOM SELECTORS: participant tiles, self-name, share/present buttons.
  // NOTE: MediaStream-based detection was tested but Google Meet's lobby has
  // active media elements (self-preview audio tracks), causing false positives.
  // Filtering self vs. remote streams is needed — tracked as follow-up.
  //
  // Structural selectors ([data-participant-id], [data-self-name]) do NOT exist in the
  // lobby (see selectors.ts) and do NOT auto-hide — so DOM PRESENCE (count>0), not
  // visibility, is the reliable admitted signal. The waiting-room negative guard above
  // already rules out the lobby, so presence here means we're in the call. Toolbar
  // buttons remain visibility-gated (they legitimately exist disabled in some states).
  const presenceSelectors = new Set(['[data-participant-id]', '[data-self-name]']);
  for (const selector of googleInitialAdmissionIndicators) {
    try {
      if (presenceSelectors.has(selector)) {
        // Real participant present (effects-panel phantom excluded) = positive admitted
        // signal, not just "a tile exists". See countRealParticipantTiles.
        if (selector === '[data-participant-id]') {
          const real = await countRealParticipantTiles(page);
          if (real > 0) {
            log(`✅ Admitted: ${real} real participant tile(s) present (effects phantom excluded)`);
            return true;
          }
          continue;
        }
        const count = await page.locator(selector).count();
        if (count > 0) {
          log("Google Meet admission indicator found");
          return true;
        }
        continue;
      }
      const element = page.locator(selector).first();
      const isVisible = await element.isVisible();
      if (isVisible) {
        const isDisabled = await element.getAttribute('aria-disabled');
        if (isDisabled !== 'true') {
          log("Google Meet admission indicator found");
          return true;
        }
      }
    } catch (error) {
      // Continue to next selector if this one fails
      continue;
    }
  }
  admissionBlocked.suppressed("no_positive_evidence");
  return false;
}

// Silent admission check (doesn't send callbacks) - used for verification
export async function checkForGoogleAdmissionSilent(page: Page): Promise<boolean> {
  return await checkForGoogleAdmissionIndicators(page);
}

// Helper function to check for waiting room indicators. Meet's refusal screen ("You can't join this
// video call", refusal.ts) and knock-expired screen ("No one responded", #2100) both carry
// "Return to home screen" too, and can render between a poll's checks: neither is the waiting room.
export async function checkForWaitingRoomIndicators(page: Page): Promise<boolean> {
  for (const waitingIndicator of googleWaitingRoomIndicators) {
    try {
      const element = await page.locator(waitingIndicator).first();
      if (await element.isVisible()) {
        return !(await checkForGoogleJoinRefused(page)) && !(await checkForGoogleKnockExpired(page));
      }
    } catch {
      continue;
    }
  }
  return false;
}

// Detect Google's Gemini "take notes for me" in-call consent prompt — a consent
// gate where the bot isn't truly participating until a human accepts/declines
// (Vexa-ai/vexa#429). Mirrors checkForWaitingRoomIndicators: a pre-admission
// state that suppresses the "admitted" signal. Consent must be a human decision,
// so callers escalate to needs_human_help rather than auto-clicking it.
// The ONE sanctioned exception is the post-admission notice handled by handleGeminiNotice
// (gemini-notice.ts, README.md): it is not this prompt, and this prompt is never clicked.
export async function consentPromptReason(page: Page): Promise<AdmissionBlockReason | null> {
  // The post-admission notice is a dialog that says "Gemini is taking notes." — the dialog-scoped
  // "taking notes" selectors would read it as pending consent. It is not (see detectGeminiNotice), so
  // those two selectors are skipped while the notice is what is on screen. Everything else, including a
  // "taking notes" dialog that is NOT exactly the notice shape, still holds as consent and is never clicked.
  const noticeOnScreen = (await detectGeminiNotice(page)).present;
  for (const selector of googleConsentPromptIndicators) {
    if (noticeOnScreen && NOTICE_SCOPED_CONSENT_SELECTORS[selector]) continue;
    try {
      const element = await page.locator(selector).first();
      if (await element.isVisible()) {
        return selector.includes("take notes for me") ? "notes_text" : "consent_text";
      }
    } catch {
      continue;
    }
  }
  return null;
}

export async function hasConsentPrompt(page: Page): Promise<boolean> {
  return (await consentPromptReason(page)) !== null;
}

const NOTICE_SCOPED_CONSENT_SELECTORS: Record<string, true> = {
  '[role="dialog"]:has-text("taking notes")': true,
  '[role="alertdialog"]:has-text("taking notes")': true,
};

// Every unresolved exit of the admission wait summons a human, whatever the loop timing and whatever else
// fails on the way out: a short budget can end a loop before checkEscalation's poll-boundary thresholds
// (>80% of budget, >10 s unknown) are crossed, and a failing diagnostic screenshot, log or page query must
// not skip it (TC-1606 review). triggerEscalation is idempotent, so a loop that already escalated is not
// repeated. The reason names what the page is showing; every page query is best-effort, and the escalation
// itself is always attempted. A failing escalation is logged, never allowed to replace the join verdict.
async function escalateUnresolvedExit(page: Page, botConfig: BotConfig): Promise<void> {
  const attempt = async <T>(probe: () => Promise<T>, fallback: T): Promise<T> => {
    try { return await probe(); } catch { return fallback; }
  };
  const lobbyVisible = await attempt(() => checkForWaitingRoomIndicators(page), false);
  let reason: string;
  const consent = await attempt<AdmissionBlockReason | null>(() => consentPromptReason(page), null);
  if (consent) reason = consent;
  else if (
    (await attempt(() => detectGeminiNotice(page), { present: false })).present ||
    (await attempt(() => hasBlockingNoticeDialog(page), false)) ||
    (await attempt(() => hasModalDialog(page), false))
  ) reason = "modal_dialog";
  else reason = lobbyVisible ? "waiting_room_timeout_approaching" : "unknown_blocking_state";
  try {
    await triggerEscalation(botConfig, reason);
  } catch {
    log("Escalation failed while leaving the admission wait; continuing with the join verdict");
  }
}

// The post-admission notice is handled (clicked) by handleGeminiNotice, called at the top of every
// admission poll below. Exception policy and its scope: gemini-notice.ts.
// It is only ever attempted once there is evidence the bot was admitted: no lobby text on screen and a real
// participant tile (or the self tile) rendered behind the dialog. Without that evidence nothing is clicked.
async function handleNoticeIfInCall(page: Page, botConfig: BotConfig): Promise<void> {
  if (await checkForWaitingRoomIndicators(page)) return;
  const inCall = (await countRealParticipantTiles(page)) > 0 || (await page.locator("[data-self-name]").count()) > 0;
  if (!inCall) return;
  if ((await detectGeminiNotice(page)).present) {
    await handleGeminiNotice(page, botConfig);
    return;
  }
  // FAIL-SAFE: a modal dialog that is not the exact known notice (reworded, localized, new) is never clicked.
  // Admission stays false (checkForGoogleAdmissionIndicators) and a human is summoned once. A pre-admission
  // consent prompt keeps its own consent handling.
  if (!(await hasConsentPrompt(page)) && (await hasModalDialog(page)) && !unknownModalReported.has(page)) {
    unknownModalReported.add(page);
    logJSON({ level: "warn", event: "join.unknown_blocking_dialog", platform: "google_meet" });
    await triggerEscalation(botConfig, "modal_dialog");
  }
}
const unknownModalReported = new WeakSet<object>();

// Terminal admission verdicts carry an honest reason: a host denial says so, and an
// unsolved captcha says THAT — both map to AdmissionError("denial") (PERMANENT, no
// re-knock), which the JoinDriver records as `awaiting_admission_rejected`.
const REJECTION_MESSAGE: Record<GoogleRejectionReason, string> = {
  host_denial: "Bot admission was rejected by meeting admin",
  error_page: "Bot admission was rejected by meeting admin",
  captcha_unsolved: `Bot faced a reCAPTCHA challenge that went unsolved for ${Math.round(CAPTCHA_SOLVE_GRACE_MS / 1000)}s alongside a rejection screen`,
};

async function throwIfGoogleAdmissionRejected(page: Page, _context: string): Promise<void> {
  const verdict = await classifyGoogleRejection(page);
  if (verdict.rejected) {
    log(`Google Meet admission denied; reason=${verdict.reason}`);
    throw new AdmissionError("denial", REJECTION_MESSAGE[verdict.reason!]);
  }
}

// Meet ended the knock itself: the "No one responded" screen, or the page already left
// meet.google.com for workspace.google.com (where that screen sends the bot after its 60 s countdown). Either way the host
// never admitted the bot, so the wait is a lobby timeout, never "no meeting indicators found", and a typed one:
// the knock loop asks again while our own budget has room (refusal.ts).
export async function checkForGoogleKnockExpired(page: Page): Promise<string | null> {
  try {
    const url = typeof (page as any).url === "function" ? page.url() : "";
    let host = "";
    try { host = url ? new URL(url).hostname : ""; } catch { host = ""; }
    // Only the landing that screen sends the bot to: a sign-in or other off-Meet page is not this.
    if (host === "workspace.google.com") return "redirected off Google Meet to workspace.google.com";
    for (const selector of googleKnockExpiredIndicators) {
      const visible = await page.locator(selector).first().isVisible().catch(() => false);
      if (visible) return 'Meet showed "No one responded to your request to join the call"';
    }
  } catch {
    // An unreadable page is not evidence of an expired knock.
  }
  return null;
}

async function throwIfGoogleKnockExpired(page: Page, context: string): Promise<void> {
  const why = await checkForGoogleKnockExpired(page);
  if (why) {
    log(`⌛ Google Meet ended the join request unanswered (${why}, ${context})`);
    throw new GoogleKnockExpiredError(why);
  }
}

// New function to wait for Google Meet meeting admission (canonical Teams-style)
export async function waitForGoogleMeetingAdmission(
  page: Page,
  timeout: number,
  botConfig: BotConfig
): Promise<boolean> {
  try {
    log("Waiting for Google Meet meeting admission...");
    
    // Take screenshot at start of admission check
    await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-1-admission-start.png', fullPage: true });
    log("📸 Screenshot taken: Start of admission check");
    
    // FIRST: Check if bot is already admitted (no waiting room needed)
    log("Checking if bot is already admitted to the Google Meet meeting...");
    
    // Check for any visible admission indicator (multiple selectors for robustness)
    // If meeting controls are visible, the bot is admitted — lobby indicators are unreliable
    await handleNoticeIfInCall(page, botConfig);
    const initialAdmissionFound = await checkForGoogleAdmissionIndicators(page);

    if (initialAdmissionFound) {
      log(`Found Google Meet admission indicator: visible meeting controls - Bot is already admitted to the meeting!`);
      
      // Take screenshot when already admitted
      await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-2-admitted.png', fullPage: true });
      log("📸 Screenshot taken: Bot confirmed already admitted to meeting");
      
      // --- Call awaiting admission callback even for immediate admission ---
      try {
        await callAwaitingAdmissionCallback(botConfig);
        log("Awaiting admission callback sent successfully (immediate admission)");
      } catch (callbackError: any) {
        log(`Warning: Failed to send awaiting admission callback. Continuing.`);
      }
      
      log("Successfully admitted to the Google Meet meeting - no waiting room required");
      return true;
    }

    // Consent gate: if Google's Gemini "take notes" consent prompt is present,
    // the bot is held behind a human decision (accept/decline) — not admitted.
    // Do NOT auto-click it; consent is the user's choice (Vexa-ai/vexa#429). (The only auto-click exception
    // is the post-admission notice, a different dialog: see gemini-notice.ts.)
    // Summon a human via needs_human_help and keep polling, so admission
    // proceeds once consent is granted (mirrors the reCAPTCHA "stay for human
    // solve" handling).
    const consentReason = await consentPromptReason(page);
    if (consentReason) {
      log("🧑‍⚖️ Gemini consent prompt detected — bot is behind a consent gate (not admitted). Escalating to needs_human_help; not auto-consenting.");
      await triggerEscalation(botConfig, consentReason);
    }

    // Meet may refuse the knock outright ("You can't join this video call", see refusal.ts). Its
    // screen carries "Return to home screen", a waiting indicator, so this runs before that check.
    await throwIfGoogleJoinRefused(page, "admission start");
    await throwIfGoogleKnockExpired(page, "admission start");

    log("Bot not yet admitted - checking for Google Meet waiting room indicators...");
    
    // Check for waiting room indicators using visibility checks
    let stillInWaitingRoom = false;
    
    const waitingRoomVisible = await checkForWaitingRoomIndicators(page);
    
    if (waitingRoomVisible) {
      log(`Found Google Meet waiting room indicator - Bot is still in waiting room`);
      
      // Take screenshot when waiting room indicator found
      await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-4-waiting-room.png', fullPage: true });
      log("📸 Screenshot taken: Bot confirmed in waiting room");
      
      // --- Call awaiting admission callback to notify meeting-api that bot is waiting ---
      try {
        await callAwaitingAdmissionCallback(botConfig);
        log("Awaiting admission callback sent successfully");
      } catch (callbackError: any) {
        log(`Warning: Failed to send awaiting admission callback. Continuing with admission wait.`);
      }
      
      stillInWaitingRoom = true;
    }
    
    // If we're in waiting room, wait for the full timeout period for admission
    if (stillInWaitingRoom) {
      log(`Bot is in Google Meet waiting room. Waiting for ${timeout}ms for admission...`);

      const checkInterval = 2000; // Check every 2 seconds for faster detection
      const startTime = Date.now();
      let unknownStateDuration = 0;
      const effectiveTimeout = () => timeout + getEscalationExtensionMs();

      while (Date.now() - startTime < effectiveTimeout()) {
        botConfig.signal?.throwIfAborted();
        await handleNoticeIfInCall(page, botConfig);
        // Host denial can leave stale waiting-room text in the DOM. Check the
        // terminal rejection state before treating the page as still waiting.
        await throwIfGoogleJoinRefused(page, "waiting-room polling");
        await throwIfGoogleAdmissionRejected(page, "waiting-room polling");
        await throwIfGoogleKnockExpired(page, "waiting-room polling");

        // Check if we're still in waiting room using visibility
        const stillWaiting = await checkForWaitingRoomIndicators(page);

        if (!stillWaiting) {
          log("Google Meet waiting room indicator disappeared - checking if bot was admitted or rejected...");
          unknownStateDuration += checkInterval;

          // Check for admission indicators since waiting room disappeared and no rejection found
          const admissionFound = await checkForGoogleAdmissionIndicators(page);

          if (admissionFound) {
            log(`✅ Bot was admitted to the Google Meet meeting: meeting controls confirmed`);
            return true;
          }

          // Keep waiting if neither admitted nor rejected
        } else {
          unknownStateDuration = 0;
        }

        // Escalation check
        const elapsedMs = Date.now() - startTime;
        const escalation = checkEscalation(elapsedMs, timeout, unknownStateDuration);
        if (escalation) {
          await triggerEscalation(botConfig, escalation.reason);
        }

        // Wait before next check
        await page.waitForTimeout(checkInterval);
        log(`Still in Google Meet waiting room... ${Math.round((Date.now() - startTime) / 1000)}s elapsed`);
      }
      
      // After waiting, check if we're still in waiting room using visibility
      await throwIfGoogleKnockExpired(page, "waiting-room final check");
      const finalWaitingCheck = await checkForWaitingRoomIndicators(page);
      
      if (finalWaitingCheck) {
        await escalateUnresolvedExit(page, botConfig);
        throw new AdmissionError("lobby_timeout", "Bot is still in the Google Meet waiting room after timeout - not admitted to the meeting");
      }
    } else {
      // Not in waiting room and not admitted yet: actively poll during the timeout
      log(`No waiting room detected. Polling for admission for up to ${timeout}ms...`);
      const checkInterval = 2000;
      const startTime = Date.now();
      let unknownStateDuration2 = 0;
      const effectiveTimeout2 = () => timeout + getEscalationExtensionMs();
      while (Date.now() - startTime < effectiveTimeout2()) {
        botConfig.signal?.throwIfAborted();
        await handleNoticeIfInCall(page, botConfig);
        // #444 — the `blocked` state is wired (callBlockedCallback), but NOT emitted yet.
        // hasRecaptchaChallenge() detects a VISIBLE, challenge-sized widget, which is the
        // narrow half of the signal; the blank block page half needs a run that actually
        // reproduces a block (datacenter egress arm) before it can drive `blocked` without
        // false positives.

        // Refusal and rejection checks first
        await throwIfGoogleJoinRefused(page, "polling mode");
        await throwIfGoogleAdmissionRejected(page, "polling mode");
        await throwIfGoogleKnockExpired(page, "polling mode");

        // Admission indicators — if meeting controls are visible, bot is admitted
        // regardless of any residual lobby-like elements in the DOM
        const admissionFound = await checkForGoogleAdmissionIndicators(page);
        if (admissionFound) {
          log("✅ Bot admitted during polling window (meeting controls visible)");
          return true;
        }

        // If lobby appears later, switch to waiting-room handling by breaking
        const lobbyVisible = await checkForWaitingRoomIndicators(page);
        if (lobbyVisible) {
          log("ℹ️ Waiting room appeared during polling. Switching to waiting-room monitoring...");

          // --- Call awaiting admission callback when waiting room appears during polling ---
          try {
            await callAwaitingAdmissionCallback(botConfig);
            log("Awaiting admission callback sent successfully (during polling)");
          } catch (callbackError: any) {
              log(`Warning: Failed to send awaiting admission callback. Continuing.`);
          }

          stillInWaitingRoom = true;
          unknownStateDuration2 = 0;
          break;
        }

        // Track unknown state for escalation
        unknownStateDuration2 += checkInterval;
        const elapsedMs = Date.now() - startTime;
        const escalation = checkEscalation(elapsedMs, timeout, unknownStateDuration2);
        if (escalation) {
          await triggerEscalation(botConfig, escalation.reason);
        }

        await page.waitForTimeout(checkInterval);
        log(`Polling for Google Meet admission... ${Math.round((Date.now() - startTime) / 1000)}s elapsed`);
      }

      if (stillInWaitingRoom) {
        // Re-run the waiting room loop with the remaining time. Like the two loops above, it MUST escalate:
        // a bot held behind a dialog we do not recognise would otherwise sit in `awaiting_admission` until
        // the deadline and fail with no needs_human_help (TC-1606 review P2).
        const checkInterval = 2000;
        const startTime2 = Date.now();
        let unknownStateDuration3 = 0;
        while (Date.now() - startTime2 < timeout + getEscalationExtensionMs()) {
          botConfig.signal?.throwIfAborted();
          await handleNoticeIfInCall(page, botConfig);
          await throwIfGoogleJoinRefused(page, "late waiting-room polling");
          await throwIfGoogleAdmissionRejected(page, "late waiting-room polling");
          await throwIfGoogleKnockExpired(page, "late waiting-room polling");

          const stillWaiting = await checkForWaitingRoomIndicators(page);
          if (!stillWaiting) {
            unknownStateDuration3 += checkInterval;
            const admissionFound2 = await checkForGoogleAdmissionIndicators(page);
            if (admissionFound2) return true;
            // Pre-admission consent held behind a dialog: report the reason the consent probe returns.
            const consentLate = await consentPromptReason(page);
            if (consentLate) await triggerEscalation(botConfig, consentLate);
          } else {
            unknownStateDuration3 = 0;
          }
          const escalation3 = checkEscalation(Date.now() - startTime2, timeout, unknownStateDuration3);
          if (escalation3) {
            await triggerEscalation(botConfig, escalation3.reason);
          }
          await page.waitForTimeout(checkInterval);
        }
      }
    }
    
    // Final check after waiting/polling
    log("Performing final admission check after waiting/polling window...");
    const finalAdmissionFound = await checkForGoogleAdmissionIndicators(page);
    const finalLobbyVisible = await checkForWaitingRoomIndicators(page);
    if (finalAdmissionFound && !finalLobbyVisible) {
      await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-2-admitted.png', fullPage: true });
      log("📸 Screenshot taken: Bot confirmed admitted to meeting");
      log("Successfully admitted to the Google Meet meeting");
      return true;
    }

    // Before concluding failure, check for rejection one last time
    log("No admission indicators after timeout - checking rejection one last time...");
    await throwIfGoogleJoinRefused(page, "final check");
    await throwIfGoogleAdmissionRejected(page, "final check");
    await throwIfGoogleKnockExpired(page, "final check");

    // Distinguish lobby-timeout from join-failure by checking waiting-room state
    const lobbyStillVisible = await checkForWaitingRoomIndicators(page);
    // Every unresolved exit escalates, independent of loop timing and of the diagnostics below (a short
    // budget can end the loop before checkEscalation's thresholds are crossed; a failing screenshot must not
    // skip the escalation or change the lobby_timeout / join_failure verdict).
    await escalateUnresolvedExit(page, botConfig);
    try {
      await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-3-no-indicators.png', fullPage: true });
      log("📸 Screenshot taken: No meeting indicators found after timeout");
    } catch {
      log("Diagnostic screenshot failed at the no-indicators checkpoint; continuing");
    }
    if (lobbyStillVisible) {
      throw new AdmissionError("lobby_timeout", "Bot is still in the Google Meet waiting room after timeout — host did not admit");
    }
    throw new AdmissionError("join_failure", "Bot failed to join the Google Meet meeting — no meeting indicators found within timeout");

  } catch (error: any) {
    // A cancelled join is the embedder's decision, not a platform verdict: surface the abort itself.
    if (botConfig.signal?.aborted) throw botConfig.signal.reason;
    // Meet refusing the knock is not a host denial: the request never reached a lobby.
    const refused = error instanceof GoogleJoinRefusedError;
    const errorCode = refused ? "join_refused"
      : error instanceof AdmissionError
        ? error.outcome === "denial" ? "admission_denied"
          : error.outcome === "lobby_timeout" ? "lobby_timeout" : "admission_unconfirmed"
        : "admission_error";
    logJSON({
      level: "warn",
      event: "admission.failed",
      platform: "google_meet",
      step: "admission",
      error_code: errorCode,
      lobby_reached: !refused,
      ...await observedPageContext(page),
    });
    // Re-throw AdmissionError instances unchanged so callers can inspect outcome. Any unresolved failure
    // (not a host denial, not a retryable knock expiry, not a cancelled join) escalates here too, so no
    // exit — including an unexpected error from a step above — can leave the bot silent in `awaiting_admission`.
    if (error instanceof AdmissionError) {
      if (
        !(error instanceof GoogleKnockExpiredError) &&
        (error.outcome === "lobby_timeout" || error.outcome === "join_failure")
      ) {
        await escalateUnresolvedExit(page, botConfig);
      }
      throw error;
    }
    await escalateUnresolvedExit(page, botConfig);
    throw new AdmissionError("join_failure",
      `Bot was not admitted into the Google Meet meeting within the timeout period: ${error.message}`
    );
  }
}
