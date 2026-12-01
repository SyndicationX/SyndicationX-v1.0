export const DEAL_STAGES = [
  "draft",
  "capital_raising",
  "asset_managing",
  "liquidated",
] as const;

export type DealStage = (typeof DEAL_STAGES)[number];

/** True when lifecycle stage is Draft (any stored alias). */
export function isDealStageDraft(raw: string | null | undefined): boolean {
  return normalizeDealStageCanonical(raw) === "draft";
}

export const DEAL_STAGE_REVERT_PLATFORM_ADMIN_MESSAGE =
  "Contact a platform admin. Only a platform admin can change the deal stage back to Draft or Capital Raising from Asset Managing or Liquidated.";

/**
 * Moving from Asset Managing or Liquidated back to Draft or Capital Raising
 * is limited to platform admins.
 */
export function dealStageRevertRequiresPlatformAdmin(
  currentStage: string | null | undefined,
  nextStage: string | null | undefined,
): boolean {
  const from = normalizeDealStageCanonical(currentStage);
  const to = normalizeDealStageCanonical(nextStage);
  if (!from || !to || from === to) return false;
  const locked = from === "asset_managing" || from === "liquidated";
  const early = to === "draft" || to === "capital_raising";
  return locked && early;
}

/** Normalize DB / form aliases to canonical stage keys. */
export function normalizeDealStageCanonical(
  raw: string | null | undefined,
): DealStage | null {
  const key = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");
  switch (key) {
    case "draft":
      return "draft";
    case "capital_raising":
    case "raising_capital":
    case "capital_raising_stage":
      return "capital_raising";
    case "asset_managing":
    case "managing_asset":
      return "asset_managing";
    case "liquidated":
      return "liquidated";
    default:
      return null;
  }
}
