import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { AuthGuard, RequirePermission, approvalLimitFor, hasPermission } from '../auth/guards';
import { DbService } from '../db/db.service';
import { RestaurantService } from '../restaurant/restaurant.service';

@Controller('restaurant')
@UseGuards(AuthGuard)
export class RestaurantController {
  constructor(private db: DbService, private s: RestaurantService) {}
  private run<T>(r: any, fn: (c: any) => Promise<T>) { return this.db.withTenant(r.user, fn); }

  @Post('tables') @RequirePermission('restaurant.table.manage')
  table(@Req() r: any, @Body() b: any) { return this.run(r, c => this.s.createTable(c, r.user.userId, b)); }
  @Get('tables') @RequirePermission('restaurant.order.view')
  tables(@Req() r: any) { return this.run(r, c => this.s.listTables(c)); }
  @Post('reservations') @RequirePermission('restaurant.reservation.manage')
  reserve(@Req() r: any, @Body() b: any) { return this.run(r, c => this.s.createReservation(c, r.user.userId, b)); }
  @Post('reservations/:id/cancel') @RequirePermission('restaurant.reservation.manage')
  unreserve(@Req() r: any, @Param('id') id: string) { return this.run(r, c => this.s.cancelReservation(c, r.user.userId, id)); }

  @Post('menu-items') @RequirePermission('restaurant.menu.edit')
  menuItem(@Req() r: any, @Body() b: any) { return this.run(r, c => this.s.createMenuItem(c, r.user.userId, b)); }
  @Post('menu-items/:id/modifiers') @RequirePermission('restaurant.menu.edit')
  modifier(@Req() r: any, @Param('id') id: string, @Body() b: any) { return this.run(r, c => this.s.addModifier(c, r.user.userId, id, b)); }
  @Get('menu') @RequirePermission('restaurant.order.view')
  menu(@Req() r: any) { return this.run(r, c => this.s.listMenu(c)); }

  @Post('orders') @RequirePermission('restaurant.order.create')
  place(@Req() r: any, @Body() b: any) { return this.run(r, c => this.s.placeOrder(c, r.user.userId, b)); }
  @Get('orders') @RequirePermission('restaurant.order.view')
  orders(@Req() r: any, @Query('status') status?: string) { return this.run(r, c => this.s.listOrders(c, status)); }
  @Get('orders/:id/quote') @RequirePermission('restaurant.order.view')
  quote(@Req() r: any, @Param('id') id: string, @Query('discountPct') d?: string) {
    const maxDiscountPct = hasPermission(r.user.perms, 'restaurant.discount.apply') ? (approvalLimitFor(r.user.grants, 'restaurant.discount.apply') ?? '100') : '0';
    return this.run(r, c => this.s.quote(c, id, d, { maxDiscountPct }));
  }
  @Get('orders/:id') @RequirePermission('restaurant.order.view')
  order(@Req() r: any, @Param('id') id: string) { return this.run(r, c => this.s.getOrder(c, id)); }
  @Post('orders/:id/lines') @RequirePermission('restaurant.order.create')
  addLines(@Req() r: any, @Param('id') id: string, @Body() b: any) { return this.run(r, c => this.s.addLines(c, r.user.userId, id, b)); }
  @Post('orders/:id/split') @RequirePermission('restaurant.order.create')
  split(@Req() r: any, @Param('id') id: string, @Body() b: any) { return this.run(r, c => this.s.splitOrder(c, r.user.userId, id, b)); }
  @Post('orders/:id/void') @RequirePermission('restaurant.order.cancel')
  voidOrder(@Req() r: any, @Param('id') id: string, @Body() b: any) { return this.run(r, c => this.s.voidOrder(c, r.user.userId, id, b?.reason)); }
  @Post('orders/:id/pay') @RequirePermission('restaurant.order.pay')
  pay(@Req() r: any, @Param('id') id: string, @Body() b: any) {
    const maxDiscountPct = hasPermission(r.user.perms, 'restaurant.discount.apply') ? (approvalLimitFor(r.user.grants, 'restaurant.discount.apply') ?? '100') : '0';
    return this.run(r, c => this.s.pay(c, r.user.userId, id, b, { maxDiscountPct }));
  }

  @Post('lines/:lineId/status') @RequirePermission('restaurant.kitchen.update')
  status(@Req() r: any, @Param('lineId') id: string, @Body() b: any) { return this.run(r, c => this.s.setLineStatus(c, r.user.userId, id, b?.status)); }
  @Post('lines/:lineId/cancel') @RequirePermission('restaurant.order.cancel')
  cancel(@Req() r: any, @Param('lineId') id: string, @Body() b: any) { return this.run(r, c => this.s.cancelLine(c, r.user.userId, id, b?.reason)); }
  @Get('kitchen') @RequirePermission('restaurant.kitchen.view')
  kitchen(@Req() r: any, @Query('station') station?: string) { return this.run(r, c => this.s.kitchen(c, station)); }

  @Post('waste') @RequirePermission('restaurant.waste.record')
  waste(@Req() r: any, @Body() b: any) { return this.run(r, c => this.s.recordWaste(c, r.user.userId, b)); }
  @Get('reports/food-cost') @RequirePermission('restaurant.report.view')
  foodCost(@Req() r: any, @Query('from') from?: string, @Query('to') to?: string) { return this.run(r, c => this.s.foodCostReport(c, from, to)); }
}
