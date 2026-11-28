import { BadRequestException } from '@nestjs/common';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function uuid(v: unknown, name: string): string {
  if (typeof v !== 'string' || !UUID.test(v)) throw new BadRequestException(`${name} must be a valid id`);
  return v;
}
/** Unsigned decimal as text (up to 6 places). Never a float: money/qty travel as strings. */
export function decimal(v: unknown, name: string, opt: { positive?: boolean } = {}): string {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v : '';
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new BadRequestException(`${name} must be a number with up to 6 decimal places`);
  if (opt.positive && !(Number(s) > 0)) throw new BadRequestException(`${name} must be greater than zero`);
  return s;
}
