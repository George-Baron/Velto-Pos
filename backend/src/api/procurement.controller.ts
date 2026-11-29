import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { AccountingService } from '../accounting/accounting.service';
import { AuthGuard, RequirePermission, approvalLimitFor } from '../auth/guards';
import { DbService } from '../db/db.service';
import { ProcurementService } from '../procurement/procurement.service';
import { SettingsService } from '../procurement/settings.service';

@Controller('procurement')
@UseGuards(AuthGuard)
export class ProcurementController {
  constructor(private db: DbService, private p: ProcurementService) {}
  private run<T>(r: any, fn: (c: any) => Promise<T>) { return this.db.withTenant(r.user, fn); }

  @Post('requisitions') @RequirePermission('procurement.requisition.create')
  createPR(@Req() r: any, @Body() b: any) { return this.run(r, c => this.p.createRequisition(c, r.user.userId, b)); }
  @Post('requisitions/:id/submit') @RequirePermission('procurement.requisition.create')
  submitPR(@Req() r: any, @Param('id') id: string) { return this.run(r, c => this.p.submitRequisition(c, r.user.userId, id)); }
  @Post('requisitions/:id/decision') @RequirePermission('procurement.requisition.approve')
  decidePR(@Req() r: any, @Param('id') id: string, @Body() b: any) { return this.run(r, c => this.p.decideRequisition(c, r.user.userId, id, b)); }

  @Post('orders') @RequirePermission('procurement.po.create')
  createPO(@Req() r: any, @Body() b: any) { return this.run(r, c => this.p.createPO(c, r.user.userId, b)); }
  @Get('orders/:id') @RequirePermission('procurement.report.view')
  getPO(@Req() r: any, @Param('id') id: string) { return this.run(r, c => this.p.getOrder(c, id)); }
  @Post('orders/:id/submit') @RequirePermission('procurement.po.create')
  submitPO(@Req() r: any, @Param('id') id: string) { return this.run(r, c => this.p.submitPO(c, r.user.userId, id)); }
  @Post('orders/:id/approve') @RequirePermission('procurement.po.approve')
  approvePO(@Req() r: any, @Param('id') id: string) {
    return this.run(r, c => this.p.approvePO(c, r.user.userId, id, approvalLimitFor(r.user.grants, 'procurement.po.approve')));
  }

  @Post('receipts') @RequirePermission('procurement.grn.create')
  receive(@Req() r: any, @Body() b: any) { return this.run(r, c => this.p.receiveGoods(c, r.user.userId, b)); }

  @Post('invoices') @RequirePermission('procurement.invoice.create')
  invoice(@Req() r: any, @Body() b: any) { return this.run(r, c => this.p.recordInvoice(c, r.user.userId, b)); }
  @Post('invoices/:id/decision') @RequirePermission('procurement.invoice.approve')
  decideInvoice(@Req() r: any, @Param('id') id: string, @Body() b: any) { return this.run(r, c => this.p.decideInvoice(c, r.user.userId, id, b)); }

  @Post('payments') @RequirePermission('procurement.payment.create')
  pay(@Req() r: any, @Body() b: any) {
    return this.run(r, c => this.p.recordPayment(c, r.user.userId, b, approvalLimitFor(r.user.grants, 'procurement.payment.create')));
  }

  @Get('reports/ap') @RequirePermission('procurement.report.view')
  ap(@Req() r: any) { return this.run(r, c => this.p.apBalances(c)); }
  @Get('reports/open-orders') @RequirePermission('procurement.report.view')
  open(@Req() r: any) { return this.run(r, c => this.p.openOrders(c)); }
}

@Controller('admin')
@UseGuards(AuthGuard)
export class AdminController {
  constructor(private db: DbService, private settings: SettingsService, private acc: AccountingService) {}
  @Post('settings') @RequirePermission('admin.settings.edit')
  update(@Req() r: any, @Body() b: any) { return this.db.withTenant(r.user, c => this.settings.update(c, r.user.userId, b)); }
  @Post('seed-default-chart') @RequirePermission('accounting.setup.run')
  seed(@Req() r: any) { return this.db.withTenant(r.user, c => this.acc.seedDefaultChart(c)); }
}
