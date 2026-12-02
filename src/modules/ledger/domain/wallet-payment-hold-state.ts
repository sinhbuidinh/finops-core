export const WalletPaymentHoldState = {
  AUTHORIZED: 'AUTHORIZED',
  POSTED: 'POSTED',
  RELEASED: 'RELEASED',
} as const;

export type WalletPaymentHoldState = (typeof WalletPaymentHoldState)[keyof typeof WalletPaymentHoldState];
