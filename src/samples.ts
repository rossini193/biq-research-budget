/** Published sample outputs from the free public catalog
 *  (GET https://www.blockchainiq.co/api/x402/v1, fetched 2026-12-01).
 *  These are the vendor's own examples, used for the zero-payment demo
 *  and for tests. They are SAMPLES — never presented as live paid data.
 */
export const SAMPLE_OUTPUTS: Record<string, unknown> = {
  "brief": {
    "source": "Blockchain IQ",
    "disclaimer": "Market data and analysis, not investment advice.",
    "terms": "https://www.blockchainiq.co/terms",
    "flagCount": 1,
    "eventCount": 1,
    "data": {
      "asOf": "2026-10-10T07:10:24.000Z",
      "coins": [
        {
          "coinId": "bitcoin",
          "symbol": "btc",
          "price": 82655,
          "change24h": 0.21,
          "change7d": -4.1,
          "change30d": -8.7,
          "marketCapRank": 1,
          "priceSource": "biq"
        }
      ],
      "events": [
        {
          "date": "2026-10-10",
          "time": "08:30",
          "title": "Producer Price Index (PPI)",
          "category": "Macro",
          "importance": 3
        }
      ],
      "flags": [
        "1 high-importance event in the next 48h: Producer Price Index (PPI) (2026-10-10 08:30 ET)"
      ]
    }
  },
  "event-risk": {
    "source": "Blockchain IQ",
    "disclaimer": "Market data and analysis, not investment advice.",
    "terms": "https://www.blockchainiq.co/terms",
    "count": 1,
    "data": {
      "from": "2026-10-10",
      "days": 7,
      "events": [
        {
          "id": "fred:10:2026-10-14",
          "date": "2026-10-14",
          "time": "08:30",
          "category": "Macro",
          "region": "US",
          "title": "Consumer Price Index (CPI)",
          "importance": 3,
          "firm": true,
          "source": "FRED",
          "sourceUrl": "https://fred.stlouisfed.org/releases/calendar"
        }
      ],
      "highImportance": 1
    }
  },
  "chain-activity": {
    "source": "Blockchain IQ",
    "disclaimer": "Market data and analysis, not investment advice.",
    "terms": "https://www.blockchainiq.co/terms",
    "metricCount": 2,
    "data": {
      "dashboardSlug": "bitcoin-network",
      "title": "Bitcoin network",
      "chain": "btc",
      "metrics": [
        {
          "panelSlug": "weekly-transactions",
          "title": "Transactions per week",
          "unit": "count",
          "latest": {
            "t": "2026-10-01T00:00:00.000Z",
            "v": 4612338
          },
          "prior": {
            "t": "2026-09-24T00:00:00.000Z",
            "v": 4781414
          },
          "change7dPct": -3.54
        },
        {
          "panelSlug": "active-addresses",
          "title": "Active addresses",
          "unit": "count",
          "latest": {
            "t": "2026-10-01T00:00:00.000Z",
            "v": 702113.2857
          },
          "prior": {
            "t": "2026-09-24T00:00:00.000Z",
            "v": 698974.7143
          },
          "change7dPct": 0.45
        }
      ],
      "rankings": [],
      "analystReads": {
        "weekly-transactions": "Weekly transactions have held between 4.5M and 5M since July; no sign of a demand shock either way."
      },
      "refreshedAt": "2026-10-09T20:13:21.316Z"
    }
  }
};
