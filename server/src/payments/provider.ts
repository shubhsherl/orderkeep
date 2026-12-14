// A payment provider only needs to start a checkout; verifying what happened afterwards is
// provider-specific (webhook signature schemes differ), so that isn't part of this interface — see
// `payments/razorpay.ts` for the one implementation and `modules/payments/webhook.ts` for its webhook
// handler. A self-hoster adding Stripe/PayPal implements this same interface and swaps the factory
// the checkout route calls.
export interface CheckoutOrder {
  /** Stored as `payments.provider_ref`; identifies this attempt to the provider for later lookup. */
  providerRef: string;
  /** Whatever the storefront's checkout widget needs to open — provider-specific shape, passed through as-is. */
  checkout: Record<string, unknown>;
}

export interface PaymentProvider {
  readonly name: string;
  createOrder(input: { amountCents: number; receipt: string }): Promise<CheckoutOrder>;
}
