import { Type } from 'class-transformer';
import { IsNumber, IsOptional, IsString } from 'class-validator';

export class CompanyReconciliationFilterDTO {
  @IsString()
  type: string;

  @IsString()
  startDate: string;

  @IsString()
  endDate: string;

  @IsOptional()
  @IsString()
  openingDate?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  manualBultos?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  manualMoney?: number;
}

export interface CompanyReconciliationFilter {
  type: string;
  startDate: string | Date;
  endDate: string | Date;
  openingDate?: string | Date;
  manualBultos?: number;
  manualMoney?: number;
}

export interface CompanyProductReconciliationRow {
  productId: number;
  product: string;
  presentation: string;
  companyDebtBultos: number;
  oldBultos: number;
  streetBultos: number;
  inventoryBultos: number;
  difference: number;
  companyDebtMoney: number;
  inventoryValueSale: number;
}

export interface CompanyDebtEntryRow {
  id: number;
  controlNumber: string;
  date: string;
  supplier: string;
  status: string;
  bultos: number;
  cost: number;
  paid: number;
  pendingMoney: number;
  pendingBultos: number;
}

export type DataHealthSeverity = 'info' | 'warning' | 'error';

export interface DataHealthIssue {
  code: string;
  severity: DataHealthSeverity;
  message: string;
  count: number;
  amount?: number;
  bultos?: number;
  samples?: Array<Record<string, unknown>>;
}

export interface CompanyReconciliationReport {
  range: {
    type: string;
    startDate: string;
    endDate: string;
    openingDate: string;
  };

  companyDebt: {
    current: {
      count: number;
      totalBultos: number;
      totalCost: number;
      totalPaid: number;
      pendingMoney: number;
      pendingBultos: number;
      entries: CompanyDebtEntryRow[];
    };
    openingBalance: {
      count: number;
      bultos: number;
      pendingMoney: number;
      note: string;
    };
    reposition: {
      count: number;
      bultos: number;
      cost: number;
      saleValue: number;
      note: string;
    };
    oldBultos: {
      productIds: number[];
      label: string;
      bultos: number;
      total: number;
      paid: number;
      pendingMoney: number;
      pendingMoneyNet: number;
      note: string;
    };
    totals: {
      bultosWithOld: number;
      moneyWithOld: number;
      bultosWithoutOld: number;
      moneyWithoutOld: number;
    };
  };

  clientReceivable: {
    pendingBultos: number;
    pendingMoney: number;
    pendingMoneyNet: number;
    nonNettablePaidAdjustment: number;
    giftBultos: number;
  };

  inventory: {
    bultos: number;
    valueSale: number;
    valueCost: number;
    repositionBultos: number;
    repositionValueSale: number;
  };

  bultosReconciliation: {
    /** Deuda actual de la empresa (compras del período). */
    companyDebtCurrent: number;
    /** Deuda actual + bultos viejos (producto 23). */
    companyDebtWithOld: number;
    /** Bultos pendientes de clientes (incluye producto 23). */
    street: number;
    /** Bultos de clientes excluyendo producto 23. */
    streetExcludingOld: number;
    inventory: number;
    /** Diferencia cruda: deuda actual - (calle + inventario). */
    differenceRaw: number;
    /**
     * Diferencia comparable: se alinea producto 23 en ambos lados.
     * Es la diferencia real de bultos a investigar.
     */
    differenceComparable: number;
    /** Diferencia si se excluye la reposición del inventario. */
    differenceExcludingReposition: number;
    manual?: {
      bultos: number;
      diff: number;
      diffVsCurrent: number;
    };
  };

  byProduct: CompanyProductReconciliationRow[];

  moneyReconciliation: {
    /** Costo de la deuda actual con la empresa. */
    companyDebtCostCurrent: number;
    /** Costo de la deuda actual + producto 23. */
    companyDebtCostWithOld: number;
    /** Pendiente de clientes a precio de venta. */
    clientReceivableSale: number;
    /** Inventario a precio de venta. */
    inventorySale: number;
    /** Inventario a costo. */
    inventoryCost: number;
    /** Valor de venta esperado: por cobrar + inventario. */
    expectedSaleValue: number;
    /** Margen real actual = valor de venta esperado - deuda a costo. */
    actualMargin: number;
    /** Margen esperado usando ~2 USD por bulto pendiente. */
    expectedMarginAt2PerBulto: number;
    /** Parte del margen que no se explica (positivo = falta valor de venta). */
    unexplainedGap: number;
    manual?: {
      money: number;
      diff: number;
      diffVsCurrent: number;
    };
  };

  warnings: DataHealthIssue[];
}
