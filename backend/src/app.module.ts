import { Body, Controller, Get, Module, Post, Req, UseGuards, Param } from '@nestjs/common';
import { DbService } from './db/db.service';
import { AuthService } from './auth/auth.service';
import { AuthGuard, RequirePermission } from './auth/guards';
import { InventoryService, MovementInput } from './inventory/inventory.service';
import { AccountingService, JournalInput } from './accounting/accounting.service';
import { AuditService } from './common/audit.service';
import { CatalogService } from './inventory/catalog.service';
import { InventoryOpsService } from './inventory/inventory-ops.service';
import { CoreController, InventoryOpsController } from './api/core.controller';
import { ProcurementService } from './procurement/procurement.service';
import { SettingsService } from './procurement/settings.service';
import { ProcurementController, AdminController } from './api/procurement.controller';
import { ManufacturingService } from './manufacturing/manufacturing.service';
import { SalesService } from './sales/sales.service';
import { FinanceService } from './finance/finance.service';
import { ManufacturingController, SalesController, FinanceController } from './api/ops.controller';
import { RestaurantService } from './restaurant/restaurant.service';
import { RestaurantController } from './api/restaurant.controller';
import { UsersService } from './users/users.service';
import { UsersController, AccountController } from './api/users.controller';
import { TreasuryService } from './treasury/treasury.service';
import { TreasuryController } from './api/treasury.controller';

@Controller('health')
class HealthController {
  constructor(private db: DbService) {}
  @Get() async check() { await this.db.pool.query('SELECT 1'); return { status: 'ok', time: new Date().toISOString() }; }
}

/** The signed-in user, their company and what they may do. The screens use this to hide what they cannot use; the server still enforces everything. */
@Controller('me')
@UseGuards(AuthGuard)
class MeController {
  constructor(private db: DbService) {}
  @Get() async me(@Req() r: any) {
    return this.db.withTenant(r.user, async c => {
      const co = (await c.query('SELECT name, base_currency FROM companies WHERE id=app.current_company()')).rows[0];
      const u = (await c.query('SELECT full_name, email, must_change_password, mfa_enabled FROM users WHERE id=$1', [r.user.userId])).rows[0];
      return { userId: r.user.userId, name: u.full_name, email: u.email, company: co.name, currency: co.base_currency, perms: r.user.perms, mustChangePassword: u.must_change_password, mfaEnabled: u.mfa_enabled };
    });
  }
}

@Controller('auth')
class AuthController {
  constructor(private a: AuthService) {}
  @Post('register-company') register(@Body() b: any) { return this.a.registerCompany(b); }
  @Post('login') login(@Body() b: any, @Req() req: any) { return this.a.login(b?.company, b?.email, b?.password, { code: b?.code, ip: req.ip, ua: req.headers['user-agent'] }); }
}

@Controller('inventory')
@UseGuards(AuthGuard)
class InventoryController {
  constructor(private db: DbService, private inv: InventoryService) {}
  @Post('movements') @RequirePermission('inventory.stock.adjust')
  move(@Req() r: any, @Body() b: MovementInput) {
    return this.db.withTenant(r.user, c => this.inv.postMovement(c, { ...b, userId: r.user.userId }));
  }
}

@Controller('accounting')
@UseGuards(AuthGuard)
class AccountingController {
  constructor(private db: DbService, private acc: AccountingService) {}
  @Post('journals') @RequirePermission('accounting.journal.post')
  post(@Req() r: any, @Body() b: JournalInput) {
    return this.db.withTenant(r.user, c => this.acc.createAndPost(c, { ...b, userId: r.user.userId }));
  }
  @Post('journals/:id/reverse') @RequirePermission('accounting.journal.reverse')
  reverse(@Req() r: any, @Param('id') id: string, @Body() b: { entryDate: string; idempotencyKey: string }) {
    return this.db.withTenant(r.user, c => this.acc.reverse(c, id, b.entryDate, b.idempotencyKey, r.user.userId));
  }
}

@Module({
  controllers: [HealthController, MeController, AuthController, InventoryController, AccountingController, CoreController, InventoryOpsController, ProcurementController, AdminController, ManufacturingController, SalesController, FinanceController, RestaurantController, UsersController, AccountController, TreasuryController],
  providers: [DbService, AuthService, AuthGuard, InventoryService, AccountingService, AuditService, CatalogService, InventoryOpsService, ProcurementService, SettingsService, ManufacturingService, SalesService, FinanceService, RestaurantService, UsersService, TreasuryService],
})
export class AppModule {}
