import { sql } from "drizzle-orm";

import type { getDatabase } from "@/db/client";

export type ConfigRow = {
  rfc: string;
  razonSocial: string;
  regimenFiscal: string | null;
  codigoPostal: string | null;
  serie: string;
  folioActual: number | null;
  pacProveedor: string | null;
  preciosIncluyenIva: boolean;
  tasaIva: string;
  updatedAt: string | null;
};
export type ComprobanteRow = {
  id: string;
  ventaId: string;
  serie: string;
  folio: number;
  uuid: string | null;
  receptorRfc: string;
  receptorNombre: string;
  total: string;
  estado: string;
  error: string | null;
  timbradoAt: string | null;
  createdAt: string;
};
export type FacturacionSqlRow = {
  config: ConfigRow | null;
  comprobantes: ComprobanteRow[];
};

/** Configuración del emisor y últimos 50 comprobantes en UNA sola consulta SQL. */
export async function cargarPantallaFacturacion(
  db: Pick<ReturnType<typeof getDatabase>, "execute">,
  input: { organizacionId: string; sucursalId?: string },
): Promise<FacturacionSqlRow | undefined> {
  const { organizacionId, sucursalId } = input;
  const { rows } = await db.execute<FacturacionSqlRow>(sql`
    select
      (
        select jsonb_build_object(
          'rfc', fc.rfc,
          'razonSocial', fc.razon_social,
          'regimenFiscal', fc.regimen_fiscal,
          'codigoPostal', fc.codigo_postal,
          'serie', fc.serie,
          'folioActual', fc.folio_actual,
          'pacProveedor', fc.pac_proveedor,
          'preciosIncluyenIva', fc.precios_incluyen_iva,
          'tasaIva', fc.tasa_iva::text,
          'updatedAt', to_char(fc.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
        )
        from facturacion_config fc
        where fc.organizacion_id = ${organizacionId} and fc.activo = true
        limit 1
      ) as config,
      coalesce((
        select jsonb_agg(t) from (
          select
            c.id,
            c.venta_id as "ventaId",
            c.serie,
            c.folio,
            c.uuid,
            c.receptor_rfc as "receptorRfc",
            c.receptor_nombre as "receptorNombre",
            c.total::text as total,
            c.estado,
            c.error,
            case when c.timbrado_at is null then null
              else to_char(c.timbrado_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') end as "timbradoAt",
            to_char(c.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "createdAt"
          from comprobantes c
          where c.organizacion_id = ${organizacionId}
            ${sucursalId ? sql`and c.sucursal_id = ${sucursalId}` : sql``}
            and c.activo = true
          order by c.created_at desc
          limit 50
        ) t
      ), '[]'::jsonb) as comprobantes
  `);
  return rows[0];
}
