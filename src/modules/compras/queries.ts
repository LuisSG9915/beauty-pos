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

export type CompraCabeceraJson = {
  id: string;
  sucursalId: string;
  estado: string;
  proveedorId: string | null;
  proveedorNombre: string | null;
  proveedorTexto: string | null;
  folio: string | null;
  fechaCompra: string | null;
  totalTicket: string | null;
  totalCalculado: string;
  medioClaveR2: string | null;
  analisisIa: unknown;
  analisisError: string | null;
  observaciones: string | null;
  actualizarCostos: boolean;
  recibidaPorNombre: string | null;
  recibidaAt: string | null;
  createdAt: string;
};

export type CompraSqlRow = {
  compra: CompraCabeceraJson | null;
  lineas: Array<{
    id: string;
    productoId: string | null;
    productoNombre: string | null;
    descripcion: string | null;
    cantidad: string;
    cantidadRecibida: string | null;
    costoUnitario: string;
    importe: string;
    observacion: string | null;
    origen: string | null;
  }>;
  proveedores: Array<{ id: string; nombre: string }>;
  productos: Array<{ id: string; nombre: string; sku: string; codigoBarras: string | null }>;
  categorias: Array<{ id: string; nombre: string }>;
  unidades: Array<{ id: string; nombre: string }>;
};

/** Cabecera + líneas + catálogos auxiliares de una compra en UNA sola consulta SQL. */
export async function cargarCompraDetalle(
  db: Pick<ReturnType<typeof getDatabase>, "execute">,
  input: { organizacionId: string; compraId: string },
): Promise<CompraSqlRow | undefined> {
  const { organizacionId, compraId } = input;
  const { rows } = await db.execute<CompraSqlRow>(sql`
    select
      (
        select jsonb_build_object(
          'id', c.id,
          'sucursalId', c.sucursal_id,
          'estado', c.estado,
          'proveedorId', c.proveedor_id,
          'proveedorNombre', pr.nombre,
          'proveedorTexto', c.proveedor_texto,
          'folio', c.folio,
          'fechaCompra', c.fecha_compra::text,
          'totalTicket', c.total_ticket::text,
          'totalCalculado', c.total_calculado::text,
          'medioClaveR2', m.clave_r2,
          'analisisIa', c.analisis_ia,
          'analisisError', c.analisis_error,
          'observaciones', c.observaciones,
          'actualizarCostos', c.actualizar_costos,
          'recibidaPorNombre', u.nombre,
          'recibidaAt', case when c.recibida_at is null then null
            else to_char(c.recibida_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') end,
          'createdAt', to_char(c.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
        )
        from compras c
        left join proveedores pr on pr.id = c.proveedor_id
        left join medios m on m.id = c.medio_ticket_id
        left join usuarios u on u.id = c.recibida_por
        where c.id = ${compraId}
          and c.organizacion_id = ${organizacionId}
          and c.activo = true
        limit 1
      ) as compra,
      coalesce((
        select jsonb_agg(t) from (
          select
            dc.id,
            dc.producto_id as "productoId",
            p.nombre as "productoNombre",
            dc.descripcion,
            dc.cantidad::text as cantidad,
            dc.cantidad_recibida::text as "cantidadRecibida",
            dc.costo_unitario::text as "costoUnitario",
            dc.importe::text as importe,
            dc.observacion,
            dc.origen
          from detalle_compras dc
          left join productos p on p.id = dc.producto_id
          where dc.compra_id = ${compraId} and dc.activo = true
          order by dc.created_at asc
        ) t
      ), '[]'::jsonb) as lineas,
      coalesce((
        select jsonb_agg(jsonb_build_object('id', pr2.id, 'nombre', pr2.nombre) order by pr2.nombre)
        from proveedores pr2
        where pr2.organizacion_id = ${organizacionId} and pr2.activo = true
      ), '[]'::jsonb) as proveedores,
      coalesce((
        select jsonb_agg(jsonb_build_object('id', p2.id, 'nombre', p2.nombre, 'sku', p2.sku, 'codigoBarras', p2.codigo_barras) order by p2.nombre)
        from productos p2
        where p2.organizacion_id = ${organizacionId} and p2.activo = true
      ), '[]'::jsonb) as productos,
      coalesce((
        select jsonb_agg(jsonb_build_object('id', cp.id, 'nombre', cp.nombre) order by cp.nombre)
        from cat_categorias_productos cp
        where cp.organizacion_id = ${organizacionId} and cp.activo = true
      ), '[]'::jsonb) as categorias,
      coalesce((
        select jsonb_agg(jsonb_build_object('id', um.id, 'nombre', um.nombre) order by um.nombre)
        from cat_unidades_medida um
        where um.organizacion_id = ${organizacionId} and um.activo = true
      ), '[]'::jsonb) as unidades
  `);
  return rows[0];
}
