import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { InvoicesService } from 'src/invoices/invoices.service';
import { InvoiceStatistics } from 'src/invoices/invoice.dto';
import { isNonNettableProduct } from 'src/common/business-rules';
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
  ReconciliationFilter,
  ReconciliationInventoryRow,
  ReconciliationLateAssociation,
  ReconciliationLateInvoice,
  ReconciliationReport,
  ReconciliationStatusRow,
  ReconciliationTableReport,
  ReconciliationTableRow,
} from './reconciliation.dto';

const STATUS_ORDER = [
  'Creada',
  'Pendiente',
  'Vencida',
  'Pagado',
  'Cancelada',
  'Perdidas',
];

function round4(value: number): number {
  return Math.round((value + Number.EPSILON) * 10000) / 10000;
}

function isoDate(date: Date | string): string {
  return (date instanceof Date ? date : new Date(date)).toISOString();
}

type AnalyzedInvoice = {
  bultos: number;
  pendingBultos: number;
  giftBultos: number;
  totalAmount: number;
  paidMoney: number;
  pendingMoney: number;
  pendingMoneyAdjusted: number;
};

@Injectable()
export class ReconciliationService {
  private readonly logger = new Logger(ReconciliationService.name);

  constructor(
    private readonly prismaService: PrismaService,
    private readonly invoicesService: InvoicesService,
  ) {}

  /**
   * Reporte de conciliacion:
   *
   *   sistema = pendiente de facturas (as-of) + inventario actual
   *
   * Incluye el ajuste de productos no neteables, los regalos y los documentos
   * que se cargaron despues del cierre del rango (facturas y asociaciones de
   * pago) para poder explicar la diferencia contra la plantilla manual.
   */
  async getReconciliationReport(
    filter: ReconciliationFilter,
  ): Promise<ReconciliationReport> {
    if (!filter?.startDate || !filter?.endDate) {
      throw new BadRequestException(
        'startDate y endDate son requeridos para la conciliacion.',
      );
    }

    const type = String(filter.type || 'Cafe').trim() || 'Cafe';
    const tz = getBusinessTimeZone();
    const startYmd = formatDateInTz(startOfDayUtc(filter.startDate), tz);
    const endYmd = formatDateInTz(startOfDayUtc(filter.endDate), tz);
    const startOfRange = startOfDayUtc(startYmd);
    const endOfRange = endOfDayUtc(endYmd);

    const paymentAsOfWhere = {
      deleted: false,
      paymentDate: { lte: endOfRange },
    };

    const [
      statsRaw,
      inventoryRows,
      statusInvoices,
      rangeInvoices,
      lateInvoices,
      lateAssociations,
      rangeAllocations,
    ] = await Promise.all([
      this.invoicesService.getInvoiceStatistics(
        {
          type,
          startDate: '2020-01-01',
          endDate: endYmd,
        },
        { includeDetails: false },
      ),
      this.prismaService.inventory.findMany({
        where: {
          product: {
            type: { contains: type, mode: 'insensitive' },
          },
        },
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
      this.prismaService.invoice.findMany({
        where: {
          deleted: false,
          dispatchDate: { lte: endOfRange },
          invoiceItems: {
            some: { product: { type } },
          },
        },
        select: {
          status: true,
          totalAmount: true,
          InvoicePayment: {
            where: { payment: paymentAsOfWhere },
            select: { amount: true },
          },
          invoiceItems: {
            where: { product: { type } },
            select: {
              productId: true,
              quantity: true,
              subtotal: true,
              unitPrice: true,
              type: true,
              product: { select: { type: true, presentation: true } },
            },
          },
        },
      }),
      this.invoicesService.getInvoicesForReport({
        type,
        startDate: startYmd,
        endDate: endYmd,
      }),
      this.prismaService.invoice.findMany({
        where: {
          deleted: false,
          dispatchDate: { gte: startOfRange, lte: endOfRange },
          createdAt: { gt: endOfRange },
          invoiceItems: {
            some: { product: { type } },
          },
        },
        select: {
          id: true,
          controlNumber: true,
          status: true,
          dispatchDate: true,
          createdAt: true,
          totalAmount: true,
          client: { select: { name: true } },
          InvoicePayment: {
            where: { payment: paymentAsOfWhere },
            select: { amount: true },
          },
          invoiceItems: {
            where: { product: { type } },
            select: {
              productId: true,
              quantity: true,
              subtotal: true,
              unitPrice: true,
              type: true,
              product: { select: { type: true, presentation: true } },
            },
          },
        },
        orderBy: { createdAt: 'asc' },
      }),
      this.prismaService.invoicePayment.findMany({
        where: {
          createdAt: { gt: endOfRange },
          payment: {
            deleted: false,
            paymentDate: { gte: startOfRange, lte: endOfRange },
          },
          invoice: { deleted: false },
        },
        select: {
          amount: true,
          createdAt: true,
          payment: {
            select: {
              paymentDate: true,
              amount: true,
              account: {
                select: {
                  name: true,
                  method: { select: { name: true, currency: true } },
                },
              },
            },
          },
          invoice: {
            select: {
              controlNumber: true,
              dispatchDate: true,
              client: { select: { name: true } },
            },
          },
        },
        orderBy: { createdAt: 'asc' },
      }),
      this.prismaService.invoicePayment.findMany({
        where: {
          payment: {
            deleted: false,
            paymentDate: { gte: startOfRange, lte: endOfRange },
          },
          invoice: {
            deleted: false,
            invoiceItems: {
              some: { product: { type } },
            },
          },
        },
        select: {
          amount: true,
          invoice: { select: { dispatchDate: true } },
        },
      }),
    ]);

    if (!statsRaw || !('payments' in statsRaw)) {
      throw new BadRequestException(
        (statsRaw as any)?.message ||
          'No se pudieron calcular las estadisticas de facturas.',
      );
    }
    const stats = statsRaw as InvoiceStatistics;

    const inventory = this.buildInventory(inventoryRows);
    const byStatus = this.buildStatusBreakdown(statusInvoices, type);

    const giftBultos = round4(
      statusInvoices.reduce(
        (sum, invoice) => sum + this.analyzeInvoice(invoice, type).giftBultos,
        0,
      ),
    );

    let dispatchedBultos = 0;
    let dispatchedMoney = 0;
    for (const invoice of rangeInvoices) {
      dispatchedMoney += Number(invoice.totalAmount);
      for (const item of invoice.invoiceItems) {
        if (
          String(item.product?.type ?? '').toLowerCase() !== type.toLowerCase()
        ) {
          continue;
        }
        dispatchedBultos +=
          Number(item.quantity) *
          (item.product.presentation === '1kilo' ? 0.2 : 1);
      }
    }

    const lateInvoiceDetails: ReconciliationLateInvoice[] = lateInvoices.map(
      (invoice) => {
        const analyzed = this.analyzeInvoice(invoice, type);
        return {
          id: invoice.id,
          controlNumber: invoice.controlNumber,
          client: invoice.client?.name ?? '',
          status: invoice.status,
          dispatchDate: formatDateInTz(invoice.dispatchDate, tz),
          createdAt: isoDate(invoice.createdAt),
          bultos: analyzed.bultos,
          pendingBultos: analyzed.pendingBultos,
          totalAmount: analyzed.totalAmount,
          pendingMoney: analyzed.pendingMoney,
          pendingMoneyAdjusted: analyzed.pendingMoneyAdjusted,
        };
      },
    );

    const lateAssociationDetails: ReconciliationLateAssociation[] =
      lateAssociations.map((association) => ({
        controlNumber: association.invoice.controlNumber,
        client: association.invoice.client?.name ?? '',
        dispatchDate: formatDateInTz(association.invoice.dispatchDate, tz),
        paymentDate: formatDateInTz(association.payment.paymentDate, tz),
        amountUsd: round2(Number(association.amount)),
        paymentAmount: round2(Number(association.payment.amount)),
        currency: association.payment.account.method.currency,
        method: association.payment.account.method.name,
        associatedAt: isoDate(association.createdAt),
      }));

    let paymentsToOldInvoices = 0;
    let paymentsToRangeInvoices = 0;
    for (const allocation of rangeAllocations) {
      if (allocation.invoice.dispatchDate < startOfRange) {
        paymentsToOldInvoices += Number(allocation.amount);
      } else {
        paymentsToRangeInvoices += Number(allocation.amount);
      }
    }

    const totals = {
      bultos: round4(stats.packagePending + inventory.bultos),
      money: round2(stats.payments.totalPending + inventory.valueSale),
    };

    const manual = this.buildManualComparison(filter, totals);

    return {
      range: { type, startDate: startYmd, endDate: endYmd },
      invoices: {
        count: stats.summary.invoiceCount,
        package: round4(stats.package),
        packagePaid: round4(stats.packagePaid),
        pendingBultos: round4(stats.packagePending),
        pendingMoney: round2(stats.payments.totalPending),
        pendingMoneyNet: round2(stats.payments.totalPendingNet),
        nonNettablePaidAdjustment: round2(
          stats.payments.nonNettablePaidAdjustment,
        ),
        giftBultos,
        byStatus,
      },
      inventory,
      totals,
      movements: {
        dispatchedBultos: round4(dispatchedBultos),
        dispatchedMoney: round2(dispatchedMoney),
        paymentsToOldInvoices: round2(paymentsToOldInvoices),
        paymentsToRangeInvoices: round2(paymentsToRangeInvoices),
        invoicesCreatedAfterRange: {
          count: lateInvoiceDetails.length,
          bultos: round4(
            lateInvoiceDetails.reduce((sum, item) => sum + item.bultos, 0),
          ),
          pendingBultos: round4(
            lateInvoiceDetails.reduce(
              (sum, item) => sum + item.pendingBultos,
              0,
            ),
          ),
          money: round2(
            lateInvoiceDetails.reduce((sum, item) => sum + item.totalAmount, 0),
          ),
          pendingMoney: round2(
            lateInvoiceDetails.reduce(
              (sum, item) => sum + item.pendingMoney,
              0,
            ),
          ),
          pendingMoneyAdjusted: round2(
            lateInvoiceDetails.reduce(
              (sum, item) => sum + item.pendingMoneyAdjusted,
              0,
            ),
          ),
          details: lateInvoiceDetails,
        },
        paymentsAssociatedAfterRange: {
          count: lateAssociationDetails.length,
          amount: round2(
            lateAssociationDetails.reduce(
              (sum, item) => sum + item.amountUsd,
              0,
            ),
          ),
          details: lateAssociationDetails,
        },
      },
      manual,
    };
  }

  /**
   * Version plana del reporte para pintar en una tabla:
   * - filas base y de ajuste que suman al total del sistema
   * - facturas y pagos extemporaneos (informativos)
   * - diferencia contra la plantilla manual (si se envia)
   */
  async getReconciliationTable(
    filter: ReconciliationFilter,
    options?: { onlyDifferences?: boolean },
  ): Promise<ReconciliationTableReport> {
    const report = await this.getReconciliationReport(filter);
    const rows: ReconciliationTableRow[] = [];

    rows.push({
      key: 'facturas-pendientes',
      concept: 'Pendiente de facturas (neto)',
      category: 'base',
      bultos: report.invoices.pendingBultos,
      money: report.invoices.pendingMoneyNet,
      detail: `Deuda reportada: $${report.invoices.pendingMoney.toFixed(
        2,
      )} (incluye ajuste no neteable)`,
      affectsTotal: true,
    });

    rows.push({
      key: 'ajuste-no-neteable',
      concept: 'Ajuste producto no neteable',
      category: 'adjustment',
      bultos: 0,
      money: report.invoices.nonNettablePaidAdjustment,
      detail:
        'Dinero cobrado de Bultos Viejos que se devuelve al pendiente para que la deuda se mueva igual que sus bultos',
      affectsTotal: true,
    });

    rows.push({
      key: 'inventario',
      concept: 'Inventario actual',
      category: 'base',
      bultos: report.inventory.bultos,
      money: report.inventory.valueSale,
      detail: `Valor a costo: $${report.inventory.valueCost.toFixed(2)}`,
      affectsTotal: true,
    });

    report.movements.invoicesCreatedAfterRange.details.forEach((item) => {
      rows.push({
        key: `late-invoice-${item.id}`,
        concept: `Factura cargada después del cierre #${item.controlNumber}`,
        category: 'late_invoice',
        bultos: item.pendingBultos,
        money: item.pendingMoney,
        reference: item.controlNumber,
        client: item.client,
        date: item.createdAt,
        status: item.status,
        detail: `Despacho ${item.dispatchDate} · Total $${item.totalAmount.toFixed(
          2,
        )} · Pendiente ajustado $${item.pendingMoneyAdjusted.toFixed(2)}`,
        affectsTotal: false,
      });
    });

    report.movements.paymentsAssociatedAfterRange.details.forEach(
      (item, index) => {
        rows.push({
          key: `late-payment-${index}`,
          concept: `Pago del rango asociado después del cierre #${item.controlNumber}`,
          category: 'late_payment',
          bultos: 0,
          money: item.amountUsd,
          reference: item.controlNumber,
          client: item.client,
          date: item.paymentDate,
          detail: `Método ${item.method} (${item.currency}) · Monto original ${item.paymentAmount} ${item.currency} · Asociado ${item.associatedAt}`,
          affectsTotal: false,
        });
      },
    );

    if (report.manual) {
      rows.push({
        key: 'manual-diff',
        concept: 'Diferencia manual - sistema',
        category: 'manual',
        bultos: report.manual.diffBultos,
        money: report.manual.diffMoney,
        detail: `Manual: ${report.manual.bultos} bultos / $${report.manual.money.toFixed(
          2,
        )}`,
        affectsTotal: false,
      });
    }

    const filteredRows = options?.onlyDifferences
      ? rows.filter((row) => row.category !== 'base')
      : rows;

    return {
      range: report.range,
      summary: {
        systemBultos: report.totals.bultos,
        systemMoney: report.totals.money,
        ...(report.manual
          ? {
              manualBultos: report.manual.bultos,
              manualMoney: report.manual.money,
              diffBultos: report.manual.diffBultos,
              diffMoney: report.manual.diffMoney,
            }
          : {}),
      },
      rows: filteredRows,
    };
  }

  /** Genera un Excel independiente con la hoja de conciliacion. */
  async generateExcel(filter: ReconciliationFilter): Promise<Buffer> {
    const report = await this.getReconciliationReport(filter);
    const ExcelJSModule: any = await import('exceljs');
    const ExcelJS: any = ExcelJSModule.default ?? ExcelJSModule;
    const workbook = new ExcelJS.Workbook();
    this.addReconciliationSheet(workbook, report);
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  addReconciliationSheet(workbook: any, report: ReconciliationReport): void {
    const ws = workbook.addWorksheet('Conciliación');
    ws.columns = [
      { width: 58 },
      { width: 20 },
      { width: 20 },
      { width: 20 },
      { width: 22 },
      { width: 18 },
    ];

    let cursor = 1;
    const addTitle = (text: string) => {
      const row = ws.getRow(cursor++);
      row.getCell(1).value = text;
      row.font = { bold: true, size: 12 };
      row.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'DDEBF7' },
      };
    };
    const addLine = (label: string, value: any, numFmt?: string) => {
      const row = ws.getRow(cursor++);
      row.getCell(1).value = label;
      row.getCell(2).value = value;
      if (numFmt) {
        row.getCell(2).numFmt = numFmt;
      }
    };
    const addBlank = () => {
      cursor++;
    };
    const addHeader = (columns: string[]) => {
      const row = ws.getRow(cursor++);
      columns.forEach((column, index) => {
        const cell = row.getCell(index + 1);
        cell.value = column;
        cell.font = { bold: true, color: { argb: 'FFFFFF' } };
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: '4472C4' },
        };
      });
    };
    const addTableRow = (
      values: any[],
      numberFormats: Record<number, string>,
    ) => {
      const row = ws.getRow(cursor++);
      values.forEach((value, index) => {
        row.getCell(index + 1).value = value;
        const fmt = numberFormats[index + 1];
        if (fmt) {
          row.getCell(index + 1).numFmt = fmt;
        }
      });
    };

    ws.getCell('A1').value = `Conciliación ${report.range.type}`;
    ws.getCell('A1').font = { bold: true, size: 16 };
    ws.getCell('A2').value =
      `Del ${report.range.startDate} al ${report.range.endDate}`;
    cursor = 4;

    addTitle('1. Pendiente de facturas (hasta la fecha)');
    addLine('Bultos pendientes', report.invoices.pendingBultos, '#,##0.0000');
    addLine(
      'Dinero pendiente (deuda reportada)',
      report.invoices.pendingMoney,
      '#,##0.00',
    );
    addLine(
      'Dinero neto según pagos aplicados',
      report.invoices.pendingMoneyNet,
      '#,##0.00',
    );
    addLine(
      'Ajuste producto no neteable (se devuelve al pendiente)',
      report.invoices.nonNettablePaidAdjustment,
      '#,##0.00',
    );
    addLine(
      'Bultos regalo incluidos',
      report.invoices.giftBultos,
      '#,##0.0000',
    );
    addLine('Facturas consideradas', report.invoices.count, '#,##0');
    addLine(
      'Bultos despachados acumulados',
      report.invoices.package,
      '#,##0.0000',
    );
    addLine('Bultos pagados', report.invoices.packagePaid, '#,##0.0000');
    addBlank();

    addTitle('2. Inventario actual');
    addLine('Bultos en inventario', report.inventory.bultos, '#,##0.0000');
    addLine('Valor a precio de venta', report.inventory.valueSale, '#,##0.00');
    addLine('Valor a costo', report.inventory.valueCost, '#,##0.00');
    addBlank();

    addTitle('3. Total sistema (facturas + inventario)');
    const totalBultosRow = cursor;
    addLine('Total bultos', report.totals.bultos, '#,##0.0000');
    const totalMoneyRow = cursor;
    addLine('Total dinero', report.totals.money, '#,##0.00');
    addBlank();

    /**
     * La plantilla manual no vive en el sistema. La hoja deja las celdas
     * editables y calcula la diferencia con formulas: si se descarga el Excel
     * desde el endpoint con `manualBultos`/`manualMoney`, ya vienen llenas.
     */
    addTitle('4. Comparación contra plantilla manual');
    const manualBultosRow = cursor;
    addLine(
      'Bultos manual (editable)',
      report.manual?.bultos ?? null,
      '#,##0.0000',
    );
    const manualMoneyRow = cursor;
    addLine(
      'Dinero manual (editable)',
      report.manual?.money ?? null,
      '#,##0.00',
    );
    addLine(
      'Diferencia bultos (manual - sistema)',
      {
        formula: `IF(ISNUMBER(B${manualBultosRow}), B${manualBultosRow}-B${totalBultosRow}, "")`,
        result: report.manual?.diffBultos,
      },
      '#,##0.0000',
    );
    addLine(
      'Diferencia dinero (manual - sistema)',
      {
        formula: `IF(ISNUMBER(B${manualMoneyRow}), B${manualMoneyRow}-B${totalMoneyRow}, "")`,
        result: report.manual?.diffMoney,
      },
      '#,##0.00',
    );
    addBlank();

    addTitle('5. Movimientos del rango');
    addLine(
      'Bultos despachados en el rango',
      report.movements.dispatchedBultos,
      '#,##0.0000',
    );
    addLine(
      'Dinero despachado en el rango',
      report.movements.dispatchedMoney,
      '#,##0.00',
    );
    addLine(
      'Pagos aplicados a facturas anteriores',
      report.movements.paymentsToOldInvoices,
      '#,##0.00',
    );
    addLine(
      'Pagos aplicados a facturas del rango',
      report.movements.paymentsToRangeInvoices,
      '#,##0.00',
    );
    addLine(
      'Facturas cargadas después del cierre (cantidad)',
      report.movements.invoicesCreatedAfterRange.count,
      '#,##0',
    );
    addLine(
      '  Bultos de esas facturas',
      report.movements.invoicesCreatedAfterRange.bultos,
      '#,##0.0000',
    );
    addLine(
      '  Pendiente de esas facturas',
      report.movements.invoicesCreatedAfterRange.pendingMoney,
      '#,##0.00',
    );
    addLine(
      'Pagos del rango asociados después del cierre (cantidad)',
      report.movements.paymentsAssociatedAfterRange.count,
      '#,##0',
    );
    addLine(
      '  Monto USD asociado tarde',
      report.movements.paymentsAssociatedAfterRange.amount,
      '#,##0.00',
    );
    addBlank();

    addTitle('6. Facturas cargadas después del cierre');
    addHeader([
      'Nro Control',
      'Cliente',
      'Fecha despacho',
      'Creada',
      'Bultos',
      'Pendiente $',
      'Estado',
    ]);
    report.movements.invoicesCreatedAfterRange.details.forEach((item) => {
      addTableRow(
        [
          item.controlNumber,
          item.client,
          item.dispatchDate,
          new Date(item.createdAt),
          item.bultos,
          item.pendingMoney,
          item.status,
        ],
        {
          4: 'dd/mm/yyyy hh:mm',
          5: '#,##0.0000',
          6: '#,##0.00',
        },
      );
    });
    addBlank();

    addTitle('7. Pagos del rango asociados después del cierre');
    addHeader([
      'Nro Control',
      'Cliente',
      'Fecha pago',
      'Monto USD',
      'Monto original',
      'Método',
      'Asociado',
    ]);
    report.movements.paymentsAssociatedAfterRange.details.forEach((item) => {
      addTableRow(
        [
          item.controlNumber,
          item.client,
          item.paymentDate,
          item.amountUsd,
          `${item.paymentAmount} ${item.currency}`,
          item.method,
          new Date(item.associatedAt),
        ],
        {
          4: '#,##0.00',
          5: '#,##0.00',
          7: 'dd/mm/yyyy hh:mm',
        },
      );
    });
    addBlank();

    addTitle('8. Detalle por estado');
    addHeader([
      'Estado',
      'Facturas',
      'Total $',
      'Pendiente $',
      'Pendiente ajustado $',
      'Bultos pendientes',
    ]);
    report.invoices.byStatus.forEach((item) => {
      addTableRow(
        [
          item.status,
          item.count,
          item.totalAmount,
          item.pendingMoney,
          item.pendingMoneyAdjusted,
          item.pendingBultos,
        ],
        {
          3: '#,##0.00',
          4: '#,##0.00',
          5: '#,##0.00',
          6: '#,##0.0000',
        },
      );
    });
    addBlank();

    addTitle('9. Inventario por producto');
    addHeader([
      'Producto',
      'Cantidad',
      'Bultos',
      'Valor venta $',
      'Valor costo $',
    ]);
    report.inventory.byProduct.forEach((item) => {
      addTableRow(
        [
          item.product,
          item.quantity,
          item.bultos,
          item.valueSale,
          item.valueCost,
        ],
        {
          2: '#,##0.0000',
          3: '#,##0.0000',
          4: '#,##0.00',
          5: '#,##0.00',
        },
      );
    });

    ws.getColumn(1).width = 58;
    ws.getColumn(2).width = 22;
    ws.getColumn(3).width = 20;
    ws.getColumn(4).width = 22;
    ws.getColumn(5).width = 22;
    ws.getColumn(6).width = 20;
    ws.getColumn(7).width = 24;
  }

  private buildInventory(
    rows: Array<{
      productId: number;
      quantity: any;
      product: {
        name: string;
        presentation: string;
        type: string;
        price: any;
        purchasePrice: any;
      };
    }>,
  ): ReconciliationReport['inventory'] {
    const byProduct: ReconciliationInventoryRow[] = rows
      .map((row) => {
        const quantity = Number(row.quantity);
        const isCafeKilo =
          row.product.type === 'Cafe' &&
          row.product.presentation.includes('1kilo');
        const bultos = quantity * (isCafeKilo ? 0.2 : 1);
        return {
          productId: row.productId,
          product: `${row.product.name} ${row.product.presentation}`,
          presentation: row.product.presentation,
          quantity: round4(quantity),
          bultos: round4(bultos),
          valueSale: round2(quantity * Number(row.product.price)),
          valueCost: round2(quantity * Number(row.product.purchasePrice)),
        };
      })
      .sort((a, b) => b.bultos - a.bultos);

    return {
      bultos: round4(byProduct.reduce((sum, item) => sum + item.bultos, 0)),
      valueSale: round2(
        byProduct.reduce((sum, item) => sum + item.valueSale, 0),
      ),
      valueCost: round2(
        byProduct.reduce((sum, item) => sum + item.valueCost, 0),
      ),
      byProduct,
    };
  }

  private buildStatusBreakdown(
    invoices: any[],
    type: string,
  ): ReconciliationStatusRow[] {
    const map = new Map<
      string,
      {
        count: number;
        totalAmount: number;
        pendingMoney: number;
        pendingMoneyAdjusted: number;
        pendingBultos: number;
      }
    >();

    for (const invoice of invoices) {
      const analyzed = this.analyzeInvoice(invoice, type);
      const current = map.get(invoice.status) ?? {
        count: 0,
        totalAmount: 0,
        pendingMoney: 0,
        pendingMoneyAdjusted: 0,
        pendingBultos: 0,
      };
      current.count += 1;
      current.totalAmount += analyzed.totalAmount;
      current.pendingMoney += analyzed.pendingMoney;
      current.pendingMoneyAdjusted += analyzed.pendingMoneyAdjusted;
      current.pendingBultos += analyzed.pendingBultos;
      map.set(invoice.status, current);
    }

    return [...map.entries()]
      .map(([status, value]) => ({
        status,
        count: value.count,
        totalAmount: round2(value.totalAmount),
        pendingMoney: round2(value.pendingMoney),
        pendingMoneyAdjusted: round2(value.pendingMoneyAdjusted),
        pendingBultos: round4(value.pendingBultos),
      }))
      .sort(
        (a, b) =>
          (STATUS_ORDER.indexOf(a.status) === -1
            ? STATUS_ORDER.length
            : STATUS_ORDER.indexOf(a.status)) -
          (STATUS_ORDER.indexOf(b.status) === -1
            ? STATUS_ORDER.length
            : STATUS_ORDER.indexOf(b.status)),
      );
  }

  /**
   * Replica la regla de `getInvoiceStatistics` para una factura:
   * - saldo neto segun pagos considerados (as-of)
   * - bultos completos para productos no neteables
   * - el dinero pagado de esos productos se devuelve al pendiente
   */
  private analyzeInvoice(invoice: any, type: string): AnalyzedInvoice {
    const invoiceTotal = Number(invoice.totalAmount);
    const rawRemaining = calculateInvoiceRemainingUsdRaw(
      invoice.totalAmount,
      invoice.InvoicePayment ?? [],
    );
    const pendingMoney =
      invoice.status === 'Pagado' && isInvoiceSettled(rawRemaining)
        ? 0
        : rawRemaining;
    const paidMoney = invoiceTotal - pendingMoney;

    let bultos = 0;
    let pendingBultos = 0;
    let giftBultos = 0;
    let nonNettablePaid = 0;

    for (const item of invoice.invoiceItems ?? []) {
      if (
        String(item.product?.type ?? '').toLowerCase() !== type.toLowerCase()
      ) {
        continue;
      }
      const conversionFactor = item.product?.presentation === '1kilo' ? 0.2 : 1;
      const effectiveQuantity = Number(item.quantity) * conversionFactor;
      bultos += effectiveQuantity;
      if (item.type === 'GIFT') {
        giftBultos += effectiveQuantity;
      }

      const isNonNettable =
        item.product?.type === 'Cafe' && isNonNettableProduct(item.productId);
      const itemSubtotal = Number(item.subtotal);
      const itemUnitPrice = Number(item.unitPrice);

      if (isNonNettable) {
        pendingBultos += effectiveQuantity;
        if (invoiceTotal > 0) {
          nonNettablePaid += itemSubtotal * (paidMoney / invoiceTotal);
        }
      } else {
        const paidQuantity =
          itemUnitPrice > 0 && invoiceTotal > 0
            ? ((itemSubtotal * (paidMoney / invoiceTotal)) / itemUnitPrice) *
              conversionFactor
            : 0;
        pendingBultos += Math.max(0, effectiveQuantity - paidQuantity);
      }
    }

    return {
      bultos: round4(bultos),
      pendingBultos: round4(pendingBultos),
      giftBultos: round4(giftBultos),
      totalAmount: round2(invoiceTotal),
      paidMoney: round2(paidMoney),
      pendingMoney: round2(pendingMoney),
      pendingMoneyAdjusted: round2(pendingMoney + nonNettablePaid),
    };
  }

  private buildManualComparison(
    filter: ReconciliationFilter,
    totals: { bultos: number; money: number },
  ): ReconciliationReport['manual'] | undefined {
    const parseManual = (value: unknown): number => {
      if (
        value === undefined ||
        value === null ||
        String(value).trim() === ''
      ) {
        return Number.NaN;
      }
      return Number(value);
    };
    const manualBultos = parseManual(filter.manualBultos);
    const manualMoney = parseManual(filter.manualMoney);
    const hasBultos = Number.isFinite(manualBultos);
    const hasMoney = Number.isFinite(manualMoney);

    if (!hasBultos && !hasMoney) {
      return undefined;
    }

    return {
      bultos: hasBultos ? round4(manualBultos) : totals.bultos,
      money: hasMoney ? round2(manualMoney) : totals.money,
      diffBultos: hasBultos ? round4(manualBultos - totals.bultos) : 0,
      diffMoney: hasMoney ? round2(manualMoney - totals.money) : 0,
    };
  }
}
