import { consumePeerLogout, portalSessionHandoffBlocked } from "./portalLogoutBroadcast";
import { PORTAL_SESSION_MIRROR_KEY, SESSION_BEARER_KEY } from "./sessionKeys";

const DUPLICATE_TAB_WAIT_MS = 700;

let handoffInstalled = false;
let inFlight: Promise<boolean> | null = null;

function sessionIsPresent(): boolean {
  return Boolean(
    typeof sessionStorage !== "undefined" &&
      sessionStorage.getItem(SESSION_BEARER_KEY)?.trim(),
  );
}

/** Drop a previously shared sign-in so another tab cannot pick it up. */
function clearSharedSessionCopy(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(PORTAL_SESSION_MIRROR_KEY);
  } catch {
    /* private mode / blocked storage */
  }
}

/**
 * Sign-in stays in the tab that signed in. This only removes a leftover shared
 * copy from older builds. A duplicated tab already has its own sessionStorage.
 */
export function hydratePortalSessionFromMirror(): void {
  clearSharedSessionCopy();
}

export function installPortalSessionTabHandoff(): void {
  if (typeof window === "undefined" || handoffInstalled) return;
  handoffInstalled = true;
  clearSharedSessionCopy();
  const onPageShow = () => {
    consumePeerLogout();
  };
  window.addEventListener("pageshow", onPageShow);
  window.addEventListener("load", onPageShow);
}

/**
 * Wait only for this document's own sessionStorage. Duplicating a tab can copy
 * that storage slightly after the first script runs. Nothing is requested from
 * any other tab.
 */
function waitForThisTabSession(): Promise<boolean> {
  if (portalSessionHandoffBlocked()) return Promise.resolve(false);
  if (typeof sessionStorage === "undefined") return Promise.resolve(false);
  if (sessionIsPresent()) return Promise.resolve(true);
  if (typeof window === "undefined") return Promise.resolve(false);

  return new Promise((resolve) => {
    const started = Date.now();
    const timer = window.setInterval(() => {
      if (sessionIsPresent()) {
        window.clearInterval(timer);
        resolve(true);
        return;
      }
      if (Date.now() - started >= DUPLICATE_TAB_WAIT_MS) {
        window.clearInterval(timer);
        resolve(false);
      }
    }, 50);
  });
}

/** Resolve whether this tab itself is signed in. Does not sign in from another tab. */
export function requestPortalSessionFromOpenTab(): Promise<boolean> {
  if (portalSessionHandoffBlocked()) return Promise.resolve(false);
  if (sessionIsPresent()) return Promise.resolve(true);
  if (!inFlight) {
    inFlight = waitForThisTabSession().finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}
