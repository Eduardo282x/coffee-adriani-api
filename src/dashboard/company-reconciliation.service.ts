import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { InvoicesService } from 'src/invoices/invoices.service';
import { InvoiceStatistics } from 'src/invoices/invoice.dto';
import { getNonNettableProductIds } from 'src/common/business-rules';
import {
  calculateInvoiceRemainingUsdRaw,
  isInvoiceSettled,
  round2,
} from 'src/common/remaining-calculator';
import {
  endOfDayUtc,
  formatDateInTz,
  getBusinessTimeZone,
  startOfDayUtc,
} from 'src/common/date-utils';
import {
  CompanyDebtEntryRow,
  CompanyProductReconciliationRow,
  CompanyReconciliationFilter,
  CompanyReconciliationReport,
  DataHealthIssue,
} from './company-reconciliation.dto';

function round4(value: number): number {
  return Math.round((value + Number.EPSILON) * 10000) / 10000;
}

function factorFor(presentation: string): number {
  return presentation === '1kilo' ? 0.2 : 1;
}

@Injectable()
export class CompanyReconciliationService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly invoicesService: InvoicesService,
  ) {}

  async getCompanyReconciliation(
    filter: CompanyReconciliationFilter,
  ): Promise<CompanyReconciliationReport> {
    if (!filter?.startDate || !filter?.endDate) {
      throw new BadRequestException(
        'startDate y endDate son requeridos para la conciliación empresa vs calle.',
      );
    }

    const type = String(filter.type || 'Cafe').trim() || 'Cafe';
    const tz = getBusinessTimeZone();
    const startYmd = formatDateInTz(startOfDayUtc(filter.startDate), tz);
    const endYmd = formatDateInTz(startOfDayUtc(filter.endDate), tz);
    const startOfRange = startOfDayUtc(startYmd);
    const endOfRange = endOfDayUtc(endYmd);
    const openingYmd = filter.openingDate
      ? formatDateInTz(startOfDayUtc(filter.openingDate), tz)
      : this.defaultOpeningYmd(startOfRange, tz);
    const openingStart = startOfDayUtc(openingYmd);
    const nonNettableIds = getNonNettableProductIds();

    const [
      periodEntries,
      openingEntries,
      oldProductInvoices,
      statsRaw,
      inventoryRows,
      giftItems,
      noSupplier,
      invoiceTotals,
      paidInvoices,
      unassociatedSupplierPayments,
      zeroPriceItems,
    ] = await Promise.all([
      this.prismaService.inventoryEntry.findMany({
        where: {
          movementType: 'IN',
          date: { gte: openingStart, lte: endOfRange },
          details: { some: { product: { type } } },
        },
        include: {
          details: { include: { product: true } },
          supplier: true,
          payments: {
            where: { payment: { deleted: false } },
            select: { amount: true },
          },
        },
        orderBy: { date: 'asc' },
      }),
      this.prismaService.inventoryEntry.findMany({
        where: {
          movementType: 'IN',
          date: { lt: openingStart },
          details: { some: { product: { type } } },
        },
        select: {
          id: true,
          totalAmount: true,
          details: {
            where: { product: { type }, type: 'SALE' },
            select: {
              quantity: true,
              product: { select: { presentation: true, type: true } },
            },
          },
          payments: {
            where: { payment: { deleted: false } },
            select: { amount: true },
          },
        },
      }),
      nonNettableIds.length > 0
        ? this.prismaService.invoice.findMany({
            where: {
              deleted: false,
              invoiceItems: { some: { productId: { in: nonNettableIds } } },
            },
            select: {
              totalAmount: true,
              status: true,
              InvoicePayment: {
                where: {
                  payment: { deleted: false, paymentDate: { lte: endOfRange } },
                },
                select: { amount: true },
              },
              invoiceItems: {
                where: { productId: { in: nonNettableIds } },
                select: {
                  productId: true,
                  quantity: true,
                  product: {
                    select: { name: true, presentation: true, type: true },
                  },
                },
              },
            },
          })
        : Promise.resolve([]),
      this.invoicesService.getInvoiceStatistics(
        { type, startDate: '2020-01-01', endDate: endYmd },
        { includeDetails: true },
      ),
      this.prismaService.inventory.findMany({
        where: { product: { type: { contains: type, mode: 'insensitive' } } },
        select: {
          productId: true,
          quantity: true,
          product: {
            select: {
              name: true,
              presentation: true,
              type: true,
              price: true,
              purchasePrice: true,
            },
          },
        },
      }),
      this.prismaService.invoiceProduct.findMany({
        where: {
          type: 'GIFT',
          invoice: { deleted: false, dispatchDate: { lte: endOfRange } },
          product: { type },
        },
        select: {
          quantity: true,
          product: { select: { presentation: true } },
        },
      }),
      this.prismaService.inventoryEntry.count({
        where: {
          movementType: 'IN',
          supplierId: null,
          details: { some: { product: { type } } },
        },
      }),
      this.prismaService.invoice.findMany({
        where: { deleted: false },
        select: {
          totalAmount: true,
          invoiceItems: { select: { subtotal: true } },
        },
      }),
      this.prismaService.invoice.findMany({
        where: { deleted: false, status: 'Pagado' },
        select: {
          totalAmount: true,
          InvoicePayment: {
            where: { payment: { deleted: false } },
            select: { amount: true },
          },
        },
      }),
      this.prismaService.payment.aggregate({
        where: {
          deleted: false,
          type: 'SUPPLIER',
          inventoryEntryPayments: { none: {} },
        },
        _count: { _all: true },
        _sum: { amount: true },
      }),
      this.prismaService.invoiceProduct.count({
        where: { unitPrice: 0, quantity: { gt: 0 } },
      }),
    ]);

    if (!statsRaw || !('payments' in statsRaw)) {
      throw new BadRequestException(
        (statsRaw as any)?.message ||
          'No se pudieron calcular las estadísticas de facturas.',
      );
    }
    const stats = statsRaw as InvoiceStatistics;

    const productMeta = new Map<
      number,
      { name: string; presentation: string }
    >();
    const debtByProduct = new Map<number, { bultos: number; money: number }>();
    const oldByProduct = new Map<number, number>();
    const streetByProduct = new Map<number, number>();
    const inventoryByProduct = new Map<
      number,
      { bultos: number; valueSale: number }
    >();

    const currentEntries: CompanyDebtEntryRow[] = [];
    const repositionRows: Array<{
      id: number;
      controlNumber: string;
      bultos: number;
      saleValue: number;
    }> = [];

    for (const entry of periodEntries) {
      const details = entry.details.filter(
        (detail) => detail.product?.type === type,
      );
      if (details.length === 0) {
        continue;
      }
      const saleDetails = details.filter((detail) => detail.type === 'SALE');
      const bultos = saleDetails.reduce(
        (sum, detail) =>
          sum +
          Number(detail.quantity) * factorFor(detail.product.presentation),
        0,
      );
      const totalCost = Number(entry.totalAmount);
      const paid = entry.payments.reduce(
        (sum, payment) => sum + Number(payment.amount),
        0,
      );
      const pendingMoney = round2(totalCost - paid);

      if (totalCost > 0.01) {
        const remainingRatio = Math.max(0, pendingMoney) / totalCost;
        for (const detail of saleDetails) {
          productMeta.set(detail.productId, {
            name: detail.product.name,
            presentation: detail.product.presentation,
          });
          const detailBultos =
            Number(detail.quantity) * factorFor(detail.product.presentation);
          const current = debtByProduct.get(detail.productId) ?? {
            bultos: 0,
            money: 0,
          };
          current.bultos += detailBultos * remainingRatio;
          current.money += Number(detail.subtotal) * remainingRatio;
          debtByProduct.set(detail.productId, current);
        }
      }

      if (totalCost <= 0.01) {
        if (bultos > 0) {
          const saleValue = saleDetails.reduce(
            (sum, detail) =>
              sum + Number(detail.quantity) * Number(detail.product.price ?? 0),
            0,
          );
          repositionRows.push({
            id: entry.id,
            controlNumber: entry.controlNumber,
            bultos: round4(bultos),
            saleValue: round2(saleValue),
          });
        }
        continue;
      }

      currentEntries.push({
        id: entry.id,
        controlNumber: entry.controlNumber,
        date: formatDateInTz(entry.date, tz),
        supplier: entry.supplier?.name ?? '(sin proveedor)',
        status: entry.status,
        bultos: round4(bultos),
        cost: round2(totalCost),
        paid: round2(paid),
        pendingMoney,
        pendingBultos:
          totalCost > 0
            ? round4(bultos * (Math.max(0, pendingMoney) / totalCost))
            : 0,
      });
    }

    const currentTotals = currentEntries.reduce(
      (acc, entry) => ({
        bultos: acc.bultos + entry.bultos,
        cost: acc.cost + entry.cost,
        paid: acc.paid + entry.paid,
        pendingMoney: acc.pendingMoney + entry.pendingMoney,
        pendingBultos: acc.pendingBultos + entry.pendingBultos,
      }),
      {
        bultos: 0,
        cost: 0,
        paid: 0,
        pendingMoney: 0,
        pendingBultos: 0,
      },
    );

    let openingCount = 0;
    let openingBultos = 0;
    let openingMoney = 0;
    for (const entry of openingEntries) {
      const totalCost = Number(entry.totalAmount);
      const paid = entry.payments.reduce(
        (sum, payment) => sum + Number(payment.amount),
        0,
      );
      const pending = totalCost - paid;
      if (pending <= 0.01 || totalCost <= 0) {
        continue;
      }
      const bultos = entry.details.reduce(
        (sum, detail) =>
          sum +
          Number(detail.quantity) * factorFor(detail.product.presentation),
        0,
      );
      openingCount += 1;
      openingBultos += bultos * (pending / totalCost);
      openingMoney += pending;
    }

    let oldBultos = 0;
    let oldTotal = 0;
    let oldPaid = 0;
    for (const invoice of oldProductInvoices) {
      const total = Number(invoice.totalAmount);
      const paid = invoice.InvoicePayment.reduce(
        (sum, payment) => sum + Number(payment.amount),
        0,
      );
      oldTotal += total;
      oldPaid += paid;
      for (const item of invoice.invoiceItems) {
        productMeta.set(item.productId, {
          name: item.product.name,
          presentation: item.product.presentation,
        });
        const bultos =
          Number(item.quantity) * factorFor(item.product.presentation);
        oldBultos += bultos;
        oldByProduct.set(
          item.productId,
          (oldByProduct.get(item.productId) ?? 0) + bultos,
        );
      }
    }

    const inventoryTotals = inventoryRows.reduce(
      (acc, row) => {
        const quantity = Number(row.quantity);
        const isKilo =
          row.product.type === 'Cafe' &&
          row.product.presentation.includes('1kilo');
        const bultos = quantity * (isKilo ? 0.2 : 1);
        return {
          bultos: acc.bultos + bultos,
          valueSale: acc.valueSale + quantity * Number(row.product.price),
          valueCost:
            acc.valueCost + quantity * Number(row.product.purchasePrice),
        };
      },
      { bultos: 0, valueSale: 0, valueCost: 0 },
    );

    for (const row of inventoryRows) {
      const quantity = Number(row.quantity);
      const isKilo =
        row.product.type === 'Cafe' &&
        row.product.presentation.includes('1kilo');
      const bultos = quantity * (isKilo ? 0.2 : 1);
      productMeta.set(row.productId, {
        name: row.product.name,
        presentation: row.product.presentation,
      });
      const current = inventoryByProduct.get(row.productId) ?? {
        bultos: 0,
        valueSale: 0,
      };
      current.bultos += bultos;
      current.valueSale += quantity * Number(row.product.price);
      inventoryByProduct.set(row.productId, current);
    }

    for (const row of stats.detPackage) {
      streetByProduct.set(row.productId, row.pendingQuantity);
      if (!productMeta.has(row.productId)) {
        productMeta.set(row.productId, {
          name: row.product,
          presentation: '',
        });
      }
    }

    const productIds = new Set<number>([
      ...debtByProduct.keys(),
      ...oldByProduct.keys(),
      ...streetByProduct.keys(),
      ...inventoryByProduct.keys(),
    ]);

    const byProduct: CompanyProductReconciliationRow[] = [...productIds]
      .map((productId) => {
        const meta = productMeta.get(productId) ?? {
          name: `Producto ${productId}`,
          presentation: '',
        };
        const debt = debtByProduct.get(productId) ?? {
          bultos: 0,
          money: 0,
        };
        const oldBultosProduct = oldByProduct.get(productId) ?? 0;
        const streetBultos = streetByProduct.get(productId) ?? 0;
        const inventory = inventoryByProduct.get(productId) ?? {
          bultos: 0,
          valueSale: 0,
        };
        return {
          productId,
          product: meta.name,
          presentation: meta.presentation,
          companyDebtBultos: round4(debt.bultos),
          oldBultos: round4(oldBultosProduct),
          streetBultos: round4(streetBultos),
          inventoryBultos: round4(inventory.bultos),
          difference: round4(
            debt.bultos + oldBultosProduct - (streetBultos + inventory.bultos),
          ),
          companyDebtMoney: round2(debt.money),
          inventoryValueSale: round2(inventory.valueSale),
        };
      })
      .sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference));

    const repositionBultos = repositionRows.reduce(
      (sum, row) => sum + row.bultos,
      0,
    );
    const repositionValueSale = repositionRows.reduce(
      (sum, row) => sum + row.saleValue,
      0,
    );

    const giftBultos = giftItems.reduce(
      (sum, item) =>
        sum + Number(item.quantity) * factorFor(item.product.presentation),
      0,
    );

    const pendingBultos = Number(stats.packagePending);
    const pendingMoney = Number(stats.payments.totalPending);
    const pendingMoneyNet = Number(stats.payments.totalPendingNet);
    const nonNettablePaidAdjustment = Number(
      stats.payments.nonNettablePaidAdjustment,
    );
    const oldPendingMoney = round2(oldTotal);
    const oldPendingMoneyNet = round2(oldTotal - oldPaid);

    const companyDebtCurrent = round4(currentTotals.pendingBultos);
    const companyDebtWithOld = round4(companyDebtCurrent + oldBultos);
    const street = round4(pendingBultos);
    const streetExcludingOld = round4(Math.max(0, pendingBultos - oldBultos));
    const inventoryBultos = round4(inventoryTotals.bultos);

    const differenceRaw = round4(
      companyDebtCurrent - (street + inventoryBultos),
    );
    const differenceComparable = round4(
      companyDebtWithOld - (street + inventoryBultos),
    );
    const differenceExcludingReposition = round4(
      companyDebtWithOld - (street + inventoryBultos - repositionBultos),
    );

    const expectedSaleValue = round2(pendingMoney + inventoryTotals.valueSale);
    const companyDebtCostWithOld = round2(
      currentTotals.pendingMoney + oldPendingMoney,
    );
    const actualMargin = round2(expectedSaleValue - companyDebtCostWithOld);
    const expectedMarginAt2PerBulto = round2(companyDebtCurrent * 2);

    const manualBultos = this.parseOptionalNumber(filter.manualBultos);
    const manualMoney = this.parseOptionalNumber(filter.manualMoney);

    const warnings: DataHealthIssue[] = this.buildWarnings({
      openingCount,
      openingMoney,
      openingBultos,
      noSupplierCount: noSupplier,
      repositionRows,
      oldBultos,
      oldTotal,
      invoiceTotals,
      paidInvoices,
      unassociatedSupplierPayments,
      zeroPriceItems,
      companyDebtWithOld,
      differenceComparable,
      actualMargin,
      expectedMarginAt2PerBulto,
      repositionBultos,
      repositionValueSale,
      byProduct,
    });

    return {
      range: {
        type,
        startDate: startYmd,
        endDate: endYmd,
        openingDate: openingYmd,
      },
      companyDebt: {
        current: {
          count: currentEntries.length,
          totalBultos: round4(currentTotals.bultos),
          totalCost: round2(currentTotals.cost),
          totalPaid: round2(currentTotals.paid),
          pendingMoney: round2(currentTotals.pendingMoney),
          pendingBultos: round4(currentTotals.pendingBultos),
          entries: currentEntries,
        },
        openingBalance: {
          count: openingCount,
          bultos: round4(openingBultos),
          pendingMoney: round2(openingMoney),
          note: 'Entradas anteriores a la fecha de apertura con saldo. Se tratan como saldo de apertura ya pagado; se listan para auditoría. Si alguna no está pagada, registra el pago o ajusta el corte.',
        },
        reposition: {
          count: repositionRows.length,
          bultos: round4(repositionBultos),
          cost: 0,
          saleValue: round2(repositionValueSale),
          note: 'Entradas con costo 0 (reposición/ajuste de inventario). No generan deuda con la empresa ni se tratan como regalo.',
        },
        oldBultos: {
          productIds: nonNettableIds,
          label: 'Bultos viejos / no neteables',
          bultos: round4(oldBultos),
          total: round2(oldTotal),
          paid: round2(oldPaid),
          pendingMoney: oldPendingMoney,
          pendingMoneyNet: oldPendingMoneyNet,
          note: 'Productos no neteables (por defecto producto 23). La deuda se mantiene completa; los pagos no la reducen.',
        },
        totals: {
          bultosWithOld: companyDebtWithOld,
          moneyWithOld: companyDebtCostWithOld,
          bultosWithoutOld: companyDebtCurrent,
          moneyWithoutOld: round2(currentTotals.pendingMoney),
        },
      },
      clientReceivable: {
        pendingBultos: street,
        pendingMoney: round2(pendingMoney),
        pendingMoneyNet: round2(pendingMoneyNet),
        nonNettablePaidAdjustment: round2(nonNettablePaidAdjustment),
        giftBultos: round4(giftBultos),
      },
      inventory: {
        bultos: inventoryBultos,
        valueSale: round2(inventoryTotals.valueSale),
        valueCost: round2(inventoryTotals.valueCost),
        repositionBultos: round4(repositionBultos),
        repositionValueSale: round2(repositionValueSale),
      },
      bultosReconciliation: {
        companyDebtCurrent,
        companyDebtWithOld,
        street,
        streetExcludingOld,
        inventory: inventoryBultos,
        differenceRaw,
        differenceComparable,
        differenceExcludingReposition,
        ...(manualBultos !== undefined
          ? {
              manual: {
                bultos: round4(manualBultos),
                diff: round4(manualBultos - companyDebtWithOld),
                diffVsCurrent: round4(manualBultos - companyDebtCurrent),
              },
            }
          : {}),
      },
      byProduct,
      moneyReconciliation: {
        companyDebtCostCurrent: round2(currentTotals.pendingMoney),
        companyDebtCostWithOld,
        clientReceivableSale: round2(pendingMoney),
        inventorySale: round2(inventoryTotals.valueSale),
        inventoryCost: round2(inventoryTotals.valueCost),
        expectedSaleValue,
        actualMargin,
        expectedMarginAt2PerBulto,
        unexplainedGap: round2(actualMargin - expectedMarginAt2PerBulto),
        ...(manualMoney !== undefined
          ? {
              manual: {
                money: round2(manualMoney),
                diff: round2(manualMoney - companyDebtCostWithOld),
                diffVsCurrent: round2(manualMoney - currentTotals.pendingMoney),
              },
            }
          : {}),
      },
      warnings,
    };
  }

  async getDataHealth(filter: CompanyReconciliationFilter) {
    const report = await this.getCompanyReconciliation(filter);
    return {
      range: report.range,
      summary: {
        companyDebtBultos: report.companyDebt.totals.bultosWithOld,
        companyDebtMoney: report.companyDebt.totals.moneyWithOld,
        differenceBultos: report.bultosReconciliation.differenceComparable,
        actualMargin: report.moneyReconciliation.actualMargin,
        unexplainedGap: report.moneyReconciliation.unexplainedGap,
      },
      warnings: report.warnings,
    };
  }

  private defaultOpeningYmd(startOfRange: Date, tz: string): string {
    const previousMonth = new Date(
      Date.UTC(
        startOfRange.getUTCFullYear(),
        startOfRange.getUTCMonth() - 1,
        1,
        12,
      ),
    );
    return formatDateInTz(previousMonth, tz);
  }

  private parseOptionalNumber(value: unknown): number | undefined {
    if (value === undefined || value === null || String(value).trim() === '') {
      return undefined;
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  private buildWarnings(input: {
    openingCount: number;
    openingMoney: number;
    openingBultos: number;
    noSupplierCount: number;
    repositionRows: Array<{ bultos: number; saleValue: number }>;
    oldBultos: number;
    oldTotal: number;
    invoiceTotals: Array<{
      totalAmount: any;
      invoiceItems: Array<{ subtotal: any }>;
    }>;
    paidInvoices: Array<{
      totalAmount: any;
      InvoicePayment: Array<{ amount: any }>;
    }>;
    unassociatedSupplierPayments: {
      _count: { _all: number };
      _sum: { amount: any };
    };
    zeroPriceItems: number;
    companyDebtWithOld: number;
    differenceComparable: number;
    actualMargin: number;
    expectedMarginAt2PerBulto: number;
    repositionBultos: number;
    repositionValueSale: number;
    byProduct: CompanyProductReconciliationRow[];
  }): DataHealthIssue[] {
    const issues: DataHealthIssue[] = [];

    if (input.openingCount > 0) {
      issues.push({
        code: 'opening-balance',
        severity: 'warning',
        message:
          'Hay entradas antiguas con saldo que se están tratando como saldo de apertura. Confirma que ya fueron pagadas o registra los pagos.',
        count: input.openingCount,
        amount: round2(input.openingMoney),
        bultos: round4(input.openingBultos),
      });
    }

    if (input.noSupplierCount > 0) {
      issues.push({
        code: 'entries-without-supplier',
        severity: 'warning',
        message:
          'Hay entradas de inventario sin proveedor asignado; los reportes por empresa/proveedor pueden quedar incompletos.',
        count: input.noSupplierCount,
      });
    }

    if (input.repositionRows.length > 0) {
      issues.push({
        code: 'zero-cost-reposition',
        severity: 'info',
        message:
          'Hay entradas con costo 0 (reposición/ajuste). No generan deuda con la empresa; se muestran aparte.',
        count: input.repositionRows.length,
        bultos: round4(input.repositionBultos),
        amount: round2(input.repositionValueSale),
      });
    }

    if (input.oldBultos > 0) {
      issues.push({
        code: 'old-bultos',
        severity: 'info',
        message:
          'La deuda incluye bultos viejos/no neteables. La planilla debe incluir esta línea para comparar.',
        count: 1,
        amount: round2(input.oldTotal),
        bultos: round4(input.oldBultos),
      });
    }

    let mismatchCount = 0;
    let mismatchAmount = 0;
    for (const invoice of input.invoiceTotals) {
      const total = Number(invoice.totalAmount);
      const items = invoice.invoiceItems.reduce(
        (sum, item) => sum + Number(item.subtotal),
        0,
      );
      const diff = total - items;
      if (Math.abs(diff) > 0.01) {
        mismatchCount += 1;
        mismatchAmount += Math.abs(diff);
      }
    }
    if (mismatchCount > 0) {
      issues.push({
        code: 'invoice-total-vs-items',
        severity: 'warning',
        message:
          'Hay facturas cuyo total no coincide con la suma de sus ítems (regalos, redondeos o ítems mal cargados).',
        count: mismatchCount,
        amount: round2(mismatchAmount),
      });
    }

    let paidWithBalanceCount = 0;
    let paidWithBalanceAmount = 0;
    for (const invoice of input.paidInvoices) {
      const total = Number(invoice.totalAmount);
      const paid = invoice.InvoicePayment.reduce(
        (sum, payment) => sum + Number(payment.amount),
        0,
      );
      const remaining = total - paid;
      if (remaining > 2) {
        paidWithBalanceCount += 1;
        paidWithBalanceAmount += remaining;
      }
    }
    if (paidWithBalanceCount > 0) {
      issues.push({
        code: 'paid-invoices-with-balance',
        severity: 'warning',
        message:
          'Hay facturas marcadas como Pagado con saldo pendiente mayor a la tolerancia. Revisar pagos o estado.',
        count: paidWithBalanceCount,
        amount: round2(paidWithBalanceAmount),
      });
    }

    if (input.unassociatedSupplierPayments._count._all > 0) {
      issues.push({
        code: 'supplier-payments-without-entry',
        severity: 'warning',
        message:
          'Hay pagos de proveedor sin asociar a una entrada de inventario.',
        count: input.unassociatedSupplierPayments._count._all,
        amount: round2(
          Number(input.unassociatedSupplierPayments._sum.amount ?? 0),
        ),
      });
    }

    if (input.zeroPriceItems > 0) {
      issues.push({
        code: 'invoice-items-without-price',
        severity: 'warning',
        message: 'Hay ítems de factura con precio 0 y cantidad mayor a 0.',
        count: input.zeroPriceItems,
      });
    }

    if (input.actualMargin < 0) {
      issues.push({
        code: 'negative-margin',
        severity: 'error',
        message:
          'El valor de venta del sistema es menor que el costo de la deuda. Debería ser mayor por el margen; revisar facturación, inventario o valuación.',
        count: 1,
        amount: round2(input.actualMargin),
      });
    } else if (input.actualMargin < input.expectedMarginAt2PerBulto - 500) {
      issues.push({
        code: 'margin-below-expected',
        severity: 'warning',
        message:
          'El margen real está por debajo del margen esperado (~2 USD por bulto). Revisar precios, inventario o facturas faltantes.',
        count: 1,
        amount: round2(input.actualMargin - input.expectedMarginAt2PerBulto),
      });
    }

    if (Math.abs(input.differenceComparable) > 50) {
      issues.push({
        code: 'bultos-difference',
        severity: 'warning',
        message:
          'La diferencia de bultos (empresa vs calle + inventario) supera el umbral de 50 bultos.',
        count: 1,
        bultos: round4(input.differenceComparable),
        samples: input.byProduct.slice(0, 5).map((row) => ({
          productId: row.productId,
          product: `${row.product} ${row.presentation}`.trim(),
          difference: row.difference,
          companyDebtBultos: row.companyDebtBultos,
          streetBultos: row.streetBultos,
          inventoryBultos: row.inventoryBultos,
        })),
      });
    }

    return issues;
  }
}
