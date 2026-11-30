import { runPool } from "@/common/hooks/useCachedResource"
import { isPlatformAdmin } from "@/common/auth/roleUtils"
import { fetchContacts } from "../contacts/api/contactsApi"
import {
  fetchFeedbackPage,
  fetchMyFeedback,
} from "@/modules/feedback/api/feedbackApi"
import {
  fetchDealInvestorClasses,
  fetchDealInvestors,
  fetchDealsList,
} from "../Deals/api/dealsApi"
import { fetchDistributionSetup } from "../Deals/distribution-setup/api/distributionSetupApi"
import {
  acceptedAmountForPayload,
  formatUsdDashboardAmount,
  sumPriorDistributionsAmount,
  targetAmountNumberForDeal,
} from "../Deals/dealsDashboardMoney"
import type { DealListRow } from "../Deals/types/deals.types"

export interface SyndicationDashboardSummary {
  dealCount: number
  /** Sum of investor rows across all deals (investment line items). */
  totalInvestorRows: number
  totalTargetDisplay: string
  totalDistributionsDisplay: string
  totalCommittedDisplay: string
  contactsCount: number
  /**
   * Platform admin: feedback from the selected organization.
   * Everyone else: feedback the signed-in user submitted.
   */
  reviewsCount: number
}

async function reviewsCountForDashboard(
  participantDeals: boolean,
): Promise<number> {
  if (!participantDeals && isPlatformAdmin()) {
    try {
      const page = await fetchFeedbackPage({
        admin: true,
        page: 1,
        pageSize: 1,
        search: "",
        sort: null,
      })
      return page.total
    } catch {
      return 0
    }
  }
  const feedback = await fetchMyFeedback()
  return feedback.ok ? feedback.items.length : 0
}

async function loadDashboardSummaryForDealList(
  listOptions: { includeParticipantDeals?: boolean } | undefined,
): Promise<SyndicationDashboardSummary> {
  const participantDeals = listOptions?.includeParticipantDeals === true
  const [list, contacts, reviewsCount] = await Promise.all([
    fetchDealsList(listOptions),
    fetchContacts({ lean: true }),
    reviewsCountForDashboard(participantDeals),
  ])

  const contactsCount = contacts.length

  if (list.length === 0) {
    return {
      dealCount: 0,
      totalInvestorRows: 0,
      totalTargetDisplay: formatUsdDashboardAmount(0),
      totalDistributionsDisplay: formatUsdDashboardAmount(0),
      totalCommittedDisplay: formatUsdDashboardAmount(0),
      contactsCount,
      reviewsCount,
    }
  }

  const perDeal: Array<{
    row: DealListRow
    payload: Awaited<ReturnType<typeof fetchDealInvestors>>
    classes: Awaited<ReturnType<typeof fetchDealInvestorClasses>>
    distSetup: Awaited<ReturnType<typeof fetchDistributionSetup>> | null
  }> = []
  await runPool(list, 4, async (row) => {
    const [payload, classes, distSetup] = await Promise.all([
      fetchDealInvestors(row.id, { lpInvestorsOnly: true }),
      fetchDealInvestorClasses(row.id),
      fetchDistributionSetup(row.id).catch(() => null),
    ])
    perDeal.push({ row, payload, classes, distSetup })
  })

  let totalInvestorRows = 0
  let sumTarget = 0
  let sumAccepted = 0
  let sumDistributed = 0

  for (const { row, payload, classes, distSetup } of perDeal) {
    totalInvestorRows += payload.investors.length
    sumTarget += targetAmountNumberForDeal(row, classes)
    sumAccepted += acceptedAmountForPayload(payload)
    sumDistributed += sumPriorDistributionsAmount(distSetup?.priorDistributions)
  }

  return {
    dealCount: list.length,
    totalInvestorRows,
    totalTargetDisplay: formatUsdDashboardAmount(sumTarget),
    totalDistributionsDisplay: formatUsdDashboardAmount(sumDistributed),
    totalCommittedDisplay: formatUsdDashboardAmount(sumAccepted),
    contactsCount,
    reviewsCount,
  }
}

/**
 * Loads aggregate metrics for the syndicating dashboard cards.
 * - Total target amount = sum of offering sizes (investor classes per deal), else deal raise target.
 * - Total distributions = sum of completed distribution cash across all deals.
 * - Total committed = sum of accepted investment amounts across all deals.
 */
export async function loadSyndicationDashboardSummary(): Promise<SyndicationDashboardSummary> {
  return loadDashboardSummaryForDealList(undefined)
}

/**
 * Investing home: same KPI math as syndicating, over `GET /deals?includeParticipantDeals=1`
 * (company deals plus deals where the viewer is on the roster).
 */
export async function loadInvestingDashboardSummary(): Promise<SyndicationDashboardSummary> {
  return loadDashboardSummaryForDealList({ includeParticipantDeals: true })
}
