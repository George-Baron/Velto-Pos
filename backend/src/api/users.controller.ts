import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard, RequirePermission } from '../auth/guards';
import { DbService } from '../db/db.service';
import { UsersService } from '../users/users.service';

/** Administrator tools. Only a '*' (Company Administrator) holder counts as an administrator for role changes. */
@Controller('users')
@UseGuards(AuthGuard)
export class UsersController {
  constructor(private db: DbService, private u: UsersService) {}
  private run<T>(r: any, fn: (c: any) => Promise<T>) { return this.db.withTenant(r.user, fn); }
  private admin = (r: any) => r.user.perms.includes('*');

  @Get() @RequirePermission('users.manage') list(@Req() r: any) { return this.run(r, c => this.u.list(c)); }
  @Get('roles') @RequirePermission('users.manage') roles(@Req() r: any) { return this.run(r, c => this.u.roles(c)); }
  @Get('logins') @RequirePermission('users.manage') logins(@Req() r: any) { return this.run(r, c => this.u.logins(c)); }
  @Get(':id/logins') @RequirePermission('users.manage') userLogins(@Req() r: any, @Param('id') id: string) { return this.run(r, c => this.u.logins(c, id)); }
  @Post() @RequirePermission('users.manage') create(@Req() r: any, @Body() b: any) { return this.run(r, c => this.u.create(c, r.user.userId, this.admin(r), b)); }
  @Post(':id/roles') @RequirePermission('users.manage') roleSet(@Req() r: any, @Param('id') id: string, @Body() b: any) { return this.run(r, c => this.u.setRoles(c, r.user.userId, this.admin(r), id, b?.roles)); }
  @Post(':id/status') @RequirePermission('users.manage') status(@Req() r: any, @Param('id') id: string, @Body() b: any) { return this.run(r, c => this.u.setStatus(c, r.user.userId, id, b?.status)); }
  @Post(':id/reset-password') @RequirePermission('users.manage') reset(@Req() r: any, @Param('id') id: string, @Body() b: any) { return this.run(r, c => this.u.resetPassword(c, r.user.userId, this.admin(r), id, b?.password)); }
  @Post(':id/disable-mfa') @RequirePermission('users.manage') mfaOff(@Req() r: any, @Param('id') id: string) { return this.run(r, c => this.u.mfaDisable(c, r.user.userId, id)); }
}

/** Things any signed-in user may do to their own account. */
@Controller('account')
@UseGuards(AuthGuard)
export class AccountController {
  constructor(private db: DbService, private u: UsersService) {}
  @Post('change-password') change(@Req() r: any, @Body() b: any) { return this.db.withTenant(r.user, c => this.u.changePassword(c, r.user.userId, b?.currentPassword, b?.newPassword)); }
  @Post('mfa/setup') setup(@Req() r: any) { return this.db.withTenant(r.user, c => this.u.mfaSetup(c, r.user.userId)); }
  @Post('mfa/confirm') confirm(@Req() r: any, @Body() b: any) { return this.db.withTenant(r.user, c => this.u.mfaConfirm(c, r.user.userId, b?.code)); }
}
