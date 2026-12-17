// Canonical sales policies for two companies used by `npm run embed` and `evals/retrieval.json`.
//
// Each company has three short policy documents (Discount Policy, Returns Policy, Credit Terms)
// written as numbered rules (one passage per rule), with Acme Distributors having a strictly
// lower discount limit (5% new customer / 10% volume) than MegaRetail Enterprise (12% new
// account / 20% volume).

export interface SamplePolicyDocument {
  title: string;
  content: string;
}

export const SAMPLE_COMPANY_POLICIES: Record<string, SamplePolicyDocument[]> = {
  "acme-distributors": [
    {
      title: "Discount Policy",
      content: [
        "1. First-time buyers qualify for at most a 5% introductory promotional discount on their opening order.",
        "2. Repeat wholesale orders of 50 or more cases qualify for up to a 10% volume discount, which is the maximum discount reps may approve.",
        "3. Discontinued clearance items already carry final markdown pricing and cannot be stacked or combined with promotional or volume discounts.",
      ].join("\n"),
    },
    {
      title: "Returns Policy",
      content: [
        "1. Unopened cartons in original sealed packaging may be returned within 30 days of delivery subject to a 10% restocking fee.",
        "2. Opened breakroom pantry consumables and custom-printed shipping labels are final sale and non-refundable.",
        "3. Shipments arriving damaged, crushed, or defective must be reported with carrier photos within 5 business days for a free replacement or full refund.",
      ].join("\n"),
    },
    {
      title: "Credit Terms",
      content: [
        "1. Approved wholesale accounts with a signed purchase order pay on Net 30 invoice terms from the shipment date, while unapproved new buyers must prepay by ACH or card.",
        "2. Past-due invoices accrue a 1.5% monthly late fee and any account more than 15 days overdue is placed on shipping hold until unpaid balances clear.",
      ].join("\n"),
    },
  ],
  "megaretail-enterprise": [
    {
      title: "Discount Policy",
      content: [
        "1. New enterprise retail accounts qualify for up to a 12% onboarding discount during their first 90 days.",
        "2. Annual pallet commitments of 500 or more pallets qualify for up to a 20% volume discount under a signed supply agreement.",
        "3. Closeout and clearance SKUs are ineligible for additional rebates or stacked promotional discounts.",
      ].join("\n"),
    },
    {
      title: "Returns Policy",
      content: [
        "1. Unopened palletized merchandise in sealed wrap may be returned within 60 days of receipt with no restocking fee.",
        "2. Opened cold-chain vaccine thermal liners and unsealed foodservice bags are final sale and cannot be returned.",
        "3. Freight damage or pallet shortages must be noted on the carrier bill of lading with photos within 10 business days for immediate credit.",
      ].join("\n"),
    },
    {
      title: "Credit Terms",
      content: [
        "1. Enterprise accounts pay approved purchase order invoices on Net 60 credit terms via EFT or wire transfer up to a $250,000 credit limit.",
        "2. Invoices more than 30 days past due incur a 1% monthly late interest charge and suspend new credit shipments above the credit limit.",
      ].join("\n"),
    },
  ],
};
