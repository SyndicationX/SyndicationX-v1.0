export const DEAL_STAGES = [
  "draft",
  "capital_raising",
  "asset_managing",
  "liquidated",
] as const

export type DealStage = (typeof DEAL_STAGES)[number]

/** Normalize DB / form aliases to canonical stage keys. */
/** True when lifecycle stage is Draft (any stored alias). */
export function isDealStageDraft(raw: string | null | undefined): boolean {
  return normalizeDealStageCanonical(raw) === "draft"
}

/** True when lifecycle stage is Liquidated. */
export function isDealStageLiquidated(raw: string | null | undefined): boolean {
  return normalizeDealStageCanonical(raw) === "liquidated"
}

/** Asset Managing is billed when that stage is selected. Capital Raising stays free until Open to Soft Commitment. */
export function isDealStageSaasBillable(
  raw: string | null | undefined,
): boolean {
  return normalizeDealStageCanonical(raw) === "asset_managing"
}

export const DEAL_STAGE_REVERT_PLATFORM_ADMIN_MESSAGE =
  "Contact a platform admin. Only a platform admin can change the deal stage back to Draft or Capital Raising from Asset Managing or Liquidated."

/**
 * Moving from Asset Managing or Liquidated back to Draft or Capital Raising
 * is limited to platform admins.
 */
export function dealStageRevertRequiresPlatformAdmin(
  currentStage: string | null | undefined,
  nextStage: string | null | undefined,
): boolean {
  const from = normalizeDealStageCanonical(currentStage)
  const to = normalizeDealStageCanonical(nextStage)
  if (!from || !to || from === to) return false
  const locked = from === "asset_managing" || from === "liquidated"
  const early = to === "draft" || to === "capital_raising"
  return locked && early
}

/** Draft and liquidated deals cannot copy or share offering preview links. */
export function isDealStageOfferingShareBlocked(
  raw: string | null | undefined,
): boolean {
  const stage = normalizeDealStageCanonical(raw)
  return stage === "draft" || stage === "liquidated"
}

export function normalizeDealStageCanonical(
  raw: string | null | undefined,
): DealStage | null {
  const key = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_")
  switch (key) {
    case "draft":
      return "draft"
    case "capital_raising":
    case "raising_capital":
      return "capital_raising"
    case "asset_managing":
    case "managing_asset":
      return "asset_managing"
    case "liquidated":
      return "liquidated"
    default:
      return null
  }
}
