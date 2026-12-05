// The Wall's fixed numbers and the rules shown before any address is issued (DESIGN "The Wall (BTC tips)").
export const MIN_SATS = 10_000;
/** How long a checkout stays open after drafting. */
export const CHECKOUT_HOURS = 24;
export const SATS = MIN_SATS.toLocaleString('en-US');
export const RULES =
  `Minimum ${SATS} sats in total to the address (network fees are on top, paid by the payer). Checkout lasts ${CHECKOUT_HOURS} hours. Your entry is published after 1 confirmation and is final at 6. The landlord may hide an entry; you may then rewrite it for free, and it waits for the landlord. No refunds.`;
