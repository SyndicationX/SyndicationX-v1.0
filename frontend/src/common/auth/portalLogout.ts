import { clearPortalNotificationsCache } from "@/modules/notifications/api/fetchPortalNotifications";
import { revokeAuthTokens } from "./authTokensApi";
import { clearLastSessionActivity } from "./idleSession";
import { publishPortalLogoutToOtherTabs } from "./portalLogoutBroadcast";
import {
  clearPortalSessionStorage,
  PORTAL_SESSION_MIRROR_KEY,
} from "./sessionKeys";
import { recordActivityLogout } from "./userActivityApi";

export type PortalLogoutReason = "idle" | "manual";

export type PortalLogoutOptions = {
  /** Clear every other open tab in this browser. Omit when a different account is taking over. */
  notifyOtherTabs?: boolean;
};

/** End portal session: activity log, revoke tokens, clear storage. */
export async function performPortalLogout(
  options?: PortalLogoutOptions,
): Promise<void> {
  if (options?.notifyOtherTabs) {
    publishPortalLogoutToOtherTabs();
  }
  await recordActivityLogout();
  await revokeAuthTokens();
  clearPortalSessionStorage();
  if (options?.notifyOtherTabs) {
    try {
      localStorage.removeItem(PORTAL_SESSION_MIRROR_KEY);
    } catch {
      /* private mode / blocked storage */
    }
  }
  clearLastSessionActivity();
  clearPortalNotificationsCache();
}
