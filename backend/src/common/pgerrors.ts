import { BadRequestException, ConflictException } from '@nestjs/common';
/** Translate raw Postgres errors from SQL we run directly into clean HTTP errors. */
export function mapPgError(e: any): never {
  if (e?.code === '23505') throw new ConflictException(`Duplicate value: ${e.constraint ?? 'unique field'}`);
  if (e?.code === '23503') throw new BadRequestException('A referenced record does not exist');
  if (e?.code === '23514') throw new BadRequestException(`Value rejected by rule: ${e.constraint ?? e.message}`);
  if (['22P02', '22003', '22007', '22001'].includes(e?.code)) throw new BadRequestException('Invalid value supplied');
  throw e;
}
