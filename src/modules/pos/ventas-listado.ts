import { sql } from "drizzle-orm";

import type { getDatabase } from "@/db/client";

export type VentaJson = {
  id: string;
  estado: string;
  folio: number | null;
  total: string;
  propina: string;
  fecha: string;
  clienteNombre: string | null;
  clienteApellidoPaterno: string | null;
  vendedorNombre: string | null;
  articulos: number;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Una página del historial de ventas (pageSize + 1 filas: la extra indica "hay más"). */
export async function listarVentasPagina(
  db: Pick<ReturnType<typeof getDatabase>, "execute">,
  input: {
    organizacionId: string;
    sucursalId: string;
    /** Rango UTC [iniciaAt, terminaAt). */
    iniciaAt: Date;
    terminaAt: Date;
    estado: string;
    q: string;
    page: number;
    pageSize: number;
  },
): Promise<VentaJson[]> {
  const { organizacionId, sucursalId, iniciaAt, terminaAt, estado, q, page, pageSize } = input;
  const filtroEstado = estado ? sql` and v.estado = ${estado}` : sql``;
  // Con búsqueda por cliente el join entra al CTE (filtra antes del top-k);
  // sin búsqueda se difiere al SELECT externo y solo busca las ≤41 filas de
  // la página. Alias distinto (`clq`) para no colisionar con el join externo.
  const joinClientesFiltro = q ? sql`left join clientes clq on clq.id = v.cliente_id` : sql``;
  const filtroBusqueda = q
    ? sql` and (clq.nombre ilike ${`%${q}%`} or clq.apellido_paterno ilike ${`%${q}%`}
        or clq.apellido_materno ilike ${`%${q}%`}${UUID_RE.test(q) ? sql` or v.id = ${q}` : sql``})`
    : sql``;

  // `ventas_pagina AS MATERIALIZED` acota primero (LIMIT/OFFSET) y solo
  // después resuelve cliente/vendedor y cuenta los artículos de esas filas:
  // antes los 4 subselects correlacionados encadenaban 8 lookup joins en
  // serie sobre todo el rango antes del top-k. Los artículos se agregan en un
  // solo CTE con `UNION ALL` (una pasada por tabla, acotada a la página).
  const { rows } = await db.execute<VentaJson>(sql`
    with ventas_pagina as materialized (
      select
        v.id,
        v.estado,
        v.folio,
        v.total,
        v.propina,
        coalesce(v.cobrada_at, v.created_at) as fecha_venta,
        v.cliente_id,
        v.usuario_id
      from ventas v
      ${joinClientesFiltro}
      where v.organizacion_id = ${organizacionId}
        and v.sucursal_id = ${sucursalId}
        and v.activo = true
        and coalesce(v.cobrada_at, v.created_at) >= ${iniciaAt}
        and coalesce(v.cobrada_at, v.created_at) < ${terminaAt}${filtroEstado}${filtroBusqueda}
      order by coalesce(v.cobrada_at, v.created_at) desc, v.id desc
      limit ${pageSize + 1} offset ${(page - 1) * pageSize}
    ),
    articulos_por_venta as materialized (
      select venta_id, sum(cantidad)::int as articulos
      from (
        select dvs.venta_id, dvs.cantidad
          from detalle_ventas_servicios dvs
         where dvs.activo and dvs.venta_id in (select id from ventas_pagina)
        union all
        select dvp.venta_id, dvp.cantidad
          from detalle_ventas_productos dvp
         where dvp.activo and dvp.venta_id in (select id from ventas_pagina)
        union all
        select dvq.venta_id, dvq.cantidad
          from detalle_ventas_paquetes dvq
         where dvq.activo and dvq.venta_id in (select id from ventas_pagina)
        union all
        select dvm.venta_id, dvm.cantidad
          from detalle_ventas_membresias dvm
         where dvm.activo and dvm.venta_id in (select id from ventas_pagina)
      ) todos
      group by venta_id
    )
    select
      vp.id,
      vp.estado,
      vp.folio,
      vp.total::text as total,
      vp.propina::text as propina,
      to_char(vp.fecha_venta at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as fecha,
      cl.nombre as "clienteNombre",
      cl.apellido_paterno as "clienteApellidoPaterno",
      u.nombre as "vendedorNombre",
      coalesce(av.articulos, 0) as articulos
    from ventas_pagina vp
    left join clientes cl on cl.id = vp.cliente_id
    left join usuarios u on u.id = vp.usuario_id
    left join articulos_por_venta av on av.venta_id = vp.id
    order by vp.fecha_venta desc, vp.id desc
  `);
  return rows;
}
