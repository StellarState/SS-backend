# Soroban Escrow Orchestration

This backend uses a wallet-signing model for Soroban escrow funding.

## Security model

- The server does **not** sign Soroban funding transactions.
- When `SOROBAN_ESCROW_ENABLED=true`, the backend prepares an XDR payload and
  records a pending transaction row linked to the relevant investment and invoice.
- The Soroban wrapper receives the investment-bound Stellar hash memo and
  must preserve it in the wallet-signing transaction draft.
- Final DB confirmation still comes from Horizon verification and/or the
  reconciliation worker, not from the draft preparation call alone.

## Sequence

```mermaid
sequenceDiagram
  participant Client
  participant API
  participant SorobanWrapper as Soroban Escrow Client
  participant Horizon

  Client->>API: fund investment
  API->>SorobanWrapper: prepareInvestmentFunding(investment, invoice, investor, memo)
  SorobanWrapper-->>API: unsigned XDR draft
  API->>API: persist pending transaction(invoice_id, investment_id)
  API-->>Client: XDR and memo identity for wallet signing
  Client->>Horizon: submit signed transaction
  API->>Horizon: verify/reconcile on confirmation
```
