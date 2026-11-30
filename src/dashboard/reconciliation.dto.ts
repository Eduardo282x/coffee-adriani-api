import { Type } from 'class-transformer';
import { IsNumber, IsOptional, IsString } from 'class-validator';

/**
 * Filtro del reporte de conciliacion.
 *
 * Las fechas se reciben como texto (`YYYY-MM-DD` o ISO) y se normalizan con
 * `startOfDayUtc`/`endOfDayUtc` para no depender del huso del servidor.
 */
export class ReconciliationFilterDTO {
  @IsString()
  type: string;

  @IsString()
  startDate: string;

  @IsString()
  endDate: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  manualBultos?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  manualMoney?: number;
}

export interface ReconciliationFilter {
  type: string;
  startDate: string | Date;
  endDate: string | Date;
  manualBultos?: number;
  manualMoney?: number;
}

export interface ReconciliationStatusRow {
  status: string;
  count: number;
  totalAmount: number;
  pendingMoney: number;
  pendingMoneyAdjusted: number;
  pendingBultos: number;
}

export interface ReconciliationInventoryRow {
  productId: number;
  product: string;
  presentation: string;
  quantity: number;
  bultos: number;
  valueSale: number;
  valueCost: number;
}

export interface ReconciliationLateInvoice {
  id: number;
  controlNumber: string;
  client: string;
  status: string;
  dispatchDate: string;
  createdAt: string;
  bultos: number;
  pendingBultos: number;
  totalAmount: number;
  pendingMoney: number;
  pendingMoneyAdjusted: number;
}

export interface ReconciliationLateAssociation {
  controlNumber: string;
  client: string;
  dispatchDate: string;
  paymentDate: string;
  amountUsd: number;
  paymentAmount: number;
  currency: string;
  method: string;
  associatedAt: string;
}

export type ReconciliationRowCategory =
  'base' | 'adjustment' | 'late_invoice' | 'late_payment' | 'manual';

/**
 * Fila plana lista para pintar en una tabla del frontend.
 *
 * `affectsTotal` indica si la fila suma o no al total del sistema. Las filas
 * `base` y `adjustment` son aditivas; las de documentos extemporaneos y la
 * comparacion manual son informativas.
 */
export interface ReconciliationTableRow {
  key: string;
  concept: string;
  category: ReconciliationRowCategory;
  bultos: number;
  money: number;
  reference?: string;
  client?: string;
  date?: string;
  status?: string;
  detail?: string;
  affectsTotal: boolean;
}

export interface ReconciliationTableReport {
  range: ReconciliationReport['range'];
  summary: {
    systemBultos: number;
    systemMoney: number;
    manualBultos?: number;
    manualMoney?: number;
    diffBultos?: number;
    diffMoney?: number;
  };
  rows: ReconciliationTableRow[];
}

export interface ReconciliationReport {
  range: {
    type: string;
    startDate: string;
    endDate: string;
  };
  invoices: {
    count: number;
    package: number;
    packagePaid: number;
    pendingBultos: number;
    pendingMoney: number;
    pendingMoneyNet: number;
    nonNettablePaidAdjustment: number;
    giftBultos: number;
    byStatus: ReconciliationStatusRow[];
  };
  inventory: {
    bultos: number;
    valueSale: number;
    valueCost: number;
    byProduct: ReconciliationInventoryRow[];
  };
  totals: {
    bultos: number;
    money: number;
  };
  movements: {
    dispatchedBultos: number;
    dispatchedMoney: number;
    paymentsToOldInvoices: number;
    paymentsToRangeInvoices: number;
    invoicesCreatedAfterRange: {
      count: number;
      bultos: number;
      pendingBultos: number;
      money: number;
      pendingMoney: number;
      pendingMoneyAdjusted: number;
      details: ReconciliationLateInvoice[];
    };
    paymentsAssociatedAfterRange: {
      count: number;
      amount: number;
      details: ReconciliationLateAssociation[];
    };
  };
  manual?: {
    bultos: number;
    money: number;
    diffBultos: number;
    diffMoney: number;
  };
}
