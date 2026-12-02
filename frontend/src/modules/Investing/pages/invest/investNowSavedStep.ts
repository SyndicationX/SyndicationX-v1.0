import type { MyLpDealInvestNowCommitmentPayload } from "@/modules/Syndication/Deals/api/lpInvestNowCommitmentApi"
import type { InvestorQuestionnaireConfig } from "@/modules/Syndication/Deals/tabs/esign_templates/investorQuestionnaire.types"
import { buildInvestNowFlowSteps, type InvestNowFlowStep } from "./investNowFlowSteps"
import type { VisibleQuestionnaireSection } from "./investNowEsignContext"
import { validateInvestNowQuestionnaireSection } from "./investNowQuestionnaireValidation"

function hasW9NameAddress(
  w9: MyLpDealInvestNowCommitmentPayload["w9Form"],
): boolean {
  if (!w9) return false
  const name = String(w9.name ?? "").trim()
  const line = String(w9.address_line ?? w9.addressLine ?? "").trim()
  const street = String(w9.street1 ?? "").trim()
  const city = String(w9.city ?? "").trim()
  const state = String(w9.state ?? "").trim()
  const zip = String(w9.zip ?? "").trim()
  return Boolean(name && (line || (street && city && state && zip)))
}

function stepIndex(
  flowSteps: InvestNowFlowStep[],
  kind: InvestNowFlowStep["kind"],
  sectionId?: string,
): number {
  const idx = flowSteps.findIndex((step) => {
    if (step.kind !== kind) return false
    if (kind === "questionnaire" && step.kind === "questionnaire") {
      return step.sectionId === sectionId
    }
    return true
  })
  return idx >= 0 ? idx : 0
}

/** Answers saved on this investment. Prior-deal answers are prefill only. */
function commitmentQuestionnaireAnswers(
  saved: MyLpDealInvestNowCommitmentPayload,
): Record<string, string> {
  return saved.questionnaireAnswers ?? {}
}

function isSoftCommittedStatus(status: string | null | undefined): boolean {
  const value = String(status ?? "").trim().toLowerCase()
  return value === "soft committed" || value === "soft commitment"
}

function isReadyToSignStatus(status: string | null | undefined): boolean {
  return String(status ?? "").trim().toLowerCase() === "ready to sign"
}

/** Set only when the investor submits the W-9 step, not when a profile prefills it. */
function w9StepWasSubmitted(
  w9: MyLpDealInvestNowCommitmentPayload["w9Form"],
): boolean {
  if (!w9) return false
  const flag = String(w9.w9_completed ?? w9.w9Completed ?? "")
    .trim()
    .toLowerCase()
  return flag === "yes" || flag === "true"
}

function questionnaireSectionIsIncomplete(params: {
  sectionId: string
  answers: Record<string, string>
  questionnaireConfig: InvestorQuestionnaireConfig | null
}): boolean {
  if (params.questionnaireConfig) {
    return (
      validateInvestNowQuestionnaireSection({
        config: params.questionnaireConfig,
        sectionId: params.sectionId,
        answers: params.answers,
      }) != null
    )
  }
  return !Object.entries(params.answers).some(([id, value]) => {
    if (!String(value ?? "").trim()) return false
    return id === params.sectionId || id.startsWith(`${params.sectionId}.`)
  })
}

/**
 * First incomplete wizard step from server-saved progress.
 * Resume investing opens here so a finished Investor, Investment, questionnaire,
 * or W-9 step is not shown again.
 */
export function investNowStepIndexFromSavedProgress(params: {
  saved: MyLpDealInvestNowCommitmentPayload
  showQuestionnaire: boolean
  visibleSections: VisibleQuestionnaireSection[]
  questionnaireConfig: InvestorQuestionnaireConfig | null
  esignWasSent?: boolean
  /** Open to Soft Commitment: profile and investment only. */
  softCommitOnly?: boolean
}): number {
  const flowSteps = buildInvestNowFlowSteps({
    showQuestionnaire: params.softCommitOnly ? false : params.showQuestionnaire,
    visibleSections: params.softCommitOnly ? [] : params.visibleSections,
    softCommitOnly: params.softCommitOnly,
  })
  if (flowSteps.length === 0) return 0

  const profileSelected = Boolean(
    params.saved.userInvestorProfileId?.trim() || params.saved.profileId?.trim(),
  )
  const classSelected = Boolean(params.saved.investorClass?.trim())
  const softCommitted = isSoftCommittedStatus(params.saved.status)
  if (!profileSelected || (!classSelected && !softCommitted)) return 0

  const amount = Number(
    String(params.saved.committedAmount ?? "").replace(/[$,\s]/g, ""),
  )
  const hasAmount = Number.isFinite(amount) && amount > 0
  const hasFunding = Boolean(params.saved.fundingMethod?.trim())
  if (params.softCommitOnly) {
    return stepIndex(flowSteps, "investment")
  }
  if (!softCommitted && (!hasAmount || !hasFunding)) {
    return stepIndex(flowSteps, "investment")
  }

  const questionnaireStep = firstIncompleteQuestionnaireStep(params, flowSteps)
  if (questionnaireStep != null) return questionnaireStep

  if (
    params.esignWasSent ||
    isReadyToSignStatus(params.saved.status) ||
    w9StepWasSubmitted(params.saved.w9Form)
  ) {
    return stepIndex(flowSteps, "esignatures")
  }

  /**
   * Soft commitment already saved the profile and amount. Continue at the W-9
   * when this deal has no questionnaire, or after the questionnaire is filled.
   * A profile-prefilled W-9 is not a completed W-9.
   */
  if (softCommitted) {
    return stepIndex(flowSteps, "w9")
  }

  if (hasW9NameAddress(params.saved.w9Form)) {
    return stepIndex(flowSteps, "esignatures")
  }

  return stepIndex(flowSteps, "w9")
}

/**
 * First questionnaire section this investor has not finished on this deal.
 * Answers copied from an earlier investment do not count as filled.
 */
function firstIncompleteQuestionnaireStep(
  params: {
    saved: MyLpDealInvestNowCommitmentPayload
    showQuestionnaire: boolean
    visibleSections: VisibleQuestionnaireSection[]
    questionnaireConfig: InvestorQuestionnaireConfig | null
  },
  flowSteps: InvestNowFlowStep[],
): number | null {
  if (!params.showQuestionnaire || params.visibleSections.length === 0) return null
  const answers = commitmentQuestionnaireAnswers(params.saved)
  const anySaved = Object.values(answers).some((value) =>
    String(value ?? "").trim(),
  )
  if (!anySaved) {
    return stepIndex(flowSteps, "questionnaire", params.visibleSections[0]?.id)
  }
  for (const section of params.visibleSections) {
    if (
      questionnaireSectionIsIncomplete({
        sectionId: section.id,
        answers,
        questionnaireConfig: params.questionnaireConfig,
      })
    ) {
      return stepIndex(flowSteps, "questionnaire", section.id)
    }
  }
  return null
}
