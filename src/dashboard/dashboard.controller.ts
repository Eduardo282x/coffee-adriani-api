import {
  Controller,
  Post,
  Body,
  Res,
  Get,
  Query,
  Param,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { DashboardService } from './dashboard.service';
import { DashboardExcel } from 'src/dto/base.dto';
import { ReconciliationFilterDTO } from './reconciliation.dto';
import { CompanyReconciliationFilterDTO } from './company-reconciliation.dto';
import { FastifyReply } from 'fastify';

@Controller('dashboard')
export class DashboardController {
  constructor(private readonly dashboardService: DashboardService) {}

  @Post()
  async getDashboardData(@Body() dateRange: DashboardExcel) {
    try {
      return await this.dashboardService.getDashboardData(dateRange);
    } catch (error) {
      console.error('Error al obtener los datos del dashboard:', error);
      throw new Error(`Error al obtener los datos del dashboard: ${error}`);
    }
  }

  @Get('/clients-demand')
  async getClientsDemandReport(
    @Query('type') type: string,
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
  ) {
    return await this.dashboardService.getClientsDemandReport({
      startDate,
      endDate,
      type,
    });
  }

  // @Post('/export')
  // async downloadExcel(@Body() filter: DashboardExcel, @Res({ passthrough: true }) res: FastifyReply) {
  //   const buffer = await this.dashboardService.generateInventoryAndInvoicesExcel(filter);
  //   res.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  //   res.header('Content-Disposition', 'attachment; filename=reporte.xlsx');
  //   return buffer;
  // }

  @Post('/export/v2')
  async downloadExcelV2(
    @Body() filter: DashboardExcel,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    const buffer =
      await this.dashboardService.generateInventoryAndInvoicesExcelV2(filter);

    res.header(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.header('Content-Disposition', 'attachment; filename=reporte.xlsx');

    // En Fastify con passthrough: true, simplemente retornamos el buffer
    return buffer;
  }

  @Get('/reconciliation')
  async getReconciliation(
    @Query('type') type = 'Cafe',
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
    @Query('manualBultos') manualBultos?: string,
    @Query('manualMoney') manualMoney?: string,
  ) {
    if (!startDate || !endDate) {
      throw new BadRequestException('startDate y endDate son requeridos.');
    }

    return this.dashboardService.getReconciliation({
      type,
      startDate,
      endDate,
      manualBultos:
        manualBultos !== undefined && manualBultos !== ''
          ? Number(manualBultos)
          : undefined,
      manualMoney:
        manualMoney !== undefined && manualMoney !== ''
          ? Number(manualMoney)
          : undefined,
    });
  }

  @Get('/reconciliation/differences')
  async getReconciliationDifferences(
    @Query('type') type = 'Cafe',
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
    @Query('manualBultos') manualBultos?: string,
    @Query('manualMoney') manualMoney?: string,
    @Query('onlyDifferences') onlyDifferences?: string,
  ) {
    if (!startDate || !endDate) {
      throw new BadRequestException('startDate y endDate son requeridos.');
    }

    return this.dashboardService.getReconciliationTable(
      {
        type,
        startDate,
        endDate,
        manualBultos:
          manualBultos !== undefined && manualBultos !== ''
            ? Number(manualBultos)
            : undefined,
        manualMoney:
          manualMoney !== undefined && manualMoney !== ''
            ? Number(manualMoney)
            : undefined,
      },
      {
        onlyDifferences: onlyDifferences === 'true' || onlyDifferences === '1',
      },
    );
  }

  @Get('/company-reconciliation')
  async getCompanyReconciliation(
    @Query('type') type = 'Cafe',
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
    @Query('openingDate') openingDate?: string,
    @Query('manualBultos') manualBultos?: string,
    @Query('manualMoney') manualMoney?: string,
  ) {
    if (!startDate || !endDate) {
      throw new BadRequestException('startDate y endDate son requeridos.');
    }
    return this.dashboardService.getCompanyReconciliation({
      type,
      startDate,
      endDate,
      openingDate,
      manualBultos:
        manualBultos !== undefined && manualBultos !== ''
          ? Number(manualBultos)
          : undefined,
      manualMoney:
        manualMoney !== undefined && manualMoney !== ''
          ? Number(manualMoney)
          : undefined,
    });
  }

  @Get('/company-reconciliation/data-health')
  async getDataHealth(
    @Query('type') type = 'Cafe',
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
    @Query('openingDate') openingDate?: string,
  ) {
    if (!startDate || !endDate) {
      throw new BadRequestException('startDate y endDate son requeridos.');
    }
    return this.dashboardService.getDataHealth({
      type,
      startDate,
      endDate,
      openingDate,
    });
  }

  /**
   * Igual que el GET anterior, pero acepta body JSON para integraciones que
   * prefieren no construir query strings.
   */
  @Post('/company-reconciliation/data-health')
  async postDataHealth(@Body() filter: CompanyReconciliationFilterDTO) {
    return this.dashboardService.getDataHealth(filter);
  }

  @Post('/reconciliation/export')
  async exportReconciliation(
    @Body() filter: ReconciliationFilterDTO,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    const buffer =
      await this.dashboardService.generateReconciliationExcel(filter);

    res.header(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.header(
      'Content-Disposition',
      `attachment; filename="conciliacion-${filter.type}-${filter.startDate}.xlsx"`,
    );

    return buffer;
  }

  @Get('/snapshots')
  async getSnapshots(
    @Query('type') type?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    return this.dashboardService.getSnapshots(type, startDate, endDate);
  }

  @Get('/snapshots/:id/download')
  async downloadSnapshot(
    @Param('id') id: string,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    const snapshot = await this.dashboardService.getSnapshotById(Number(id));

    if (!snapshot) {
      throw new NotFoundException('Snapshot no encontrado');
    }

    res.header(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.header(
      'Content-Disposition',
      `attachment; filename="${snapshot.fileName}"`,
    );

    return Buffer.from(snapshot.file);
  }

  @Get('/snapshots/execute')
  async generateWeeklySnapshots() {
    return await this.dashboardService.generateWeeklySnapshots();
  }

  /**
   * Regenera el snapshot de una semana concreta. Util para volver a generar
   * semanas que se congelaron antes de la carga del lunes.
   */
  @Post('/snapshots/regenerate')
  async regenerateWeeklySnapshots(
    @Body() body: { startDate?: string; endDate?: string },
  ) {
    if (!body?.startDate || !body?.endDate) {
      throw new BadRequestException('startDate y endDate son requeridos.');
    }
    return await this.dashboardService.generateWeeklySnapshots(
      body.startDate,
      body.endDate,
    );
  }
}
