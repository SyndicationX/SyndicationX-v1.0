import { decodeJwtPayload } from "../../modules/auth/utils/decode-jwt-payload";
import { clearLastSessionActivity } from "./idleSession";
import {
  clearPortalSessionStorage,
  PORTAL_LOGOUT_SIGNAL_KEY,
  PORTAL_SESSION_MIRROR_KEY,
  SESSION_BEARER_KEY,
} from "./sessionKeys";

const CHANNEL_NAME = "portal-auth-logout";

/** Stored on the shared session copy so a tab opened after logout cannot reuse it. */
export const MIRROR_LOGOUT_SIGNAL_FIELD = "logoutSignalSeen";

let observedSignal = "";
let publishedSignal = "";
let mirrorWritesBlocked = false;
let leaving = false;
let installed = false;

function currentLogoutSignal(): string {
  if (typeof localStorage === "undefined") return "";
  try {
    return localStorage.getItem(PORTAL_LOGOUT_SIGNAL_KEY)?.trim() ?? "";
  } catch {
    return "";
  }
}

function logoutSignalMs(signal: string): number {
  const ms = Number.parseInt(signal, 10);
  return Number.isFinite(ms) ? ms : 0;
}

function accessTokenIssuedAtMs(token: string): number {
  const payload = decodeJwtPayload<{ iat?: unknown }>(token);
  return typeof payload?.iat === "number" ? payload.iat * 1000 : 0;
}

function currentAccessToken(): string {
  if (typeof sessionStorage === "undefined") return "";
  return sessionStorage.getItem(SESSION_BEARER_KEY)?.trim() ?? "";
}

/** This tab's access token was issued before the latest logout in this browser. */
function tokenIssuedBeforeLogout(): boolean {
  const signalMs = logoutSignalMs(currentLogoutSignal());
  if (!signalMs) return false;
  const token = currentAccessToken();
  if (!token) return false;
  const issuedAt = accessTokenIssuedAtMs(token);
  if (!issuedAt) return true;
  return issuedAt <= signalMs;
}

function clearSharedSessionMirror(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(PORTAL_SESSION_MIRROR_KEY);
  } catch {
    /* private mode / blocked storage */
  }
}

/**
 * True while this tab must not copy or accept a sign-in.
 * The tab that started logout is included so it cannot publish the session again.
 */
export function portalSessionHandoffBlocked(): boolean {
  if (mirrorWritesBlocked) return true;
  if (publishedSignal && currentLogoutSignal() === publishedSignal) return true;
  return currentLogoutSignal() !== observedSignal;
}

/** Signal value stamped onto the shared session copy while this tab is signed in. */
export function logoutSignalSeenForMirror(): string {
  return observedSignal;
}

function redirectToSignIn(): void {
  if (typeof window === "undefined") return;
  const path = window.location.pathname;
  if (path.includes("/signin") || path.includes("/signup")) return;
  window.location.replace("/signin");
}

/**
 * Drop this tab's sign-in when another tab logged out, or when this document
 * loaded with a token from before that logout.
 * Returns true when the sign-in was cleared.
 */
export function consumePeerLogout(): boolean {
  if (leaving) return true;
  if (publishedSignal && currentLogoutSignal() === publishedSignal) return false;

  const signal = currentLogoutSignal();
  const changed = signal !== observedSignal;
  const predates = tokenIssuedBeforeLogout();
  if (!changed && !predates) return false;

  observedSignal = signal;
  const hadSession = Boolean(currentAccessToken());
  clearSharedSessionMirror();
  if (!hadSession && !predates) return false;

  leaving = true;
  mirrorWritesBlocked = true;
  clearPortalSessionStorage();
  clearSharedSessionMirror();
  clearLastSessionActivity();
  redirectToSignIn();
  return true;
}

/** A new sign-in on the tab that logged out may publish a session again. */
export function notePortalLogin(accessToken: string): boolean {
  if (leaving) return false;
  if (!publishedSignal) return true;
  const issuedAt = accessTokenIssuedAtMs(accessToken);
  const signalMs = logoutSignalMs(publishedSignal);
  if (signalMs && issuedAt && issuedAt <= signalMs) return false;
  publishedSignal = "";
  mirrorWritesBlocked = false;
  leaving = false;
  observedSignal = currentLogoutSignal();
  return true;
}

let senderChannel: BroadcastChannel | null = null;

function postLogout(signal: string): void {
  if (typeof BroadcastChannel === "undefined") return;
  if (!senderChannel) senderChannel = new BroadcastChannel(CHANNEL_NAME);
  senderChannel.postMessage({ type: "logout", signal });
}

/** Tell every other tab in this browser to leave the signed-in session. */
export function publishPortalLogoutToOtherTabs(): void {
  if (typeof localStorage === "undefined") return;
  const signal = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  publishedSignal = signal;
  observedSignal = signal;
  mirrorWritesBlocked = true;
  try {
    localStorage.setItem(PORTAL_LOGOUT_SIGNAL_KEY, signal);
  } catch {
    /* private mode / blocked storage */
  }
  clearSharedSessionMirror();
  postLogout(signal);
}

/** Listen for a logout started in another tab. Call before session hydration. */
export function installPortalLogoutTabSync(): void {
  if (typeof window === "undefined" || installed) return;
  installed = true;
  observedSignal = currentLogoutSignal();
  consumePeerLogout();

  window.addEventListener("storage", (event) => {
    if (event.key !== PORTAL_LOGOUT_SIGNAL_KEY) return;
    consumePeerLogout();
  });
  window.addEventListener("pageshow", () => {
    consumePeerLogout();
  });

  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel(CHANNEL_NAME);
  channel.onmessage = (event: MessageEvent<{ type?: string }>) => {
    if (event.data?.type !== "logout") return;
    consumePeerLogout();
  };
}
