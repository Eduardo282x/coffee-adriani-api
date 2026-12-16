import { Injectable } from '@nestjs/common';
import { badResponse, baseResponse, DTOBaseResponse } from 'src/dto/base.dto';
import { PrismaService } from 'src/prisma/prisma.service';
import { DTOBlocks, DTOClients, DTOReportClients } from './client.dto';
import { addDays } from 'date-fns/addDays';
import { format } from 'date-fns/format';
import { calculateInvoiceRemainingUsd } from 'src/common/remaining-calculator';
import { endOfDayUtc } from 'src/common/date-utils';
import { Block, Client } from 'src/generated/prisma/client';
import { InvoiceStatus } from 'src/generated/prisma/enums';

@Injectable()
export class ClientsService {
  constructor(private readonly prismaService: PrismaService) {}

  async getClients(): Promise<Client[]> {
    return await this.prismaService.client.findMany({
      where: { active: true },
      include: { block: true },
      orderBy: { id: 'asc' },
    });
  }

  /**
   * Construye las filas del reporte de clientes con los mismos filtros para
   * PDF y Excel: zona, bloque, tipo de producto, estados de factura y fecha
   * hasta. El filtro de deuda se aplica sobre el saldo real resultante.
   */
  private async buildClientsReport(
    filters: DTOReportClients,
    options: { activeOnly?: boolean } = {},
  ) {
    const clientWhere: any = {};

    if (options.activeOnly) {
      clientWhere.active = true;
    }

    if (filters.zone) {
      clientWhere.zone = { equals: filters.zone, mode: 'insensitive' };
    }

    if (filters.blockId && filters.blockId != 0) {
      clientWhere.blockId = filters.blockId;
    }

    const selectedInvoiceStatuses = filters.invoiceStatuses ?? [];
    const hasExplicitInvoiceStatuses = selectedInvoiceStatuses.length > 0;
    const invoiceStatuses: InvoiceStatus[] = hasExplicitInvoiceStatuses
      ? selectedInvoiceStatuses
      : ['Creada', 'Pendiente', 'Vencida'];

    const invoiceWhere: any = {
      deleted: false,
      status: { in: invoiceStatuses },
      client: clientWhere,
      invoiceItems: {
        every: {
          product: {
            type: {
              contains: filters.type,
              mode: 'insensitive',
            },
          },
        },
      },
    };

    if (filters.endDate) {
      invoiceWhere.dispatchDate = { lte: endOfDayUtc(filters.endDate) };
    }

    const [clients, invoices] = await Promise.all([
      this.prismaService.client.findMany({
        where: clientWhere,
        include: { block: true },
        orderBy: { blockId: 'asc' },
      }),
      this.prismaService.invoice.findMany({
        where: invoiceWhere,
        orderBy: [{ dispatchDate: 'desc' }, { id: 'desc' }],
        select: {
          clientId: true,
          controlNumber: true,
          dispatchDate: true,
          totalAmount: true,
          InvoicePayment: {
            where: { payment: { deleted: false } },
            select: {
              amount: true,
            },
          },
        },
      }),
    ]);

    const totalMap = new Map<
      number,
      {
        totalAmount: number;
        remaining: number;
        controlNumbers: string[];
        lastDispatchDate: Date | null;
      }
    >();
    invoices.forEach((item) => {
      const previous = totalMap.get(item.clientId) || {
        totalAmount: 0,
        remaining: 0,
        controlNumbers: [],
        lastDispatchDate: null,
      };
      previous.totalAmount += Number(item.totalAmount);
      previous.remaining += calculateInvoiceRemainingUsd(
        item.totalAmount,
        item.InvoicePayment,
      );
      if (item.controlNumber) {
        previous.controlNumbers.push(item.controlNumber);
      }
      if (
        item.dispatchDate &&
        (!previous.lastDispatchDate ||
          item.dispatchDate > previous.lastDispatchDate)
      ) {
        previous.lastDispatchDate = item.dispatchDate;
      }
      totalMap.set(item.clientId, previous);
    });

    let clientsReports = clients.map((c) => {
      const totals = totalMap.get(c.id);
      const totalInvoices = totals ? totals.totalAmount : 0;
      const debt = totals ? totals.remaining : 0;
      const totalPaid = totalInvoices - debt;

      return {
        ...c,
        totalInvoices,
        totalPaid,
        debt,
        invoiceControlNumbers: totals ? totals.controlNumbers.join(', ') : '',
        lastInvoiceDispatchDate: totals ? totals.lastDispatchDate : null,
      };
    });

    if (hasExplicitInvoiceStatuses) {
      clientsReports = clientsReports.filter((c) => totalMap.has(c.id));
    }

    if (filters.status === 'clean') {
      clientsReports = clientsReports.filter((c) => c.debt <= 0);
    }

    if (filters.status === 'pending') {
      clientsReports = clientsReports.filter((c) => c.debt > 0);
    }

    clientsReports.sort((a, b) => {
      if (filters.orderBy) {
        const dir = filters.orderDirection === 'desc' ? -1 : 1;
        let comparison = 0;

        switch (filters.orderBy) {
          case 'name':
            comparison = a.name.localeCompare(b.name);
            break;
          case 'address':
            comparison = a.address.localeCompare(b.address);
            break;
          case 'block':
            comparison = (a.block?.name || '').localeCompare(
              b.block?.name || '',
            );
            break;
          case 'debt':
            comparison = a.debt - b.debt;
            break;
          case 'totalPaid':
            comparison = a.totalPaid - b.totalPaid;
            break;
          case 'totalInvoices':
            comparison = a.totalInvoices - b.totalInvoices;
            break;
          case 'dispatchDate':
            comparison =
              (a.lastInvoiceDispatchDate?.getTime() || 0) -
              (b.lastInvoiceDispatchDate?.getTime() || 0);
            break;
          default:
            comparison = 0;
        }

        if (comparison !== 0) return comparison * dir;
      }

      return (
        a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }) ||
        a.address.localeCompare(b.address, 'es')
      );
    });

    return clientsReports;
  }

  async getClientExcel(filters?: DTOReportClients): Promise<Buffer> {
    const reportFilters =
      filters ?? ({ type: '', status: 'all' } as DTOReportClients);
    const clients = await this.buildClientsReport(reportFilters, {
      activeOnly: true,
    });

    const ExcelJS: any = (await import('exceljs')).default;
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Clientes');

    // Cabecera
    worksheet.addRow([
      'ID',
      'Nombre',
      'RIF',
      'Dirección',
      'Dirección Secundaria',
      'Teléfono',
      'Zona',
      'Bloque',
      'Activo',
      'Facturas',
      'Fecha despacho',
      'Total',
      'Pagado',
      'Debe',
    ]);

    // Datos
    clients.forEach((cli) => {
      worksheet.addRow([
        cli.id,
        cli.name,
        cli.rif,
        cli.address,
        cli.addressSecondary || '',
        cli.phone,
        cli.zone,
        cli.block ? cli.block.name : '',
        cli.active ? 'Sí' : 'No',
        cli.invoiceControlNumbers,
        cli.lastInvoiceDispatchDate
          ? format(cli.lastInvoiceDispatchDate, 'dd/MM/yyyy')
          : '',
        cli.totalInvoices,
        cli.totalPaid,
        cli.debt,
      ]);
    });

    // Ajustar ancho de columnas automáticamente
    worksheet.columns.forEach((column) => {
      let maxLength = 10;
      column.eachCell({ includeEmpty: true }, (cell) => {
        maxLength = Math.max(
          maxLength,
          cell.value ? cell.value.toString().length : 0,
        );
      });
      column.width = maxLength + 2;
    });

    const arrayBuffer = await workbook.xlsx.writeBuffer();
    const buffer = Buffer.from(arrayBuffer);
    return Buffer.from(buffer);
  }

  async formatNumberClients() {
    const clients = await this.getClients();
    const parseClients = clients.map((cli) => {
      const parseNumber =
        cli.phone.slice(0, 1) === '0' ? cli.phone : `0${cli.phone}`;
      return {
        ...cli,
        phone: parseNumber,
      };
    });

    parseClients.map(async (cli) => {
      await this.updateClients(cli.id, cli);
    });

    return 'Clientes formateados';
  }

  async createBlocks(newBlock: DTOBlocks): Promise<DTOBaseResponse> {
    try {
      const findBlock = await this.prismaService.block.findFirst({
        where: { name: { equals: newBlock.name, mode: 'insensitive' } },
      });

      if (findBlock) {
        badResponse.message = 'Ya existe un bloque con este nombre';
        return badResponse;
      }

      await this.prismaService.block.create({
        data: {
          name: newBlock.name,
          address: newBlock.address,
        },
      });

      baseResponse.message = 'Bloque agregado correctamente.';
      return baseResponse;
    } catch (err) {
      await this.prismaService.errorMessages.create({
        data: { message: (err as any).message, from: 'ClientService' },
      });
      badResponse.message = (err as any).message;
      return badResponse;
    }
  }

  async updateBlocks(
    id: number,
    newBlock: DTOBlocks,
  ): Promise<DTOBaseResponse> {
    try {
      await this.prismaService.block.update({
        where: { id },
        data: {
          name: newBlock.name,
          address: newBlock.address,
        },
      });

      baseResponse.message = 'Bloque actualizado correctamente.';
      return baseResponse;
    } catch (err) {
      await this.prismaService.errorMessages.create({
        data: { message: (err as any).message, from: 'ClientService' },
      });
      badResponse.message = (err as any).message;
      return badResponse;
    }
  }

  async deleteBlocks(id: number): Promise<DTOBaseResponse> {
    try {
      const findClientInBlocks = await this.prismaService.client.findFirst({
        where: { blockId: id },
      });

      if (findClientInBlocks) {
        badResponse.message = 'Existen clientes registrados en este bloque';
        return badResponse;
      }

      await this.prismaService.block.delete({
        where: { id },
      });

      baseResponse.message = 'Bloque eliminado correctamente.';
      return baseResponse;
    } catch (err) {
      await this.prismaService.errorMessages.create({
        data: { message: (err as any).message, from: 'ClientService' },
      });
      badResponse.message = (err as any).message;
      return badResponse;
    }
  }

  async getBlocks(): Promise<Block[]> {
    return await this.prismaService.block.findMany({
      orderBy: { id: 'asc' },
    });
  }

  async createClients(newClient: DTOClients): Promise<DTOBaseResponse> {
    try {
      await this.prismaService.client.create({
        data: {
          name: newClient.name,
          rif: newClient.rif,
          address: newClient.address,
          addressSecondary: newClient.addressSecondary,
          phone: newClient.phone ? newClient.phone : '',
          zone: newClient.zone,
          blockId: newClient.blockId,
          active: true,
        },
      });

      baseResponse.message = 'Cliente agregado exitosamente.';
      return baseResponse;
    } catch (err) {
      await this.prismaService.errorMessages.create({
        data: { message: (err as any).message, from: 'ClientService' },
      });
      badResponse.message = (err as any).message;
      return badResponse;
    }
  }

  async updateClients(
    id: number,
    client: DTOClients,
  ): Promise<DTOBaseResponse> {
    try {
      await this.prismaService.client.update({
        where: { id },
        data: {
          name: client.name,
          rif: client.rif,
          address: client.address,
          addressSecondary: client.addressSecondary,
          phone: client.phone,
          zone: client.zone,
          blockId: client.blockId,
        },
      });

      baseResponse.message = 'Cliente actualizado exitosamente.';
      return baseResponse;
    } catch (err) {
      badResponse.message = (err as any).message;
      return badResponse;
    }
  }

  async deleteClients(id: number): Promise<DTOBaseResponse> {
    try {
      // 1. Eliminar ClientReminderHistory
      await this.prismaService.clientReminderHistory.deleteMany({
        where: { clientId: id },
      });

      // 2. Eliminar ClientReminder
      await this.prismaService.clientReminder.deleteMany({
        where: { clientId: id },
      });

      // 3. Eliminar Notification
      await this.prismaService.notification.deleteMany({
        where: { clientId: id },
      });

      // 4. Eliminar facturas relacionadas y sus dependencias
      const invoices = await this.prismaService.invoice.findMany({
        where: { clientId: id },
        select: { id: true },
      });

      for (const invoice of invoices) {
        // 4.1 Eliminar InvoicePayment
        await this.prismaService.invoicePayment.deleteMany({
          where: { invoiceId: invoice.id },
        });
        // 4.2 Eliminar InvoiceProduct
        await this.prismaService.invoiceProduct.deleteMany({
          where: { invoiceId: invoice.id },
        });
      }

      // 4.3 Eliminar Invoice
      await this.prismaService.invoice.deleteMany({
        where: { clientId: id },
      });

      // 5. Finalmente, eliminar el cliente
      await this.prismaService.client.delete({
        where: { id },
      });

      baseResponse.message =
        'Cliente y datos relacionados eliminados exitosamente.';
      return baseResponse;
    } catch (err) {
      await this.prismaService.errorMessages.create({
        data: { message: (err as any).message, from: 'ClientService' },
      });
      badResponse.message = (err as any).message;
      return badResponse;
    }
  }

  async reportClients(
    client: DTOReportClients,
  ): Promise<Buffer | DTOBaseResponse> {
    try {
      const clientsReports = await this.buildClientsReport(client);

      const PDFDocument = (await import('pdfkit')).default;
      const filePDF = await new Promise<Buffer>((resolve, reject) => {
        const doc = new PDFDocument({ margin: 10, size: 'A4' });
        const buffer: Uint8Array[] = [];

        doc.on('data', (chunk) => buffer.push(chunk));
        doc.on('end', () => resolve(Buffer.concat(buffer)));
        doc.on('error', reject);
        // doc.pipe(fs.createWriteStream('ReporteClientes.pdf'));
        // Pipe is not required when only buffering the output

        const columns = [
          { header: 'Nombre', width: 90 },
          { header: 'Dirección', width: 95 },
          // { header: 'Rif', width: 60 },
          { header: 'Teléfono', width: 50 },
          // { header: 'Zona', width: 55 },
          { header: 'Bloque', width: 42 },
          { header: 'Facturas', width: 110 },
          { header: 'Fecha despacho', width: 53 },
          { header: 'Total', width: 44 },
          { header: 'Pagado', width: 44 },
          { header: 'Debe', width: 44 },
        ];

        const pageWidth =
          doc.page.width - doc.page.margins.left - doc.page.margins.right;
        const tableWidth = columns.reduce((sum, col) => sum + col.width, 0);
        const startX = doc.page.margins.left + (pageWidth - tableWidth) / 2;
        const rowHeight = 25;
        const maxY = doc.page.height - doc.page.margins.bottom - rowHeight;

        function drawCellBorder(
          x: number,
          y: number,
          width: number,
          height: number,
        ) {
          doc.lineWidth(0.5).rect(x, y, width, height).stroke();
        }

        function drawHeaders(y: number) {
          let x = startX;
          doc.font('Helvetica-Bold').fontSize(8);
          for (const col of columns) {
            doc.text(col.header, x + 2, y + 5, {
              width: col.width,
              align: 'center',
            });
            drawCellBorder(x, y, col.width, rowHeight);
            x += col.width;
          }
        }

        function getRow(cli: (typeof clientsReports)[number]): string[] {
          return [
            cli.name,
            cli.address,
            // cli.rif,
            cli.phone,
            // cli.zone,
            cli.block ? cli.block.name : 'N/A',
            cli.invoiceControlNumbers,
            cli.lastInvoiceDispatchDate
              ? cli.lastInvoiceDispatchDate.toISOString().slice(0, 10)
              : '',
            `${formatNumberWithDots(cli.totalInvoices)} $`,
            `${formatNumberWithDots(cli.totalPaid)} $`,
            `${formatNumberWithDots(cli.debt)} $`,
          ];
        }

        function measureRowHeight(row: string[]): number {
          doc.font('Helvetica').fontSize(8);
          const contentHeight = Math.max(
            ...row.map((value, i) =>
              doc.heightOfString(value, {
                width: columns[i].width - 4,
                align: 'center',
              }),
            ),
          );
          return Math.max(rowHeight, contentHeight + 8);
        }

        function drawRow(row: string[], y: number, height: number) {
          let x = startX;
          doc.font('Helvetica').fontSize(8).fillColor('black');
          for (let i = 0; i < columns.length; i++) {
            doc.text(row[i], x + 2, y + 4, {
              width: columns[i].width - 4,
              align: 'center',
            });
            drawCellBorder(x, y, columns[i].width, height);
            x += columns[i].width;
          }
        }

        // Comienza el documento
        doc
          .font('Helvetica-Bold')
          .fontSize(12)
          .text(`Lista de clientes - Producto: ${client.type}`, 10, 20, {
            align: 'left',
          });
        let startY = doc.y + 10;
        drawHeaders(startY);
        startY += rowHeight;
        for (const cli of clientsReports) {
          const row = getRow(cli);
          const currentRowHeight = measureRowHeight(row);
          if (startY + currentRowHeight > maxY) {
            doc.addPage();
            startY = 20;
            drawHeaders(startY);
            startY += rowHeight;
          }
          drawRow(row, startY, currentRowHeight);
          startY += currentRowHeight;
        }

        doc.end();
      });

      return filePDF as Buffer;
    } catch (err) {
      await this.prismaService.errorMessages.create({
        data: { message: (err as any).message, from: 'ClientService' },
      });
      badResponse.message = (err as any).message;
      return badResponse;
    }
  }

  async generateInactivityNotifications() {
    try {
      const clients = await this.prismaService.client.findMany({
        include: {
          invoices: {
            // Una factura soft-deleted no debe contar como "ultima factura":
            // de lo contrario el cliente nunca vuelve a recibir la alerta.
            where: { deleted: false },
            orderBy: { dueDate: 'desc' },
            take: 1, // traer solo la última factura por cliente
          },
        },
      });

      const now = new Date();

      for (const client of clients) {
        const lastInvoice = client.invoices && client.invoices[0];
        if (!lastInvoice) continue;

        const threshold = addDays(new Date(lastInvoice.dueDate), 7);
        if (threshold > now) continue; // todavía no cumple la semana desde el vencimiento

        // Evitar duplicados: si ya existe una notificación de tipo 'inactivity'
        // generada desde la última factura, saltar
        const exists = await this.prismaService.notification.findFirst({
          where: {
            clientId: client.id,
            type: 'inactivity',
            createdAt: { gte: lastInvoice.dueDate }, // creada desde la última factura
          },
        });
        if (exists) continue;

        const message = `Cliente sin pedidos desde la fecha de vencimiento ${format(
          new Date(lastInvoice.dueDate),
          'dd/MM/yyyy',
        )}`;

        await this.prismaService.notification.create({
          data: {
            clientId: client.id,
            type: 'inactivity',
            message,
            seen: false,
          },
        });
      }
    } catch (error) {
      await this.prismaService.errorMessages.create({
        data: {
          message: (error as any).message,
          from: 'ClientService - InactivityNotifications',
        },
      });
      console.error('Error generating inactivity notifications:', error);
    }
  }
}

export const formatNumberWithDots = (number: number | string): string => {
  const parsed = typeof number === 'string' ? parseFloat(number) : number;

  return new Intl.NumberFormat('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(parsed);
};
