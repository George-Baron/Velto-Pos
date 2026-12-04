import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { AuthGuard, RequirePermission, approvalLimitFor } from '../auth/guards';
import { DbService } from '../db/db.service';
import { TreasuryService } from '../treasury/treasury.service';

@Controller('treasury')
@UseGuards(AuthGuard)
export class TreasuryController {
  constructor(private db: DbService, private t: TreasuryService) {}
  private run<T>(r: any, fn: (c: any) => Promise<T>) { return this.db.withTenant(r.user, fn); }

  @Post('expense-categories') @RequirePermission('expenses.manage') cat(@Req() r: any, @Body() b: any) { return this.run(r, c => this.t.createCategory(c, r.user.userId, b)); }
  @Get('expense-categories') @RequirePermission('expenses.view') cats(@Req() r: any) { return this.run(r, c => this.t.listCategories(c)); }
  @Post('expenses') @RequirePermission('expenses.submit') submit(@Req() r: any, @Body() b: any) { return this.run(r, c => this.t.submitExpense(c, r.user.userId, b)); }
  @Get('expenses') @RequirePermission('expenses.view') list(@Req() r: any, @Query() q: any) { return this.run(r, c => this.t.listExpenses(c, q)); }
  @Post('expenses/:id/decision') @RequirePermission('expenses.approve')
  decide(@Req() r: any, @Param('id') id: string, @Body() b: any) { return this.run(r, c => this.t.decideExpense(c, r.user.userId, id, b, approvalLimitFor(r.user.grants, 'expenses.approve'))); }

  @Post('budgets') @RequirePermission('budgets.manage') budget(@Req() r: any, @Body() b: any) { return this.run(r, c => this.t.createBudget(c, r.user.userId, b)); }
  @Get('budgets') @RequirePermission('budgets.view') budgets(@Req() r: any) { return this.run(r, c => this.t.listBudgets(c)); }
  @Get('budgets/:id/report') @RequirePermission('budgets.view') budgetReport(@Req() r: any, @Param('id') id: string) { return this.run(r, c => this.t.budgetReport(c, id)); }

  @Post('bank/import') @RequirePermission('bank.import') imp(@Req() r: any, @Body() b: any) { return this.run(r, c => this.t.importBank(c, r.user.userId, b)); }
  @Post('bank/auto-match') @RequirePermission('bank.reconcile') auto(@Req() r: any, @Body() b: any) { return this.run(r, c => this.t.autoMatch(c, r.user.userId, b)); }
  @Post('bank/match') @RequirePermission('bank.reconcile') match(@Req() r: any, @Body() b: any) { return this.run(r, c => this.t.manualMatch(c, r.user.userId, b)); }
  @Get('bank/reconciliation') @RequirePermission('bank.reconcile') rec(@Req() r: any, @Query('account') a?: string) { return this.run(r, c => this.t.reconciliation(c, a)); }

  @Get('reports/cash-flow') @RequirePermission('reports.finance.view') cash(@Req() r: any, @Query('from') f?: string, @Query('to') t?: string) { return this.run(r, c => this.t.cashFlow(c, f, t)); }
  @Get('customers/:id/statement') @RequirePermission('sales.report.view') stmt(@Req() r: any, @Param('id') id: string) { return this.run(r, c => this.t.customerStatement(c, id)); }
}
