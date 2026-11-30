import { Module } from '@nestjs/common';
import { DashboardService } from './dashboard.service';
import { DashboardController } from './dashboard.controller';
import { ReconciliationService } from './reconciliation.service';
import { CompanyReconciliationService } from './company-reconciliation.service';
import { InvoicesService } from 'src/invoices/invoices.service';
import { PaymentsService } from 'src/payments/payments.service';
import { ProductsService } from 'src/products/products.service';
import { InventoryModule } from 'src/inventory/inventory.module';
import { ClientsService } from 'src/clients/clients.service';
import { N8nService } from 'src/n8n/n8n.service';

@Module({
  controllers: [DashboardController],
  imports: [InventoryModule],
  providers: [
    DashboardService,
    ReconciliationService,
    CompanyReconciliationService,
    InvoicesService,
    PaymentsService,
    ClientsService,
    ProductsService,
    N8nService,
  ],
})
export class DashboardModule {}
