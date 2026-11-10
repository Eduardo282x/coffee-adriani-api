type DecimalLike = number | string | { toString(): string } | null | undefined;

type Currency = 'USD' | 'BS';

/**
 * Tolerancia en USD por debajo de la cual una factura se considera pagada.
 * Regla de negocio intencional (absorbe el redondeo de conversiones BS/USD).
 * Configurable con `PAYMENT_TOLERANCE_USD`; default 2.
 */
export function getPaymentTolerance(): number {
  const parsed = Number(process.env.PAYMENT_TOLERANCE_USD);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 2;
}

export function toNumber(value: DecimalLike): number {
  if (value === null || value === undefined) {
    return 0;
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }

  const parsed = Number(value.toString());
  return Number.isFinite(parsed) ? parsed : 0;
}

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function clampZero(value: number): number {
  if (value < 0) {
    return 0;
  }
  return value;
}

/**
 * Forma minima de una asignacion pago-factura. `payment.deleted` es opcional
 * para no romper los llamados que solo seleccionan `amount`; cuando viene, los
 * pagos eliminados se excluyen del saldo.
 */
export type InvoicePaymentLike = {
  amount: DecimalLike;
  deleted?: boolean | null;
  payment?: ({ deleted?: boolean | null } & Record<string, any>) | null;
};

function isDeletedAllocation(item: InvoicePaymentLike): boolean {
  return item.deleted === true || item.payment?.deleted === true;
}

export function calculateInvoicePaidUsd(
  invoicePayments: InvoicePaymentLike[],
): number {
  return round2(
    invoicePayments.reduce(
      (acc, item) =>
        isDeletedAllocation(item) ? acc : acc + toNumber(item.amount),
      0,
    ),
  );
}

/**
 * `InvoicePayment.amount` esta definido SIEMPRE en USD (ver `payment.dto.ts`).
 * Mezclar pagos en BS con un saldo en USD sin convertir marca facturas como
 * pagadas con muy poco dinero realmente cobrado, asi que toda conversion se
 * hace en el borde de la API, nunca al sumar saldos.
 */
export function calculateInvoiceRemainingUsdRaw(
  totalAmountUsd: DecimalLike,
  invoicePayments: InvoicePaymentLike[],
): number {
  const total = toNumber(totalAmountUsd);
  const paid = calculateInvoicePaidUsd(invoicePayments);
  return round2(total - paid);
}

/**
 * Saldo de la factura aplicando la tolerancia de redondeo. Un saldo dentro de
 * la tolerancia (o un sobrepago) se considera saldado y devuelve 0.
 */
export function calculateInvoiceRemainingUsd(
  totalAmountUsd: DecimalLike,
  invoicePayments: InvoicePaymentLike[],
  tolerance: number = getPaymentTolerance(),
): number {
  const remaining = calculateInvoiceRemainingUsdRaw(
    totalAmountUsd,
    invoicePayments,
  );
  return isInvoiceSettled(remaining, tolerance) ? 0 : remaining;
}

/** Un saldo esta saldado cuando no supera la tolerancia configurada. */
export function isInvoiceSettled(
  remainingUsd: number,
  tolerance: number = getPaymentTolerance(),
): boolean {
  return remainingUsd <= tolerance;
}

export function calculatePaymentAllocatedUsd(
  invoicePayments: InvoicePaymentLike[],
): number {
  return round2(
    invoicePayments.reduce(
      (acc, item) =>
        isDeletedAllocation(item) ? acc : acc + toNumber(item.amount),
      0,
    ),
  );
}

export function calculatePaymentRemaining(
  paymentAmount: DecimalLike,
  currency: Currency,
  dolarRate: DecimalLike,
  invoicePayments: Array<{ amount: DecimalLike }>,
) {
  const totalAmount = toNumber(paymentAmount);
  const rate = toNumber(dolarRate);
  const allocatedUSD = calculatePaymentAllocatedUsd(invoicePayments);

  const allocatedInOriginalCurrency =
    currency === 'USD' ? allocatedUSD : allocatedUSD * rate;

  const remainingOriginal = round2(
    clampZero(totalAmount - allocatedInOriginalCurrency),
  );
  const remainingUSD =
    currency === 'USD'
      ? remainingOriginal
      : round2(rate > 0 ? remainingOriginal / rate : 0);

  return {
    allocatedUSD,
    allocatedInOriginalCurrency: round2(allocatedInOriginalCurrency),
    remainingOriginal,
    remainingUSD,
  };
}
