import { Page, ElementHandle } from "playwright";
import { log, logJSON, randomDelay, callJoiningCallback } from "../_host";
import { BotConfig } from "../_host";
import {
  googleContinueAsGuestSelectors,
  googleNameInputSelectors,
  googleJoinButtonSelectors,
  googleMicrophoneButtonSelectors,
  googleCameraButtonSelectors,
  googleAuthJoinCtaSelectors,
  googleSignedOutLobbyProbeSelectors,
  googleLobbyIconGlyphSelectors,
  googleLobbyCtaMaxLabelChars,
  googleLobbyLabelVocabulary
} from "./selectors";
import { HumanizedInteractor, MOCAP_LIBRARY } from "./humanized";
import { AdmissionError } from "../shared/admission";
import { resolveBotUiLocale } from "../browser-args";
import { observedPageContext } from "./diagnostics";
import { watchGoogleJoinRefusal, throwIfGoogleJoinRefused } from "./refusal";

/** Thrown when authenticated mode detects a signed-out browser profile. Extends AdmissionError so
 *  the JoinDriver's single `instanceof` catch maps the typed `auth_session_missing` outcome to a
 *  PERMANENT completion reason instead of re-raising into a transient (retried) join_failure. */
export class AuthSessionError extends AdmissionError {
  constructor(message: string) {
    super("auth_session_missing", message);
    this.name = "AuthSessionError";
  }
}

/**
 * Signed-out guard probe (authenticated mode): a guest lobby renders a name
 * input; a signed-in lobby never does, in any locale. Structural
 * (jsname/attribute) selectors carry the detection so it cannot fail open on a
 * non-English lobby. A probe error on one selector never breaks the guard —
 * the remaining selectors still get their chance.
 */
export async function isGoogleSignedOutLobby(page: Page): Promise<boolean> {
  for (const sel of googleSignedOutLobbyProbeSelectors) {
    try {
      if (await page.locator(sel).first().isVisible()) return true;
    } catch { /* try the next probe selector */ }
  }
  return false;
}

// Google Meet now blocks browser-synthetic input (Playwright/CDP clicks have
// isTrusted=false and no real pointer movement). "humanized" mode routes join
// interactions through real OS-level XTEST input along recorded-style mouse
// trajectories. Default it on for Google Meet; allow explicit override/opt-out.
export function resolveUiInteractionMode(botConfig: BotConfig): "humanized" | "synthetic" {
  if (botConfig.uiInteractionMode) return botConfig.uiInteractionMode;
  return botConfig.platform === "google_meet" ? "humanized" : "synthetic";
}

/** Poll cadence for the ordered selector resolvers. */
const SELECTOR_POLL_MS = 300;
/** The structural CTA scan runs every Nth poll — it is a full-document walk. */
const CTA_SCAN_EVERY_POLLS = 5;
/** The scan only starts once the lobby SPA has had time to finish rendering:
 *  a half-built lobby can momentarily expose exactly one text button that is
 *  not the CTA, and the scan's whole safety argument is uniqueness. */
const CTA_SCAN_GRACE_MS = 8000;
/** Origin tag for the structural scan. DIAGNOSTIC-ONLY: the scan never clicks or
 * returns a handle to the join flow. It emits telemetry only when a unique
 * candidate exists; visible labels never leave the browser context. */
export const STRUCTURAL_CTA_ORIGIN = "structural:lobby-primary-cta";

/** Result of the browser-context lobby scan. Text is used only to classify
 * candidates; only the count and a possible element handle leave the page. */
export interface LobbyCtaScan { el: Element | null; candidate_count: number; label_mask: number; label_other: number }
export interface LobbyCtaScanOptions { iconGlyphSelector: string; maxLabelChars: number; labelVocabulary: string[] }

/**
 * Locale-agnostic primary-CTA scan for the Google Meet lobby.
 *
 * RUNS IN BROWSER CONTEXT (page.evaluateHandle serializes this function's
 * source), so it is self-contained by construction: it closes over nothing,
 * reads only its argument and `document`, and uses plain CSS. That also makes it
 * directly executable against a jsdom document, which is how join-cta.test.ts
 * pins it against a real DOM rather than a mock.
 *
 * The discriminator is positive and structural, never textual: the lobby's
 * primary CTA is the one visible, enabled <button> that carries a real text
 * label and no icon glyph. Everything else in the lobby is an icon affordance
 * (mic / camera / 3-dot menu) or pairs an icon with its text ("cast this
 * meeting", "use a phone for audio"), so `iconGlyphSelector` removes them
 * without knowing a single word of the UI language.
 *
 * WHY IT CANNOT MIS-CLICK: it returns an element ONLY when exactly one button in
 * the document passes. A second text-labelled button — a consent dialog, a
 * "cancel", an unrecognized icon rendering as ligature text — makes the result
 * ambiguous, and an ambiguous result resolves nothing and clicks nothing. The
 * caller then fails with a bounded diagnostic and candidate count. Over-inclusion
 * degrades to a diagnosable timeout; it never degrades to the wrong control.
 */
export function findLobbyPrimaryCta(opts: LobbyCtaScanOptions): LobbyCtaScan {
  const candidates: Element[] = [];
  let labelMask = 0;
  let labelOther = 0;
  const buttons = document.querySelectorAll("button");
  for (let i = 0; i < buttons.length; i++) {
    const btn = buttons[i] as HTMLButtonElement;
    if (btn.disabled || btn.getAttribute("aria-disabled") === "true") continue;
    if (btn.closest("[hidden]") !== null) continue;
    const rect = btn.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const style = btn.ownerDocument.defaultView.getComputedStyle(btn);
    if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") continue;
    if (btn.querySelector(opts.iconGlyphSelector) !== null) continue;
    const text = (btn.textContent || "").replace(/\s+/g, " ").trim();
    if (text.length === 0 || text.length > opts.maxLabelChars) continue;
    if (text.indexOf("_") >= 0) continue;
    if (!/\p{L}/u.test(text)) continue;
    candidates.push(btn);
    // Diagnostic only: classify against the fixed vocabulary; unknown text is counted, never kept.
    const known = opts.labelVocabulary.indexOf(text.toLowerCase());
    if (known >= 0) labelMask |= 1 << known; else labelOther++;
  }
  return {
    el: candidates.length === 1 ? candidates[0] : null,
    candidate_count: candidates.length,
    label_mask: labelMask,
    label_other: labelOther,
  };
}

/** Run findLobbyPrimaryCta in the page and lift the winner into an ElementHandle. */
async function scanLobbyPrimaryCta(
  page: Page
): Promise<{ handle: ElementHandle<Element> | null; candidate_count: number; label_mask: number; label_other: number }> {
  const opts: LobbyCtaScanOptions = {
    iconGlyphSelector: googleLobbyIconGlyphSelectors.join(", "),
    maxLabelChars: googleLobbyCtaMaxLabelChars,
    labelVocabulary: googleLobbyLabelVocabulary,
  };
  const count = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0);
  let scan: any = null;
  try {
    scan = await page.evaluateHandle(findLobbyPrimaryCta, opts);
    const candidateCount = (await (await scan.getProperty("candidate_count")).jsonValue()) as number;
    const labelMask = (await (await scan.getProperty("label_mask")).jsonValue()) as number;
    const labelOther = (await (await scan.getProperty("label_other")).jsonValue()) as number;
    const handle = (await scan.getProperty("el")).asElement();
    return {
      handle: (handle as ElementHandle<Element>) || null,
      candidate_count: count(candidateCount),
      label_mask: count(labelMask),
      label_other: count(labelOther),
    };
  } catch {
    return { handle: null, candidate_count: 0, label_mask: 0, label_other: 0 };
  } finally {
    if (scan) { try { await scan.dispose(); } catch { /* best-effort */ } }
  }
}

/**
 * First VISIBLE selector in list order, or null. Order is authoritative: the
 * whole list is re-checked top-down on every poll, so the locale-agnostic entry
 * can never be beaten to the punch by a broader English fallback (or the
 * reverse). A per-selector parse/detach rejection never denies the rest their
 * turn.
 */
async function firstVisibleSelector(
  page: Page,
  selectors: string[]
): Promise<{ handle: ElementHandle<Element>; selector: string } | null> {
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel).first();
      if (!(await loc.isVisible())) continue;
      const handle = await loc.elementHandle({ timeout: 2000 });
      if (handle) return { handle: handle as ElementHandle<Element>, selector: sel };
    } catch { /* invalid selector or detached node — the next entry still gets its chance */ }
  }
  return null;
}

/** Pages whose "Continue as guest" step was already pressed (at most once per page). */
const pressedGuestStep = new WeakSet<Page>();

/**
 * Pre-join guest step: some lobbies show "Continue as guest" before the name
 * field renders. Press it at most once per page — the page is marked BEFORE the
 * click, so a failed click is never retried in a tight loop. Returns true only
 * when the press succeeded. Logs carry fixed text only: no selector, page text,
 * URL, or exception text.
 */
export async function pressContinueAsGuestIfPresent(
  page: Page,
  click: (handle: ElementHandle<Element>, label: string) => Promise<void>
): Promise<boolean> {
  if (pressedGuestStep.has(page)) return false;
  const hit = await firstVisibleSelector(page, googleContinueAsGuestSelectors);
  if (!hit) return false;
  pressedGuestStep.add(page);
  try {
    await click(hit.handle, "continue_as_guest");
  } catch {
    logJSON({ level: "warn", event: "join.guest_step", platform: "google_meet", success: false });
    log("«Continue as guest» press failed; continuing the name-field wait.");
    return false;
  }
  logJSON({ level: "info", event: "join.guest_step", platform: "google_meet", success: true });
  log("Pressed «Continue as guest» on the pre-join guest step.");
  return true;
}

/** True when the page really is in the pinned English UI: navigator.language en-US and <html lang> English. */
export function isEnglishUiLocale(ctx: { html_lang: string; navigator_language: string }): boolean {
  return ctx.navigator_language === "en-US" && /^en(-|$)/.test(ctx.html_lang);
}

function selectorFailureContext(selectors: string[]): { step: string; selector_set: string; selector_mask: number } {
  const sets = [
    { selectors: googleNameInputSelectors, step: "name_entry", selector_set: "guest_name" },
    { selectors: googleJoinButtonSelectors, step: "join_request", selector_set: "guest_join" },
    { selectors: googleAuthJoinCtaSelectors, step: "authenticated_join_request", selector_set: "authenticated_join" },
  ];
  const known = sets.find(set => set.selectors.length === selectors.length &&
    set.selectors.every((selector, index) => selector === selectors[index]));
  return known
    ? { step: known.step, selector_set: known.selector_set, selector_mask: 2 ** selectors.length - 1 }
    : { step: "unknown", selector_set: "unknown", selector_mask: 0 };
}


/**
 * Screenshot + compose the LOUD failure message for a total selector miss
 * (no-fallbacks.md — a missing control fails with a logged reason + screenshot,
 * never a silent skip). Keep the monitoring prefix stable; append only static
 * step/selector codes, counts, validated locale, and observed-lobby state.
 * URLs, visible labels, and caller-supplied selector text never enter this diagnostic.
 */
export async function describeSelectorMiss(
  page: Page,
  selectors: string[],
  timeoutMs: number,
  label: string,
  candidateCount: number | null,
  lobbyReached = false,
  labels: { mask: number; other: number } | null = null
): Promise<string> {
  const shot = `/app/storage/screenshots/bot-checkpoint-${label.replace(/[^a-z0-9]+/gi, "-")}-not-found.png`;
  try { await page.screenshot({ path: shot, fullPage: true }); } catch { /* best-effort */ }
  const context = await observedPageContext(page);
  const failure = {
    error_code: "selector_not_found",
    ...selectorFailureContext(selectors),
    lobby_reached: lobbyReached,
  };
  logJSON({
    level: "warn",
    event: "join.selector_miss",
    platform: "google_meet",
    selector_count: selectors.length,
    candidate_count: candidateCount ?? -1,
    label_mask: labels?.mask ?? -1,
    label_other: labels?.other ?? -1,
    timeout_ms: timeoutMs,
    ...context,
    ...failure,
  });
  return `code=selector_not_found timeout_ms=${timeoutMs} html_lang=${context.html_lang} navigator_language=${context.navigator_language} step=${failure.step} selector_set=${failure.selector_set} selector_mask=${failure.selector_mask} selector_count=${selectors.length} candidate_count=${candidateCount ?? -1} label_mask=${labels?.mask ?? -1} label_other=${labels?.other ?? -1} lobby_reached=${lobbyReached}`;
}

/**
 * Wait for the FIRST of an ordered selector list to become visible
 * in declared priority order. Returns the matched handle and selector.
 * A total miss throws with static step/selector codes, counts, observed locale,
 * and the caller's confirmed-lobby state, without page text. `guard` runs before
 * every poll and ends the wait by throwing (Meet refusing the join, refusal.ts).
 * `recordButtonsOnMiss` adds the lobby scan's button count and label bitmask
 * (never label text) to a total-miss diagnostic.
 */
export async function waitForAnySelector(
  page: Page,
  selectors: string[],
  timeoutMs: number,
  label: string,
  signal?: AbortSignal,
  lobbyReached = false,
  guard?: () => Promise<void>,
  recordButtonsOnMiss = false
): Promise<{ handle: ElementHandle<Element>; selector: string }> {
  const started = Date.now();
  do {
    signal?.throwIfAborted();
    if (guard) await guard();
    const hit = await firstVisibleSelector(page, selectors);
    if (hit) {
      log("[Google Meet] Selector matched");
      return hit;
    }
    await page.waitForTimeout(SELECTOR_POLL_MS);
  } while (Date.now() - started < timeoutMs);

  let candidateCount: number | null = null;
  let labels: { mask: number; other: number } | null = null;
  if (recordButtonsOnMiss) {
    try {
      // Counts and the vocabulary bitmask only; the scan's element handle is disposed, never clicked.
      const scan = await scanLobbyPrimaryCta(page);
      if (scan.handle) { try { await scan.handle.dispose(); } catch { /* best-effort */ } }
      candidateCount = scan.candidate_count;
      labels = { mask: scan.label_mask, other: scan.label_other };
    } catch { /* diagnostic only — the miss below is still reported */ }
  }
  throw new Error(await describeSelectorMiss(page, selectors, timeoutMs, label, candidateCount, lobbyReached, labels));
}

/**
 * Resolve the Meet lobby's primary admission CTA by the ordered selector list.
 *
 * The structural scan (findLobbyPrimaryCta) still runs on its cadence, but it is
 * DIAGNOSTIC-ONLY (owner ruling on #856/#917): it NEVER returns a handle and the
 * join flow never clicks its element. Two reasons it was demoted from backstop to
 * diagnostic: (1) its uniqueness guard protects against ambiguity but not against
 * a unique-but-WRONG button, and it was only ever proven on fabricated jsdom
 * fixtures; (2) the real fix for the non-English lobby is #856 — the browser UI
 * locale is now pinned, so Meet renders English by construction and the exact
 * selectors above resolve it deterministically.
 *
 * What the scan is kept for: when it WOULD have uniquely resolved a lobby that
 * the selector list could not, it logs a telemetry line — the only evidence a
 * future re-promotion could stand on (does a real non-English lobby exist where
 * the scan uniquely wins?). It does not shorten or lengthen the selector budget.
 * `guard` runs before every poll, as in waitForAnySelector.
 */
export async function waitForLobbyCta(
  page: Page,
  selectors: string[],
  timeoutMs: number,
  label: string,
  signal?: AbortSignal,
  lobbyReached = false,
  guard?: () => Promise<void>
): Promise<{ handle: ElementHandle<Element>; selector: string }> {
  const started = Date.now();
  const graceMs = Math.min(CTA_SCAN_GRACE_MS, Math.floor(timeoutMs / 3));
  let polls = 0;
  let lastCandidateCount: number | null = null;
  let lastLabels: { mask: number; other: number } | null = null;
  do {
    signal?.throwIfAborted();
    if (guard) await guard();
    const hit = await firstVisibleSelector(page, selectors);
    if (hit) {
      log("[Google Meet] Selector matched");
      return hit;
    }
    if (Date.now() - started >= graceMs && polls % CTA_SCAN_EVERY_POLLS === 0) {
      const scan = await scanLobbyPrimaryCta(page);
      lastCandidateCount = scan.candidate_count;
      lastLabels = { mask: scan.label_mask, other: scan.label_other };
      // Diagnostic-only: the scan is NOT allowed to resolve the CTA. If it would
      // have uniquely picked a button the selector list has not matched this poll,
      // record that as telemetry — prod evidence for whether a real non-English
      // lobby exists where re-promoting the scan would help. We do NOT click it,
      // and we dispose the handle so nothing downstream can.
      if (scan.handle) {
        log("Google Meet diagnostic selector candidate found");
        try { await scan.handle.dispose(); } catch { /* best-effort */ }
      }
    }
    polls++;
    await page.waitForTimeout(SELECTOR_POLL_MS);
  } while (Date.now() - started < timeoutMs);

  throw new Error(await describeSelectorMiss(page, selectors, timeoutMs, label, lastCandidateCount, lobbyReached, lastLabels));
}

/**
 * Append `?hl=<lang>` to the Meet URL so the lobby renders in the pinned UI
 * language (#856). This is the lever that matters specifically on the
 * BOT_AUTHENTICATED path: a signed-in Google account's own language preference
 * otherwise wins over the browser's --lang/context locale. `hl` takes the bare
 * language subtag (en-US → en). An existing `hl` on the caller's URL is
 * preserved (never overridden). A malformed URL is returned unchanged.
 */
export function withPinnedMeetLocale(meetingUrl: string, locale: string): string {
  const hl = (locale.split("-")[0] || locale).trim();
  if (!hl) return meetingUrl;
  try {
    const u = new URL(meetingUrl);
    if (!u.searchParams.has("hl")) u.searchParams.set("hl", hl);
    return u.toString();
  } catch {
    return meetingUrl;
  }
}

export async function joinGoogleMeeting(
  page: Page,
  meetingUrl: string,
  botName: string,
  botConfig: BotConfig
): Promise<void> {
  // An aborted join stops at the next checkpoint: before navigation, between the waits, and
  // immediately before each join/ask-to-join click. A click already sent is not undone; the
  // embedder withdraws (TC-903).
  const signal = botConfig.signal;
  // Before navigating: Meet can refuse the join during the lobby load or on the click, and
  // answers on the network first (refusal.ts). Every lobby wait below stops on that refusal.
  watchGoogleJoinRefusal(page);
  // Each navigation loads a fresh pre-join document, so a re-knock after a
  // Meet refusal gets its own single press if the guest step appears again.
  pressedGuestStep.delete(page);
  const refused = (stage: string) => () => throwIfGoogleJoinRefused(page, stage);
  const navUrl = withPinnedMeetLocale(meetingUrl, resolveBotUiLocale());
  signal?.throwIfAborted();
  await page.goto(navUrl, { waitUntil: "domcontentloaded" });
  signal?.throwIfAborted();
  await page.bringToFront();

  // Take screenshot after navigation
  await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-0-after-navigation.png', fullPage: true });
  log("📸 Screenshot taken: After navigation to meeting URL");

  // --- Call joining callback to notify meeting-api that bot is joining ---
  // Fix 2: Propagate JOINING callback failure — bot must NOT proceed if server rejected
  await callJoiningCallback(botConfig);
  log("Joining callback sent successfully");

  // Brief wait for page elements to settle (networkidle already ensures page loaded)
  await page.waitForTimeout(1000);
  signal?.throwIfAborted();

  // Record the resolved UI locale on the SUCCESS path too (#856): the locale used
  // to be invisible until a failure. observedPageContext reads navigator.language
  // and <html lang> — with the pin in place these should read en-US / en.
  const locale = await observedPageContext(page);
  logJSON({ level: "info", event: "join.lobby_locale", platform: "google_meet", ...locale });
  // The notice handling is English-only by design (the click is scoped to the known English copy). The pin
  // above should make Meet render the bot's UI in English whatever the host's language; assert it, loudly.
  if (!isEnglishUiLocale(locale)) {
    logJSON({ level: "warn", event: "join.ui_locale_not_english", platform: "google_meet", ...locale });
  }

  // --- Humanized input layer (defeats Google Meet input-authenticity detection) ---
  const uiMode = resolveUiInteractionMode(botConfig);
  let humanizer: HumanizedInteractor | null = null;
  if (uiMode === "humanized") {
    humanizer = new HumanizedInteractor(MOCAP_LIBRARY, {
      log,
      onMissScreenshot: async (p, _reason) => {
        await p.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-humanized-click-miss.png', fullPage: true });
        log("[Google Meet] Humanized click missed; using synthetic click");
      },
    });
    if (!(await humanizer.available())) {
      log("WARNING: humanized UI mode requested but xdotool/X display is unavailable — falling back to synthetic input. Install xdotool+xclip in the bot image.");
      humanizer = null;
    } else {
      log("Humanized UI interaction mode active (OS-level XTEST input).");
    }
  }

  // Click a resolved element handle via humanized motion, falling back to a
  // synthetic handle click if humanized interaction is off or errors.
  const clickHandle = async (handle: ElementHandle<Element>, label: string): Promise<void> => {
    if (humanizer) {
      try {
        await humanizer.navigateAndClick(page, handle);
        return;
      } catch {
        log("Google Meet humanized click failed; using synthetic click");
      }
    }
    await handle.click();
  };

  // Fill a text field via humanized click+paste, falling back to page.fill.
  const fillField = async (
    handle: ElementHandle<Element>,
    selector: string,
    text: string,
    label: string
  ): Promise<void> => {
    if (humanizer) {
      try {
        await humanizer.fillField(page, handle, text);
        return;
      } catch {
        log("Google Meet humanized fill failed; using page fill");
      }
    }
    await page.fill(selector, text);
  };

  if (botConfig.authenticated) {
    // Authenticated flow: browser is logged into Google, skip name input
    log("Authenticated mode: skipping name input (using Google account identity)");

    // Wait for the lobby to fully load (SPA needs time after domcontentloaded)
    log("Waiting for lobby to load...");
    await page.waitForTimeout(5000);
    signal?.throwIfAborted();

    // Diagnostic screenshot to see what the lobby shows
    await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-auth-lobby.png', fullPage: true });
    log("📸 Diagnostic screenshot: auth lobby state");

    let lobbyReached = false;
    // Mute mic and camera if visible
    try {
      const micHandle = await page.waitForSelector(googleMicrophoneButtonSelectors[0], { timeout: 3000 });
      if (micHandle) { lobbyReached = true; await clickHandle(micHandle, "microphone"); log("Microphone muted."); }
    } catch (e) {
      log("Microphone already muted or not found.");
    }

    try {
      const cameraHandle = await page.waitForSelector(googleCameraButtonSelectors[0], { timeout: 3000 });
      if (cameraHandle) { lobbyReached = true; await clickHandle(cameraHandle, "camera"); log("Camera turned off."); }
    } catch (e) {
      log("Camera already off or not found.");
    }

    // Authenticated lobby: one primary CTA — "Join now" (standard join),
    // "Switch here" (same account already in the call) or "Ask to join"
    // (host approval required) — or any localized equivalent. The CTA is
    // located by the ordered selector list (googleAuthJoinCtaSelectors, exact
    // text first now the UI locale is pinned — #856). The structural scan runs
    // diagnostic-only and never clicks; waitForLobbyCta fails LOUD (screenshot +
    // selector list + observed locale) if no CTA appears.
    const { handle: ctaHandle, selector: ctaSelector } = await waitForLobbyCta(
      page,
      googleAuthJoinCtaSelectors,
      30000,
      "authenticated join CTA",
      signal,
      lobbyReached,
      refused("lobby, authenticated join CTA")
    );

    // Signed-out guard: a guest lobby (name input rendered) means the persisted
    // browser profile is signed out — fail closed with a typed error instead of
    // silently joining as an anonymous guest. The probe is structural, so the
    // guard holds on non-English lobbies too. A signed-in account that is
    // merely not pre-admitted shows no name input and proceeds to knock.
    if (await isGoogleSignedOutLobby(page)) {
      await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-auth-signed-out.png', fullPage: true });
      log("📸 Screenshot: authenticated mode but browser profile is signed out (guest lobby).");
      throw new AuthSessionError(
        "Browser profile signed out — cannot authenticate with Google. Re-authenticate the profile and retry."
      );
    }

    signal?.throwIfAborted();
    await clickHandle(ctaHandle, "authenticated_join");
    log("Google Meet authenticated join CTA clicked");

    await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-0-after-join-now.png', fullPage: true });
    log("📸 Screenshot taken: After join click (authenticated)");
  } else {
    // Anonymous flow: enter bot name and ask to join
    log("Attempting to find name input field...");

    // Some lobbies put a "Continue as guest" step before the name field. The refusal
    // check runs first, so a refused join aborts before anything is clicked.
    const refusedAtName = refused("lobby, name input");
    const { handle: nameHandle, selector: nameFieldSelector } = await waitForAnySelector(
      page,
      googleNameInputSelectors,
      120000,
      "name input",
      signal,
      false,
      async () => {
        await refusedAtName();
        await pressContinueAsGuestIfPresent(page, clickHandle);
      },
      true
    );
    log("Name input field found.");

    await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-0-name-field-found.png', fullPage: true });

    signal?.throwIfAborted();
    await fillField(nameHandle!, nameFieldSelector, botName, "name");
    logJSON({ level: "info", event: "join.name_entry", platform: "google_meet", success: true });

    // Mute mic and camera if available
    try {
      const micHandle = await page.waitForSelector(googleMicrophoneButtonSelectors[0], { timeout: 1000 });
      if (micHandle) await clickHandle(micHandle, "microphone");
    } catch (e) {
      log("Microphone already muted or not found.");
    }

    try {
      const cameraHandle = await page.waitForSelector(googleCameraButtonSelectors[0], { timeout: 1000 });
      if (cameraHandle) await clickHandle(cameraHandle, "camera");
    } catch (e) {
      log("Camera already off or not found.");
    }

    const { handle: joinHandle } = await waitForLobbyCta(
      page,
      googleJoinButtonSelectors,
      60000,
      "join button",
      signal,
      true,
      refused("lobby, join button")
    );
    signal?.throwIfAborted();
    await clickHandle(joinHandle!, "ask_to_join");
    log("Google Meet display name entered and join requested");

    await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-0-after-ask-to-join.png', fullPage: true });
    log("📸 Screenshot taken: After clicking 'Ask to join'");
  }
}
