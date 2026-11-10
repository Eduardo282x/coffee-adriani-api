import { Injectable } from '@nestjs/common';
import { format } from 'date-fns';
import { badResponse } from 'src/dto/base.dto';
import { PrismaService } from 'src/prisma/prisma.service';
import { ExpensesDTO } from './expenses.dto';
import { PaymentsService } from 'src/payments/payments.service';
import { calculateInvoiceRemainingUsd } from 'src/common/remaining-calculator';

@Injectable()
export class ExpensesService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly paymentsService: PaymentsService,
  ) {}

  private getNormalizedDateRange(expenseFilter: ExpensesDTO) {
    const startDate = new Date(expenseFilter.startDate);
    startDate.setHours(0, 0, 0, 0);

    const endDate = new Date(expenseFilter.endDate);
    endDate.setHours(23, 59, 59, 999);

    return { startDate, endDate };
  }

  private normalizeText(value?: string | null) {
    return (value || '').trim().toLowerCase();
  }

  private isDivisaPayment(payment: any) {
    const methodName = this.normalizeText(payment?.account?.method?.name);
    const accountName = this.normalizeText(payment?.account?.name);
    const bankName = this.normalizeText(payment?.account?.bank);

    const isCashUsd =
      methodName.includes('efectivo $') || methodName.includes('efectivo usd');
    const isGastoDivisa =
      accountName.includes('gasto divisa') || bankName.includes('gasto divisa');

    return isCashUsd || isGastoDivisa;
  }

  private parsePaymentAmount(payment: any): number {
    const currency = payment.account?.method?.currency;
    const dolarRate = Number(payment?.dolar?.dolar || 0);
    const isDivisaPayment = this.isDivisaPayment(payment);
    let amountUSD = Number(payment.amount);
    if (currency === 'BS' && !isDivisaPayment) {
      amountUSD = dolarRate > 0 ? Number(payment.amount) / dolarRate : 0;
    }
    return Number(amountUSD.toFixed(2));
  }

  private calculateInvoiceItems(invoiceItems: any[]): number {
    return invoiceItems
      .filter((item) => item.type === 'SALE')
      .reduce(
        (sum, item) =>
          sum +
          (item.product.presentation === '1kilo'
            ? Number(item.quantity) * 0.2
            : Number(item.quantity)),
        0,
      );
  }

  private async getInventoryLossesTotal(expenseFilter: ExpensesDTO) {
    const { startDate, endDate } = this.getNormalizedDateRange(expenseFilter);

    const losses = await this.prismaService.inventoryLoss.findMany({
      where: {
        date: { gte: startDate, lte: endDate },
        product: {
          type: { contains: expenseFilter.type, mode: 'insensitive' },
        },
      },
      select: { totalCost: true },
    });

    const total = losses.reduce((sum, loss) => sum + Number(loss.totalCost), 0);

    return { total: Number(total.toFixed(2)), count: losses.length };
  }

  async getExpensesFilter(expenseFilter: ExpensesDTO) {
    try {
      const [
        invoiceMetrics,
        payments,
        paymentsNoAssociatedRaw,
        paymentsExpensesRaw,
        statistics,
        losses,
      ] = await Promise.all([
        this.getInvoicesWithMetrics(expenseFilter),
        this.getPayments(expenseFilter),
        this.getPaymentsNoAssociated(expenseFilter),
        this.getPaymentsExpenses(expenseFilter),
        this.paymentsService.getPaymentsStatistics({
          startDate: format(expenseFilter.startDate, 'yyyy-MM-dd'),
          endDate: format(expenseFilter.endDate, 'yyyy-MM-dd'),
          type: expenseFilter.type,
        }),
        this.getInventoryLossesTotal(expenseFilter),
      ]);

      const paymentsNoAssociated = paymentsNoAssociatedRaw as unknown as any[];
      const calculateTotal = paymentsNoAssociated
        .map((pay) => Number(pay.amountUSD || 0))
        .reduce((acc, item) => acc + item, 0);

      const paymentsExpenses = paymentsExpensesRaw as unknown as any[];
      const calculateTotalExpenses = paymentsExpenses
        .map((pay) => Number(pay.amountUSD || 0))
        .reduce((acc, item) => acc + item, 0);

      const invoiceMetricsData = invoiceMetrics as any;

      const summary = {
        ...invoiceMetricsData.summary,
        losses,
        earns: {
          // `estimated` es la ganancia bruta de venta (precio de venta menos
          // costo de compra) y NO descuenta la merma: la merma es perdida de
          // mercancia, no un costo de la venta que la genero, y ya se expone
          // aparte en `summary.losses`. Aplicarla aqui convertia una ganancia
          // de venta positiva en negativa (Queso 20/09-26/09: 196.71 - 244.90
          // = -48.19, cuando la venta habia dejado 196.71).
          // `real` si la descuenta, porque es la ganancia cobrada neta.
          estimated: Number(invoiceMetricsData.summary.earns.estimated),
          real: Number(
            (invoiceMetricsData.summary.earns.real - losses.total).toFixed(2),
          ),
        },
      };

      const entrance = Number(statistics.totals.total);
      const expensesTotal = Number(statistics.expenses.total);
      const personalExpensesTotal = Number(statistics.personalExpenses.total);
      const supplierTotal = Number(statistics.supplier.total);
      const outflow = expensesTotal + personalExpensesTotal + supplierTotal;

      return {
        invoices: invoiceMetricsData.invoices,
        summary,
        payments,
        paymentsNoAssociated: {
          payments: paymentsNoAssociated,
          total: calculateTotal,
        },
        paymentsExpenses: {
          payments: paymentsExpenses,
          total: calculateTotalExpenses,
        },
        statistics,
        bank: {
          entrance,
          expenses: expensesTotal,
          personalExpenses: personalExpensesTotal,
          supplier: supplierTotal,
          outflow,
          balance: entrance - outflow,
          unassociatedAmount: Number(statistics.totals.unassociatedAmount),
        },
      };
    } catch (err) {
      badResponse.message =
        err instanceof Error ? err.message : 'Unknown error';
      return badResponse;
    }
  }

  async getInvoicesWithMetrics(expenseFilter: ExpensesDTO) {
    try {
      const { startDate, endDate } = this.getNormalizedDateRange(expenseFilter);
      const { type } = expenseFilter;

      // 1. Query única: facturas pagadas en el rango con filtro de tipo
      const invoices = await this.prismaService.invoice.findMany({
        where: {
          status: 'Pagado',
          InvoicePayment: {
            some: {
              payment: {
                deleted: false,
                paymentDate: { gte: startDate, lte: endDate },
              },
            },
          },
          invoiceItems: {
            some: {
              product: {
                type: { contains: type, mode: 'insensitive' },
              },
            },
          },
        },
        orderBy: { dispatchDate: 'asc' },
        include: {
          client: { select: { id: true, name: true } },
          invoiceItems: { include: { product: true } },
          InvoicePayment: {
            where: { payment: { deleted: false } },
            select: {
              amount: true,
              payment: { select: { type: true, deleted: true } },
            },
          },
        },
      });

      // 2. Pre-fetch batch: products + histories
      const uniqueProductIds = new Set<number>();
      const uniquePairsMap = new Map<
        string,
        { name: string; presentation: string }
      >();

      for (const invoice of invoices) {
        for (const item of invoice.invoiceItems) {
          uniqueProductIds.add(item.productId);
          const pairKey = `${item.product.name}|${item.product.presentation}`;
          if (!uniquePairsMap.has(pairKey)) {
            uniquePairsMap.set(pairKey, {
              name: item.product.name,
              presentation: item.product.presentation,
            });
          }
        }
      }

      const [allProducts, allHistories] = await Promise.all([
        uniqueProductIds.size > 0
          ? this.prismaService.product.findMany({
              where: { id: { in: Array.from(uniqueProductIds) } },
            })
          : [],
        uniquePairsMap.size > 0
          ? this.prismaService.historyProduct.findMany({
              where: {
                OR: Array.from(uniquePairsMap.values()).map((p) => ({
                  name: p.name,
                  presentation: p.presentation,
                })),
              },
              orderBy: { createdAt: 'desc' },
            })
          : [],
      ]);

      const productMap = new Map<number, any>();
      for (const p of allProducts) productMap.set(p.id, p);

      // Index histories by name|presentation
      const historyIndex = new Map<string, typeof allHistories>();
      for (const h of allHistories) {
        const pairKey = `${h.name}|${h.presentation}`;
        const arr = historyIndex.get(pairKey) || [];
        arr.push(h);
        historyIndex.set(pairKey, arr);
      }

      const findHistoryAtDate = (
        name: string,
        presentation: string,
        atDate: Date,
      ) => {
        const entries = historyIndex.get(`${name}|${presentation}`) || [];
        const beforeOrOn = entries.find((e) => e.createdAt <= atDate);
        if (beforeOrOn) return beforeOrOn;
        const reversed = [...entries].reverse();
        return reversed.find((e) => e.createdAt >= atDate) || null;
      };

      // 3. Referencias para métricas
      const referenceDate = new Date(endDate);
      const startOfDay = new Date(referenceDate);
      startOfDay.setHours(0, 0, 0, 0);
      const endOfDay = new Date(referenceDate);
      endOfDay.setHours(23, 59, 59, 999);
      const startOfMonth = new Date(
        referenceDate.getFullYear(),
        referenceDate.getMonth(),
        1,
        0,
        0,
        0,
        0,
      );

      // 4. Calcular por factura
      let totalEarnDay = 0;
      let totalEarnMonth = 0;
      let totalEarnRange = 0;
      let totalRemaining = 0;
      let totalGifts = 0;
      let totalExpenseAssociated = 0;
      let quantityProductsMonth = 0;
      let quantityProductsRange = 0;
      const productSales: Record<
        number,
        { name: string; presentation: string; quantity: number }
      > = {};
      let totalQuantity = 0;

      const result = invoices.map((invoice) => {
        const normalizedType = this.normalizeText(type);
        const typeItems = invoice.invoiceItems.filter((item) =>
          this.normalizeText(item.product?.type).includes(normalizedType),
        );
        const remaining = calculateInvoiceRemainingUsd(
          invoice.totalAmount,
          invoice.InvoicePayment,
        );
        const totalItems = this.calculateInvoiceItems(typeItems);
        const hasGiftItems = typeItems.some((item) => item.type === 'GIFT');
        const saleRefDate = invoice.createdAt || invoice.dispatchDate;

        const expenseAssociatedAmount = (invoice.InvoicePayment || []).reduce(
          (acc, ip: any) =>
            ip?.payment?.type === 'EXPENSE'
              ? acc + Number(ip.amount || 0)
              : acc,
          0,
        );
        const hasExpenseAssociated = expenseAssociatedAmount > 0;
        const hasRateDifference = invoice.status === 'Pagado' && remaining > 0;

        totalRemaining += remaining;
        totalExpenseAssociated += expenseAssociatedAmount;

        // Calcular earn con history lookup
        // Determinar moneda del invoice: buscar la primera InvoicePayment关联ación con payment/account/method
        // Como no tenemos payment en el include, usamos el approach de inferir de los items
        // Simplificación: si unitPriceUSD existe y > 0, asumimos USD
        const firstItem = typeItems[0];
        const isUSD = firstItem && Number(firstItem.unitPriceUSD) > 0;

        let earn = 0;
        for (const item of typeItems) {
          if (item.type === 'GIFT') {
            totalGifts += Number(item.subtotal || 0);
            continue;
          }
          const history = findHistoryAtDate(
            item.product.name,
            item.product.presentation,
            saleRefDate,
          );
          const currentProduct = productMap.get(item.productId);
          const product = history || currentProduct;

          const purchasePrice =
            Number(product?.purchasePrice) ||
            Number(currentProduct?.purchasePrice) ||
            0;
          const purchasePriceUSD =
            Number(product?.purchasePriceUSD) ||
            Number(product?.purchasePrice) ||
            Number(currentProduct?.purchasePriceUSD) ||
            0;

          if (isUSD) {
            earn +=
              (Number(item.unitPriceUSD) - purchasePriceUSD) *
              Number(item.quantity);
          } else {
            earn +=
              (Number(item.unitPrice) - purchasePrice) * Number(item.quantity);
          }
        }

        earn = Number(earn.toFixed(2));

        const netEarn = Number((earn - expenseAssociatedAmount).toFixed(2));

        // Acumular métricas
        totalEarnRange += earn;
        quantityProductsRange += totalItems;

        if (
          invoice.dispatchDate >= startOfDay &&
          invoice.dispatchDate <= endOfDay
        )
          totalEarnDay += earn;
        if (
          invoice.dispatchDate >= startOfMonth &&
          invoice.dispatchDate <= endDate
        ) {
          totalEarnMonth += earn;
          quantityProductsMonth += totalItems;
        }

        // Product sales
        for (const item of typeItems) {
          const pid = item.productId;
          if (!productSales[pid]) {
            productSales[pid] = {
              name: item.product.name || 'Desconocido',
              presentation: item.product.presentation || 'Desconocido',
              quantity: 0,
            };
          }
          productSales[pid].quantity += Number(item.quantity);
          totalQuantity += Number(item.quantity);
        }

        return {
          id: invoice.id,
          controlNumber: invoice.controlNumber,
          dispatchDate: invoice.dispatchDate,
          status: invoice.status,
          client: invoice.client,
          totalAmount: Number(invoice.totalAmount),
          remaining,
          earn,
          netEarn,
          totalItems: Number(totalItems.toFixed(4)),
          hasGiftItems,
          hasRateDifference,
          hasExpenseAssociated,
          expenseAssociatedAmount,
          invoiceItems: typeItems.map((item) => ({
            id: item.id,
            productId: item.productId,
            quantity: Number(item.quantity),
            type: item.type,
            unitPrice: Number(item.unitPrice),
            unitPriceUSD: Number(item.unitPriceUSD),
            subtotal: Number(item.subtotal),
            product: {
              id: item.product.id,
              name: item.product.name,
              presentation: item.product.presentation,
            },
          })),
        };
      });

      const productPercentages = Object.entries(productSales)
        .map(([id, data]) => ({
          productId: Number(id),
          name: data.name,
          presentation: data.presentation,
          quantity: data.quantity,
          percentage:
            totalQuantity > 0
              ? ((data.quantity / totalQuantity) * 100).toFixed(2)
              : '0.00',
        }))
        .sort((a, b) => b.quantity - a.quantity);

      return {
        invoices: result,
        summary: {
          totalEarnDay: Number(totalEarnDay.toFixed(2)),
          totalEarnMonth: Number(totalEarnMonth.toFixed(2)),
          totalEarnRange: Number(totalEarnRange.toFixed(2)),
          earns: {
            estimated: Number(totalEarnRange.toFixed(2)),
            real: Number(
              (
                totalEarnRange -
                totalRemaining -
                totalGifts -
                totalExpenseAssociated
              ).toFixed(2),
            ),
          },
          productPercentages,
          quantityProducts: {
            totalEarnMonth: Number(quantityProductsMonth.toFixed(4)),
            totalEarnRange: Number(quantityProductsRange.toFixed(4)),
          },
        },
      };
    } catch (err) {
      badResponse.message =
        err instanceof Error ? err.message : 'Unknown error';
      return badResponse;
    }
  }

  async getPayments(expenseFilter: ExpensesDTO) {
    try {
      const { startDate, endDate } = this.getNormalizedDateRange(expenseFilter);

      const payments = await this.prismaService.payment.findMany({
        where: {
          deleted: false,
          // El alcance real es "pagos de gasto", no "pagos cuya cuenta se
          // llama Gastos". Se filtra por el tipo persistido en el pago; la
          // cuenta se usa solo como red de seguridad para los registros
          // historicos que quedaron sin tipo explicito.
          OR: [
            { type: 'EXPENSE' },
            { type: 'PERSONAL_EXPENSES' },
            { account: { name: { contains: 'Gastos' } } },
          ],
          InvoicePayment: {
            some: {
              createdAt: {
                gte: startDate,
                lte: endDate,
              },
            },
          },
        },
        include: {
          account: {
            include: {
              method: true,
            },
          },
          dolar: true,
        },
      });

      const parsePayments = payments.map((payment) => ({
        ...payment,
        amountUSD: this.parsePaymentAmount(payment),
      }));

      return parsePayments;
    } catch (err) {
      badResponse.message =
        err instanceof Error ? err.message : 'Unknown error';
      return badResponse;
    }
  }

  async getPaymentsNoAssociated(expenseFilter: ExpensesDTO) {
    try {
      const { startDate, endDate } = this.getNormalizedDateRange(expenseFilter);

      const payments = await this.prismaService.payment.findMany({
        where: {
          deleted: false,
          type: 'INCOME',
          paymentDate: {
            gte: startDate,
            lte: endDate,
          },
          InvoicePayment: {
            none: {},
          },
        },
        include: {
          account: {
            include: {
              method: true,
            },
          },
          dolar: true,
        },
      });

      const parsePayments = payments.map((payment) => ({
        ...payment,
        amountUSD: this.parsePaymentAmount(payment),
      }));

      return parsePayments;
    } catch (err) {
      badResponse.message =
        err instanceof Error ? err.message : 'Unknown error';
      return badResponse;
    }
  }

  async getPaymentsExpenses(expenseFilter: ExpensesDTO) {
    try {
      const { startDate, endDate } = this.getNormalizedDateRange(expenseFilter);
      const { type } = expenseFilter;

      const payments = await this.prismaService.payment.findMany({
        where: {
          deleted: false,
          type: { in: ['EXPENSE', 'SUPPLIER', 'PERSONAL_EXPENSES'] },
          paymentDate: {
            gte: startDate,
            lte: endDate,
          },
          OR: [
            {
              InvoicePayment: { none: {} },
            },
            {
              InvoicePayment: {
                some: {
                  invoice: {
                    invoiceItems: {
                      some: {
                        product: {
                          type: { contains: type, mode: 'insensitive' },
                        },
                      },
                    },
                  },
                },
              },
            },
          ],
        },
        include: {
          account: {
            include: {
              method: true,
            },
          },
          dolar: true,
        },
        orderBy: { paymentDate: 'desc' },
      });

      const parsePayments = payments.map((payment) => ({
        ...payment,
        amountUSD: this.parsePaymentAmount(payment),
      }));

      return parsePayments;
    } catch (err) {
      badResponse.message =
        err instanceof Error ? err.message : 'Unknown error';
      return badResponse;
    }
  }
}
