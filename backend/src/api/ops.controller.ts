import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { AuthGuard, RequirePermission, approvalLimitFor, hasPermission } from '../auth/guards';
import { DbService } from '../db/db.service';
import { FinanceService } from '../finance/finance.service';
import { ManufacturingService } from '../manufacturing/manufacturing.service';
import { SalesService } from '../sales/sales.service';

@Controller('manufacturing')
@UseGuards(AuthGuard)
export class ManufacturingController {
  constructor(private db: DbService, private m: ManufacturingService) {}
  private run<T>(r: any, fn: (c: any) => Promise<T>) { return this.db.withTenant(r.user, fn); }

  @Post('boms') @RequirePermission('manufacturing.bom.create')
  bom(@Req() r: any, @Body() b: any) { return this.run(r, c => this.m.createBom(c, r.user.userId, b)); }
  @Post('boms/:id/activate') @RequirePermission('manufacturing.bom.activate')
  activate(@Req() r: any, @Param('id') id: string) { return this.run(r, c => this.m.activateBom(c, r.user.userId, id)); }

  @Post('orders') @RequirePermission('manufacturing.order.create')
  create(@Req() r: any, @Body() b: any) { return this.run(r, c => this.m.createOrder(c, r.user.userId, b)); }
  @Get('orders/:id') @RequirePermission('manufacturing.report.view')
  get(@Req() r: any, @Param('id') id: string) { return this.run(r, c => this.m.getOrder(c, id)); }
  @Post('orders/:id/release') @RequirePermission('manufacturing.order.release')
  release(@Req() r: any, @Param('id') id: string) { return this.run(r, c => this.m.release(c, r.user.userId, id)); }
  @Post('orders/:id/cancel') @RequirePermission('manufacturing.order.release')
  cancel(@Req() r: any, @Param('id') id: string) { return this.run(r, c => this.m.cancel(c, r.user.userId, id)); }
  @Post('orders/:id/issue') @RequirePermission('manufacturing.order.issue')
  issue(@Req() r: any, @Param('id') id: string, @Body() b: any) { return this.run(r, c => this.m.issueMaterials(c, r.user.userId, id, b)); }
  @Post('orders/:id/complete') @RequirePermission('manufacturing.order.complete')
  complete(@Req() r: any, @Param('id') id: string, @Body() b: any) { return this.run(r, c => this.m.complete(c, r.user.userId, id, b)); }
  @Get('reports/production') @RequirePermission('manufacturing.report.view')
  report(@Req() r: any, @Query('from') from?: string, @Query('to') to?: string) { return this.run(r, c => this.m.productionReport(c, from, to)); }
}

@Controller('sales')
@UseGuards(AuthGuard)
export class SalesController {
  constructor(private db: DbService, private s: SalesService) {}
  private run<T>(r: any, fn: (c: any) => Promise<T>) { return this.db.withTenant(r.user, fn); }

  @Post('shifts/open') @RequirePermission('sales.shift.manage')
  open(@Req() r: any, @Body() b: any) { return this.run(r, c => this.s.openShift(c, r.user.userId, b)); }
  @Post('shifts/:id/close') @RequirePermission('sales.shift.manage')
  close(@Req() r: any, @Param('id') id: string, @Body() b: any) { return this.run(r, c => this.s.closeShift(c, r.user.userId, id, b)); }

  /** Discounts need sales.discount.apply (its approval limit = max discount %). Price overrides need sales.price.override. */
  @Post('quote') @RequirePermission('sales.pos.create')
  quote(@Req() r: any, @Body() b: any) {
    const maxDiscountPct = hasPermission(r.user.perms, 'sales.discount.apply') ? (approvalLimitFor(r.user.grants, 'sales.discount.apply') ?? '100') : '0';
    const allowPriceOverride = hasPermission(r.user.perms, 'sales.price.override');
    return this.run(r, c => this.s.quote(c, b, { allowPriceOverride, maxDiscountPct }));
  }
  @Post() @RequirePermission('sales.pos.create')
  sale(@Req() r: any, @Body() b: any) {
    const maxDiscountPct = hasPermission(r.user.perms, 'sales.discount.apply') ? (approvalLimitFor(r.user.grants, 'sales.discount.apply') ?? '100') : '0';
    const allowPriceOverride = hasPermission(r.user.perms, 'sales.price.override');
    return this.run(r, c => this.s.createSale(c, r.user.userId, b, { allowPriceOverride, maxDiscountPct }));
  }
  @Post(':id/refund') @RequirePermission('sales.refund.create')
  refund(@Req() r: any, @Param('id') id: string, @Body() b: any) { return this.run(r, c => this.s.refund(c, r.user.userId, id, b)); }
  @Post('receipts') @RequirePermission('sales.receipt.create')
  receipt(@Req() r: any, @Body() b: any) { return this.run(r, c => this.s.receipt(c, r.user.userId, b)); }
  @Get('customers/:id/balance') @RequirePermission('sales.report.view')
  balance(@Req() r: any, @Param('id') id: string) { return this.run(r, c => this.s.customerBalance(c, id)); }
  @Get('reports/by-product') @RequirePermission('sales.report.view')
  byProduct(@Req() r: any, @Query('from') from?: string, @Query('to') to?: string) { return this.run(r, c => this.s.salesByProduct(c, from, to)); }
}

@Controller('reports')
@UseGuards(AuthGuard)
export class FinanceController {
  constructor(private db: DbService, private f: FinanceService) {}
  @Get('trial-balance') @RequirePermission('reports.finance.view')
  tb(@Req() r: any, @Query('asOf') asOf?: string) { return this.db.withTenant(r.user, c => this.f.trialBalance(c, asOf)); }
  @Get('profit-loss') @RequirePermission('reports.finance.view')
  pl(@Req() r: any, @Query('from') from?: string, @Query('to') to?: string) { return this.db.withTenant(r.user, c => this.f.profitAndLoss(c, from, to)); }
  @Get('balance-sheet') @RequirePermission('reports.finance.view')
  bs(@Req() r: any, @Query('asOf') asOf?: string) { return this.db.withTenant(r.user, c => this.f.balanceSheet(c, asOf)); }
}
