import { sql } from "drizzle-orm";

import type { getDatabase } from "@/db/client";

export type CompraRowJson = {
  id: string;
  estado: string;
  fechaCompra: string | null;
  createdAt: string;
  folio: string | null;
  proveedorTexto: string | null;
  proveedorNombre: string | null;
  totalTicket: string | null;
  totalCalculado: string;
  recibidaPor: string | null;
  numLineas: number;
};
export type ComprasSqlRow = {
  compras: CompraRowJson[];
  conteos: Array<{ estado: string; total: number }>;
};

/**
 * Listado de compras (con conteo de líneas acotado a la página) + conteo por
 * estado en UNA sola consulta SQL con CTEs materializados.
 */
export async function cargarPantallaCompras(
  db: Pick<ReturnType<typeof getDatabase>, "execute">,
  input: { organizacionId: string; sucursalId: string; estadoValido?: string },
): Promise<ComprasSqlRow | undefined> {
  const { organizacionId, sucursalId, estadoValido } = input;
  const filtroEstado = estadoValido ? sql` and c.estado = ${estadoValido}` : sql``;
  const { rows } = await db.execute<ComprasSqlRow>(sql`
    with compras_pagina as materialized (
      select
        c.id,
        c.estado,
        c.fecha_compra::text as "fechaCompra",
        to_char(c.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "createdAt",
        c.folio,
        c.proveedor_texto as "proveedorTexto",
        pr.nombre as "proveedorNombre",
        c.total_ticket::text as "totalTicket",
        c.total_calculado::text as "totalCalculado",
        u.nombre as "recibidaPor",
        row_number() over (
          order by case when c.estado = 'con_observacion' then 0 else 1 end desc, c.created_at desc
        ) as rn
      from compras c
      left join proveedores pr on pr.id = c.proveedor_id
      left join usuarios u on u.id = c.recibida_por
      where c.organizacion_id = ${organizacionId}
        and c.sucursal_id = ${sucursalId}
        and c.activo = true${filtroEstado}
      order by case when c.estado = 'con_observacion' then 0 else 1 end desc, c.created_at desc
      limit 100
    ),
    lineas_por_compra as materialized (
      select d.compra_id, count(*)::int as num_lineas
      from compras_pagina cp
      join detalle_compras d on d.compra_id = cp.id and d.activo = true
      group by d.compra_id
    )
    select
      coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', cp.id,
            'estado', cp.estado,
            'fechaCompra', cp."fechaCompra",
            'createdAt', cp."createdAt",
            'folio', cp.folio,
            'proveedorTexto', cp."proveedorTexto",
            'proveedorNombre', cp."proveedorNombre",
            'totalTicket', cp."totalTicket",
            'totalCalculado', cp."totalCalculado",
            'recibidaPor', cp."recibidaPor",
            'numLineas', coalesce(lpc.num_lineas, 0)
          )
          order by cp.rn
        )
        from compras_pagina cp
        left join lineas_por_compra lpc on lpc.compra_id = cp.id
      ), '[]'::jsonb) as compras,
      coalesce((
        select jsonb_agg(jsonb_build_object('estado', estado, 'total', total))
        from (
          select c2.estado, count(*)::int as total
          from compras c2
          where c2.organizacion_id = ${organizacionId}
            and c2.sucursal_id = ${sucursalId}
            and c2.activo = true
          group by c2.estado
        ) t
      ), '[]'::jsonb) as conteos
  `);
  return rows[0];
}
