/**
 * What can be bought. Prices match Web3Forms' list prices (web3forms.com/llms.txt, read 14 Dec 2026: Pro $15 a
 * month or $149 a year, Agency $39 or $399) while our limits are at least double theirs (owner decision 14 Dec 2026).
 * Amounts are US cents. The Dodo products are created from this list by scripts/dodo-setup.mjs; their ids reach the
 * Worker as the DODO_PRODUCTS secret.
 */

export type PaidPlan = "pro" | "agency";
export type BillingInterval = "month" | "year";

export interface CatalogItem {
  key: `${PaidPlan}_${BillingInterval}`;
  plan: PaidPlan;
  interval: BillingInterval;
  cents: number;
  name: string;
  description: string;
}

export const PLAN_RANK: Record<string, number> = { free: 0, pro: 1, agency: 2 };

export const CATALOG: readonly CatalogItem[] = [
  {
    key: "pro_month",
    plan: "pro",
    interval: "month",
    cents: 1500,
    name: "WebfreeForm Pro (monthly)",
    description: "WebfreeForm Pro: 20,000 form submissions a month, 5 recipients per form, 1-year history. Billed monthly. Cancel anytime.",
  },
  {
    key: "pro_year",
    plan: "pro",
    interval: "year",
    cents: 14900,
    name: "WebfreeForm Pro (yearly)",
    description: "WebfreeForm Pro: 20,000 form submissions a month, 5 recipients per form, 1-year history. Billed yearly. Cancel anytime.",
  },
  {
    key: "agency_month",
    plan: "agency",
    interval: "month",
    cents: 3900,
    name: "WebfreeForm Agency (monthly)",
    description: "WebfreeForm Agency: 50,000 form submissions a month, 20 recipients per form, a team of 20. Billed monthly. Cancel anytime.",
  },
  {
    key: "agency_year",
    plan: "agency",
    interval: "year",
    cents: 39900,
    name: "WebfreeForm Agency (yearly)",
    description: "WebfreeForm Agency: 50,000 form submissions a month, 20 recipients per form, a team of 20. Billed yearly. Cancel anytime.",
  },
];
