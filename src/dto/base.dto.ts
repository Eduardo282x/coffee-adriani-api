import { Transform } from 'class-transformer';
import { IsDate, IsOptional, IsString } from 'class-validator';

export class DTOBaseResponse {
  message: string;
  success: boolean;
  data?: any;
}

/**
 * Factories de respuesta.
 *
 * Antes `baseResponse` y `badResponse` eran objetos de modulo mutables: cada
 * request hacia `badResponse.message = ...` sobre el MISMO objeto, asi que una
 * peticion concurrente podia devolver el mensaje (o el `data`) de otra
 * peticion. Usar estas factories elimina esa fuga.
 */
export function createBaseResponse(
  data: any = null,
  message = '',
): DTOBaseResponse {
  return { message, success: true, data };
}

export function createBadResponse(
  message = '',
  data: any = null,
): DTOBaseResponse {
  return { message, success: false, data };
}

/**
 * @deprecated Fuente de fuga de datos entre requests. Usar
 * `createBaseResponse` / `createBadResponse`. Se conserva solo para los modulos
 * que aun no fueron migrados.
 */
export const baseResponse: DTOBaseResponse = createBaseResponse();

/**
 * @deprecated Fuente de fuga de datos entre requests. Usar
 * `createBadResponse`.
 */
export const badResponse: DTOBaseResponse = createBadResponse();

/**
 * `YYYY-MM-DD` se interpreta como dia calendario de negocio, no como
 * medianoche UTC. `new Date('2026-11-02')` produce `2026-11-02T00:00:00Z`,
 * que en Caracas es el 1/11 a las 20:00; los reportes quedaban corridos un
 * dia. El mediodia UTC conserva el mismo dia en la zona de negocio y luego
 * `startOfDayUtc`/`endOfDayUtc` lo normalizan.
 */
function parseDateFilter(value: unknown): Date {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    return new Date(`${value.trim()}T12:00:00.000Z`);
  }
  return new Date(value as string | number | Date);
}

export class DTODateRangeFilter {
  @IsOptional()
  @IsDate()
  @Transform(({ value }) => parseDateFilter(value))
  startDate: Date | string;
  @IsOptional()
  @IsDate()
  @Transform(({ value }) => parseDateFilter(value))
  endDate: Date | string;
}

export class DashboardExcel extends DTODateRangeFilter {
  @IsString()
  type: string;
}
