/**
 * The research-budget decision flow (the creative layer):
 *
 *   "Buy only the data you need, know what it cost, keep the receipt."
 *
 * Given a focus asset, a time horizon and a hard budget, the flow:
 *   1. quotes every data tier for free (catalog + 402 challenges),
 *   2. buys exactly one $0.01 brief — and only if the budget covers it,
 *   3. emits a deterministic structured research card separating
 *      observed facts from open questions, each open question carrying
 *      the exact price of the data that would close it and why.
 *
 * It never auto-buys the deeper tiers, never invents data when the
 * budget is insufficient, and never emits trading advice.
 */
import { formatUsdc } from "./policy.js";
import type { PaymentEngine } from "./payment.js";
import { RESOURCES, type ChainSlug } from "./trust.js";

export interface ResearchInput {
  /** Focus asset symbol, e.g. "SOL". */
  asset: string;
  /** Chain slug for the chain-activity tier. */
  chain: ChainSlug;
  /** Look-ahead window in hours (brief event coverage is 48h). */
  horizonHours: number;
  /** The researcher's stated budget for this card, atomic USDC. */
  budgetAtomic: bigint;
}

export interface ResearchGap {
  question: string;
  resourceId: string;
  priceAtomic: string;
  reason: string;
}

export interface ResearchCard {
  kind: "biq-research-card";
  version: 1;
  asset: string;
  chain: string;
  horizonHours: number;
  budgetAtomic: string;
  spentAtomic: string;
  remainingAtomic: string;
  decision:
    | "BUDGET_INSUFFICIENT"
    | "BRIEF_SUFFICIENT"
    | "READY_TO_DEEPEN"
    | "NEEDS_MORE_BUDGET"
    | "PAYMENT_NOT_COMPLETED";
  observedFacts: string[];
  needsVerification: ResearchGap[];
  quotes: { resourceId: string; priceAtomic: string; signable: boolean }[];
  receipt: {
    requestId: string;
    txSignature: string | null;
    responseHash: string | null;
    amountAtomic: string;
  } | null;
  dataTimestamp: string | null;
  notes: string[];
}

export async function runResearch(
  engine: PaymentEngine,
  input: ResearchInput,
  opts: { requestId?: string } = {},
): Promise<ResearchCard> {
  const briefPrice = RESOURCES["brief"].priceAtomic;
  const quotes: ResearchCard["quotes"] = [];
  for (const id of ["brief", "event-risk", "chain-activity"] as const) {
    const q = await engine.quoteOnly(id, id === "chain-activity" ? { chain: input.chain } : {});
    quotes.push({
      resourceId: id,
      priceAtomic: RESOURCES[id].priceAtomic.toString(),
      signable: q.policyOk,
    });
  }

  const base: Omit<ResearchCard, "decision" | "observedFacts" | "needsVerification" | "receipt" | "spentAtomic" | "remainingAtomic" | "dataTimestamp" | "notes"> = {
    kind: "biq-research-card",
    version: 1,
    asset: input.asset.toUpperCase(),
    chain: input.chain,
    horizonHours: input.horizonHours,
    budgetAtomic: input.budgetAtomic.toString(),
    quotes,
  };

  if (input.budgetAtomic < briefPrice) {
    return {
      ...base,
      decision: "BUDGET_INSUFFICIENT",
      spentAtomic: "0",
      remainingAtomic: input.budgetAtomic.toString(),
      observedFacts: [],
      needsVerification: [
        {
          question: `What is the current market state for ${base.asset}?`,
          resourceId: "brief",
          priceAtomic: briefPrice.toString(),
          reason: `budget ${formatUsdc(input.budgetAtomic)} USDC is below the cheapest evidence tier (${formatUsdc(briefPrice)} USDC); no data was bought and none is invented`,
        },
      ],
      receipt: null,
      dataTimestamp: null,
      notes: ["No payment was attempted: the stated budget cannot cover the $0.01 brief."],
    };
  }

  const paid = await engine.executePaidCall("brief", {}, { requestId: opts.requestId });
  if (paid.outcome !== "DATA_VALIDATED" || !paid.data) {
    return {
      ...base,
      decision: "PAYMENT_NOT_COMPLETED",
      spentAtomic: paid.amountAtomic?.toString() ?? "0",
      remainingAtomic: (input.budgetAtomic - (paid.amountAtomic ?? 0n)).toString(),
      observedFacts: [],
      needsVerification: [],
      receipt: {
        requestId: paid.requestId,
        txSignature: paid.txSignature ?? null,
        responseHash: paid.responseHash ?? null,
        amountAtomic: paid.amountAtomic?.toString() ?? "0",
      },
      dataTimestamp: null,
      notes: [
        `The brief purchase did not complete: outcome=${paid.outcome}` +
          (paid.errorCode ? ` code=${paid.errorCode}` : "") +
          (paid.errorMessage ? ` — ${paid.errorMessage}` : ""),
      ],
    };
  }

  const data: any = paid.data;
  const facts: string[] = [];
  const assetKey = input.asset.toLowerCase();
  const coin = Array.isArray(data.coins)
    ? data.coins.find((c: any) => c.symbol?.toLowerCase() === assetKey || c.coinId?.toLowerCase() === assetKey)
    : undefined;
  if (coin) {
    facts.push(
      `${String(coin.symbol).toUpperCase()} price ${coin.price} (BIQ Price), 24h ${coin.change24h}%, 7d ${coin.change7d}%, 30d ${coin.change30d}%, market-cap rank ${coin.marketCapRank}`,
    );
  } else {
    facts.push(`The brief does not include a coin entry for ${base.asset}`);
  }
  for (const c of Array.isArray(data.coins) ? data.coins : []) {
    if (c !== coin) {
      facts.push(
        `${String(c.symbol).toUpperCase()} price ${c.price}, 24h ${c.change24h}%, 7d ${c.change7d}%, 30d ${c.change30d}%`,
      );
    }
  }
  for (const ev of Array.isArray(data.events) ? data.events : []) {
    facts.push(
      `Scheduled event within 48h: ${ev.title} (${ev.date}${ev.time ? ` ${ev.time} ET` : ""}, ${ev.category}, importance ${ev.importance})`,
    );
  }
  for (const flag of Array.isArray(data.flags) ? data.flags : []) {
    facts.push(`Risk flag: ${flag}`);
  }

  const spent = paid.amountAtomic ?? briefPrice;
  const remaining = input.budgetAtomic - spent;
  const gaps: ResearchGap[] = [];
  if (input.horizonHours > 48) {
    gaps.push({
      question: `Which scheduled events land in the next ${input.horizonHours}h?`,
      resourceId: "event-risk",
      priceAtomic: RESOURCES["event-risk"].priceAtomic.toString(),
      reason: `the brief only covers the next 48h of events; the stated horizon is ${input.horizonHours}h`,
    });
  }
  gaps.push({
    question: `Is on-chain activity on ${input.chain} confirming or contradicting the price picture?`,
    resourceId: "chain-activity",
    priceAtomic: RESOURCES["chain-activity"].priceAtomic.toString(),
    reason: "the brief contains prices and events only; it has no network activity metrics",
  });

  const affordable = gaps.filter((g) => BigInt(g.priceAtomic) <= remaining);
  const decision =
    gaps.length === 0 ? "BRIEF_SUFFICIENT" : affordable.length > 0 ? "READY_TO_DEEPEN" : "NEEDS_MORE_BUDGET";

  return {
    ...base,
    decision,
    spentAtomic: spent.toString(),
    remainingAtomic: remaining.toString(),
    observedFacts: facts,
    needsVerification: gaps,
    receipt: {
      requestId: paid.requestId,
      txSignature: paid.txSignature ?? null,
      responseHash: paid.responseHash ?? null,
      amountAtomic: spent.toString(),
    },
    dataTimestamp: typeof data.asOf === "string" ? data.asOf : null,
    notes: [
      "Deeper tiers are quoted, never auto-purchased; buying one needs a budget that covers it and an explicit operator decision.",
      "Facts above are the vendor's figures as returned; this card makes no trading recommendation.",
    ],
  };
}

/** Deterministic Markdown rendering of a research card. */
export function renderResearchCardMarkdown(card: ResearchCard): string {
  const lines: string[] = [];
  lines.push(`# Research card — ${card.asset} / next ${card.horizonHours}h`);
  lines.push("");
  lines.push(`- Decision: **${card.decision}**`);
  lines.push(
    `- Budget: ${formatUsdc(BigInt(card.budgetAtomic))} USDC · Spent: ${formatUsdc(BigInt(card.spentAtomic))} USDC · Remaining: ${formatUsdc(BigInt(card.remainingAtomic))} USDC`,
  );
  if (card.dataTimestamp) lines.push(`- Data as of: ${card.dataTimestamp}`);
  if (card.receipt) {
    lines.push(
      `- Payment receipt: request \`${card.receipt.requestId}\`, tx \`${card.receipt.txSignature ?? "n/a"}\`, response hash \`${card.receipt.responseHash ?? "n/a"}\``,
    );
  }
  lines.push("");
  lines.push("## Observed facts");
  if (card.observedFacts.length === 0) lines.push("- (none — no data was purchased)");
  for (const f of card.observedFacts) lines.push(`- ${f}`);
  lines.push("");
  lines.push("## Needs verification (priced, not purchased)");
  if (card.needsVerification.length === 0) lines.push("- (nothing outstanding)");
  for (const g of card.needsVerification) {
    lines.push(`- ${g.question} → \`${g.resourceId}\` at ${formatUsdc(BigInt(g.priceAtomic))} USDC — ${g.reason}`);
  }
  lines.push("");
  lines.push("## Notes");
  for (const n of card.notes) lines.push(`- ${n}`);
  lines.push("");
  return lines.join("\n");
}
