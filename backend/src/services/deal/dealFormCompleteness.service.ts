import { isDealStageDraft } from "../../constants/deal-lifecycle/deal-stage.js";
import type { AddDealFormRow } from "../../schema/deal.schema/add-deal-form.schema.js";
import { listAddDealFormsByIds } from "./dealForm.service.js";

/** Matches create-deal autosave placeholders (`buildCreateDealFormDataForAutosave`). */
export const DEAL_FORM_AUTOSAVE_PLACEHOLDER = "Pending";

export function isDealFormAutosavePlaceholder(
  value: string | null | undefined,
): boolean {
  return (
    String(value ?? "").trim().toLowerCase() ===
    DEAL_FORM_AUTOSAVE_PLACEHOLDER.toLowerCase()
  );
}

/** Wizard autosave that never received real offering fields. */
export function isAbandonedDealAutosave(
  row: Pick<AddDealFormRow, "secType" | "owningEntityName" | "propertyName">,
): boolean {
  if (isDealFormAutosavePlaceholder(row.secType)) return true;
  if (isDealFormAutosavePlaceholder(row.owningEntityName)) return true;
  if (isDealFormAutosavePlaceholder(row.propertyName)) return true;
  return false;
}

/**
 * True when the deal wizard is unfinished: lifecycle Draft and/or required fields
 * still hold autosave placeholders. City is excluded — the wizard never requires it to
 * save, so its placeholder survives on completed deals.
 */
export function isAddDealFormIncomplete(
  row: Pick<
    AddDealFormRow,
    "dealStage" | "secType" | "owningEntityName" | "propertyName"
  >,
): boolean {
  if (isDealStageDraft(row.dealStage)) return true;
  if (isDealFormAutosavePlaceholder(row.secType)) return true;
  if (isDealFormAutosavePlaceholder(row.owningEntityName)) return true;
  if (isDealFormAutosavePlaceholder(row.propertyName)) return true;
  return false;
}

/**
 * Hide unfinished wizard autosaves. A Draft deal with real offering fields stays
 * visible so it can appear under Opportunities.
 */
export async function omitDraftStageDealIds(dealIds: string[]): Promise<string[]> {
  const ids = [...new Set(dealIds.map((id) => String(id ?? "").trim()).filter(Boolean))];
  if (ids.length === 0) return [];
  const rows = await listAddDealFormsByIds(ids);
  const hidden = new Set(
    rows
      .filter(
        (row) =>
          isDealStageDraft(row.dealStage) && isAbandonedDealAutosave(row),
      )
      .map((row) => String(row.id).trim().toLowerCase()),
  );
  if (hidden.size === 0) return ids;
  return ids.filter((id) => !hidden.has(id.toLowerCase()));
}

/**
 * Investors can see a Draft deal (Opportunities). Unfinished wizard autosaves stay hidden.
 */
export async function filterDealIdsVisibleToInvestors(
  dealIds: string[],
): Promise<string[]> {
  const ids = [...new Set(dealIds.map((id) => String(id ?? "").trim()).filter(Boolean))];
  if (ids.length === 0) return [];
  const rows = await listAddDealFormsByIds(ids);
  const allowed = new Set(
    rows
      .filter((row) => {
        if (isAbandonedDealAutosave(row)) return false;
        if (isDealStageDraft(row.dealStage)) return true;
        return !isAddDealFormIncomplete(row);
      })
      .map((row) => String(row.id)),
  );
  return ids.filter((id) => allowed.has(id));
}
