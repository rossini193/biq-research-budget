/**
 * Native Solana Agent Kit plugin: registers the three BIQ actions with
 * strict zod input schemas (whitelisted fields only — no URLs, no
 * recipients, no amounts, no keys can be injected through an action call).
 *
 * Payment behaviour is governed entirely by the PaymentEngine's budget
 * policy. Under the shipped defaults only `biq_brief` can ever be paid
 * (once, $0.01, and only with `confirm: true`); the other two actions
 * return a live quote plus the vendor's published sample and, if asked to
 * confirm, surface the policy denial — the signer is never invoked.
 */
import { z } from "zod";
import type { Action, Plugin, SolanaAgentKit } from "solana-agent-kit";
import type { PaymentEngine } from "./payment.js";
import { formatUsdc } from "./policy.js";
import { runResearch, type ResearchCard } from "./research.js";
import { SAMPLE_OUTPUTS } from "./samples.js";
import { CHAIN_SLUGS, RESOURCES } from "./trust.js";

function quoteSummary(q: Awaited<ReturnType<PaymentEngine["quoteOnly"]>>): Record<string, unknown> {
  return {
    resource: q.resourceId,
    url: q.url,
    quotedAmountAtomic: q.quote?.amount ?? null,
    quotedAmountUsdc: q.quote ? formatUsdc(BigInt(q.quote.amount)) : null,
    network: q.quote?.network ?? null,
    recipient: q.quote?.payTo ?? null,
    signableUnderCurrentPolicy: q.policyOk,
    policyCode: q.policyCode ?? null,
    policyReason: q.policyReason ?? q.errorMessage ?? null,
  };
}

export function createBiqPlugin(engine: PaymentEngine): Plugin {
  let agentRef: SolanaAgentKit | undefined;

  const briefAction: Action = {
    name: "biq_brief",
    similes: ["market brief", "buy the $0.01 brief", "biq market brief", "morning brief"],
    description:
      "Buy the Blockchain IQ market brief ($0.01 via x402 on Solana) through the budget-guarded payment engine. Without confirm=true it only returns the live quote and signs nothing.",
    examples: [
      [
        {
          input: {},
          output: { action: "quote_only" },
          explanation: "No confirmation: returns the live quote; nothing is signed or paid.",
        },
      ],
      [
        {
          input: { confirm: true },
          output: { action: "paid", outcome: "DATA_VALIDATED" },
          explanation: "Confirmed: pays $0.01 for the brief if the budget policy allows it.",
        },
      ],
    ],
    schema: z.object({ confirm: z.boolean().optional() }).strict(),
    handler: async (_agent, input) => {
      if (input.confirm !== true) {
        const q = await engine.quoteOnly("brief");
        return { action: "quote_only", ...quoteSummary(q), note: "Pass confirm=true to pay. Nothing was signed." };
      }
      const r = await engine.executePaidCall("brief");
      return {
        action: "paid",
        outcome: r.outcome,
        requestId: r.requestId,
        amountAtomic: r.amountAtomic?.toString() ?? null,
        txSignature: r.txSignature ?? null,
        data: r.data ?? null,
        errorCode: r.errorCode ?? null,
        errorMessage: r.errorMessage ?? null,
      };
    },
  };

  const eventRiskAction: Action = {
    name: "biq_event_risk",
    similes: ["event risk", "event calendar", "upcoming events risk"],
    description:
      "Quote Blockchain IQ event-risk data ($0.05). Under the shipped budget authorization this tier is quote-only: returns the live quote and the vendor's published sample. A confirm attempt surfaces the policy denial and signs nothing.",
    examples: [
      [
        {
          input: { days: 7, minImportance: 2 },
          output: { action: "quote_only" },
          explanation: "Returns the live $0.05 quote plus the published sample output.",
        },
      ],
    ],
    schema: z
      .object({
        days: z.number().int().min(1).max(90).optional(),
        minImportance: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
        confirm: z.boolean().optional(),
      })
      .strict(),
    handler: async (_agent, input) => {
      const params = { days: input.days, minImportance: input.minImportance };
      if (input.confirm === true) {
        const r = await engine.executePaidCall("event-risk", params);
        return {
          action: "paid_attempt",
          outcome: r.outcome,
          requestId: r.requestId,
          errorCode: r.errorCode ?? null,
          errorMessage: r.errorMessage ?? null,
          note: "Under the shipped defaults this tier is locked; the denial above is the guard working as designed.",
        };
      }
      const q = await engine.quoteOnly("event-risk", params);
      return {
        action: "quote_only",
        ...quoteSummary(q),
        sample: SAMPLE_OUTPUTS["event-risk"],
        sampleNote: "Published sample from the free catalog — not live paid data.",
      };
    },
  };

  const chainActivityAction: Action = {
    name: "biq_chain_activity",
    similes: ["chain activity", "network activity", "on-chain activity"],
    description:
      "Quote Blockchain IQ network-activity data for one chain ($0.03). Under the shipped budget authorization this tier is quote-only: returns the live quote and the vendor's published sample.",
    examples: [
      [
        {
          input: { chain: "solana-network" },
          output: { action: "quote_only" },
          explanation: "Returns the live $0.03 quote plus the published sample output.",
        },
      ],
    ],
    schema: z
      .object({
        chain: z.enum(CHAIN_SLUGS as unknown as [string, ...string[]]),
        confirm: z.boolean().optional(),
      })
      .strict(),
    handler: async (_agent, input) => {
      const params = { chain: input.chain as string };
      if (input.confirm === true) {
        const r = await engine.executePaidCall("chain-activity", params);
        return {
          action: "paid_attempt",
          outcome: r.outcome,
          requestId: r.requestId,
          errorCode: r.errorCode ?? null,
          errorMessage: r.errorMessage ?? null,
          note: "Under the shipped defaults this tier is locked; the denial above is the guard working as designed.",
        };
      }
      const q = await engine.quoteOnly("chain-activity", params);
      return {
        action: "quote_only",
        ...quoteSummary(q),
        sample: SAMPLE_OUTPUTS["chain-activity"],
        sampleNote: "Published sample from the free catalog — not live paid data.",
      };
    },
  };

  const plugin: Plugin = {
    name: "biq-research-budget",
    methods: {
      biqQuote: (resourceId: string, params?: Record<string, unknown>) =>
        engine.quoteOnly(resourceId, params ?? {}),
      biqBuyBrief: () => engine.executePaidCall("brief"),
      biqResearchCard: (input: {
        asset: string;
        chain: (typeof CHAIN_SLUGS)[number];
        horizonHours: number;
        budgetAtomic: bigint;
      }): Promise<ResearchCard> => runResearch(engine, input),
      biqCatalogPrices: () =>
        Object.values(RESOURCES).map((r) => ({
          id: r.id,
          title: r.title,
          priceAtomic: r.priceAtomic.toString(),
          priceUsdc: formatUsdc(r.priceAtomic),
        })),
    },
    actions: [briefAction, eventRiskAction, chainActivityAction],
    initialize(agent: SolanaAgentKit) {
      agentRef = agent;
    },
  };
  void agentRef;
  return plugin;
}
