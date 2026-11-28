import { Body, Controller, ForbiddenException, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { AuthGuard, RequirePermission, hasPermission } from '../auth/guards';
import { DbService } from '../db/db.service';
import { CatalogService, entityPerm } from '../inventory/catalog.service';
import { InventoryOpsService } from '../inventory/inventory-ops.service';

function need(r: any, perm: string) {
  if (!hasPermission(r.user.perms, perm)) throw new ForbiddenException(`Missing permission ${perm}`);
}

/** Generic CRUD for: units, categories, products, branches, warehouses, suppliers, customers. */
@Controller('core')
@UseGuards(AuthGuard)
export class CoreController {
  constructor(private db: DbService, private cat: CatalogService) {}

  @Get(':entity')
  list(@Req() r: any, @Param('entity') e: string, @Query() q: any) {
    need(r, entityPerm(e, 'view'));
    return this.db.withTenant(r.user, c => this.cat.list(c, e, q));
  }
  @Get(':entity/:id')
  get(@Req() r: any, @Param('entity') e: string, @Param('id') id: string) {
    need(r, entityPerm(e, 'view'));
    return this.db.withTenant(r.user, c => this.cat.get(c, e, id));
  }
  @Post(':entity')
  create(@Req() r: any, @Param('entity') e: string, @Body() b: any) {
    need(r, entityPerm(e, 'create'));
    return this.db.withTenant(r.user, c => this.cat.create(c, r.user.userId, e, b));
  }
  @Patch(':entity/:id')
  update(@Req() r: any, @Param('entity') e: string, @Param('id') id: string, @Body() b: any) {
    need(r, entityPerm(e, 'edit'));
    return this.db.withTenant(r.user, c => this.cat.update(c, r.user.userId, e, id, b));
  }
  @Post('products/:id/units')
  productUnit(@Req() r: any, @Param('id') id: string, @Body() b: any) {
    need(r, entityPerm('products', 'edit'));
    return this.db.withTenant(r.user, c => this.cat.setProductUnit(c, r.user.userId, id, b));
  }
}

@Controller('inventory')
@UseGuards(AuthGuard)
export class InventoryOpsController {
  constructor(private db: DbService, private ops: InventoryOpsService) {}

  @Post('transfers') @RequirePermission('inventory.transfer.create')
  transfer(@Req() r: any, @Body() b: any) { return this.db.withTenant(r.user, c => this.ops.transfer(c, r.user.userId, b)); }

  @Post('counts') @RequirePermission('inventory.count.create')
  createCount(@Req() r: any, @Body() b: any) { return this.db.withTenant(r.user, c => this.ops.createCount(c, r.user.userId, b)); }

  @Post('counts/:id/post') @RequirePermission('inventory.count.post')
  postCount(@Req() r: any, @Param('id') id: string) { return this.db.withTenant(r.user, c => this.ops.postCount(c, r.user.userId, id)); }

  @Get('valuation') @RequirePermission('inventory.valuation.view')
  valuation(@Req() r: any, @Query('warehouseId') wh?: string) { return this.db.withTenant(r.user, c => this.ops.valuation(c, wh)); }

  @Get('low-stock') @RequirePermission('inventory.stock.view')
  low(@Req() r: any) { return this.db.withTenant(r.user, c => this.ops.lowStock(c)); }
}
