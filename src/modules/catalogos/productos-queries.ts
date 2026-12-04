import { sql } from "drizzle-orm";

import type { getDatabase } from "@/db/client";

export type ProductRowItem = {
  id: string;
  sku: string;
  nombre: string;
  tipo: string;
  categoriaNombre: string | null;
  costo: string;
  precioVenta: string;
  stockMinimo: string;
  visiblePos: boolean;
  activo: boolean;
  stockTotal: string;
};
export type EditingProductRow = {
  id: string;
  organizacionId: string;
  categoriaId: string | null;
  unidadMedidaId: string | null;
  sku: string;
  codigoBarras: string | null;
  nombre: string;
  descripcion: string | null;
  tipo: string;
  costo: string;
  precioVenta: string;
  stockMinimo: string;
  visiblePos: boolean;
  imagenClaveR2: string | null;
  updatedAt: string | null;
};
export type UltimaCompraRow = {
  proveedorNombre: string | null;
  proveedorTexto: string | null;
  fechaCompra: string | null;
  recibidaAt: string | null;
  cantidadRecibida: string | null;
  cantidad: string;
  costoUnitario: string;
};
export type ProductosSqlRow = {
  categories: Array<{ id: string; nombre: string }>;
  units: Array<{ id: string; nombre: string }>;
  productos: ProductRowItem[];
  editing: EditingProductRow | null;
  ultimas_compras: UltimaCompraRow[];
};

/** Filtros de la pantalla de productos (vienen de la URL, ya normalizados a string). */
export type FiltrosProductos = {
  organizationId: string;
  query: string;
  tipo: string;
  categoriaId: string;
  estado: string;
  /** Id del producto en edición (?edit=): trae también sus últimas compras. */
  editId?: string;
};

export async function cargarPantallaProductos(
  db: Pick<ReturnType<typeof getDatabase>, "execute">,
  filtros: FiltrosProductos,
): Promise<ProductosSqlRow | undefined> {
  const { organizationId, query, tipo, categoriaId, estado, editId } = filtros;
  const filtroQuery = query
    ? sql` and (p.nombre ilike ${`%${query}%`} or p.sku ilike ${`%${query}%`} or p.codigo_barras ilike ${`%${query}%`})`
    : sql``;
  const filtroTipo =
    tipo === "producto" || tipo === "insumo" || tipo === "ambos"
      ? sql` and p.tipo = ${tipo}`
      : sql``;
  const filtroCategoria = categoriaId ? sql` and p.categoria_id = ${categoriaId}` : sql``;
  const filtroEstado =
    estado === "activo"
      ? sql` and p.activo = true`
      : estado === "oculto"
        ? sql` and p.activo = false`
        : sql``;

  // Toda la pantalla (incluyendo edición + últimas compras cuando viene
  // ?edit=) en UNA sola ronda SQL con CTEs materializados (antes hasta 5
  // consultas repartidas en 3 rondas secuenciales).
  const { rows } = await db.execute<ProductosSqlRow>(sql`
    with productos_pagina as materialized (
      select
        p.id,
        p.sku,
        p.nombre,
        p.tipo,
        cp.nombre as "categoriaNombre",
        p.costo::text as costo,
        p.precio_venta::text as "precioVenta",
        p.stock_minimo::text as "stockMinimo",
        p.visible_pos as "visiblePos",
        p.activo,
        p.created_at
      from productos p
      left join cat_categorias_productos cp on cp.id = p.categoria_id
      where p.organizacion_id = ${organizationId}${filtroQuery}${filtroTipo}${filtroCategoria}${filtroEstado}
      order by p.created_at desc
      limit 100
    ),
    stock_por_producto as materialized (
      select
        i.producto_id,
        coalesce(sum(i.stock_actual), 0)::text as stock_total
      from productos_pagina pp
      join inventario_stock i on i.organizacion_id = ${organizationId} and i.producto_id = pp.id
      group by i.producto_id
    )
    select
      coalesce((
        select jsonb_agg(t) from (
          select cp.id, cp.nombre
          from cat_categorias_productos cp
          where cp.organizacion_id = ${organizationId} and cp.activo = true
          order by cp.nombre asc
        ) t
      ), '[]'::jsonb) as categories,
      coalesce((
        select jsonb_agg(t) from (
          select um.id, um.nombre
          from cat_unidades_medida um
          where um.organizacion_id = ${organizationId} and um.activo = true
          order by um.nombre asc
        ) t
      ), '[]'::jsonb) as units,
      coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', pp.id,
            'sku', pp.sku,
            'nombre', pp.nombre,
            'tipo', pp.tipo,
            'categoriaNombre', pp."categoriaNombre",
            'costo', pp.costo,
            'precioVenta', pp."precioVenta",
            'stockMinimo', pp."stockMinimo",
            'visiblePos', pp."visiblePos",
            'activo', pp.activo,
            'stockTotal', coalesce(sp.stock_total, '0')
          )
          order by pp.created_at desc
        )
        from productos_pagina pp
        left join stock_por_producto sp on sp.producto_id = pp.id
      ), '[]'::jsonb) as productos,
      ${editId
        ? sql`(
            select jsonb_build_object(
              'id', p.id,
              'organizacionId', p.organizacion_id,
              'categoriaId', p.categoria_id,
              'unidadMedidaId', p.unidad_medida_id,
              'sku', p.sku,
              'codigoBarras', p.codigo_barras,
              'nombre', p.nombre,
              'descripcion', p.descripcion,
              'tipo', p.tipo,
              'costo', p.costo::text,
              'precioVenta', p.precio_venta::text,
              'stockMinimo', p.stock_minimo::text,
              'visiblePos', p.visible_pos,
              'imagenClaveR2', m.clave_r2,
              'updatedAt', to_char(p.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
            )
            from productos p
            left join medios m on m.id = p.imagen_principal_id
            where p.id = ${editId} and p.organizacion_id = ${organizationId}
            limit 1
          ) as editing,
          coalesce((
            select jsonb_agg(t) from (
              select
                pr.nombre as "proveedorNombre",
                c.proveedor_texto as "proveedorTexto",
                c.fecha_compra::text as "fechaCompra",
                case when c.recibida_at is null then null
                  else to_char(c.recibida_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') end as "recibidaAt",
                dc.cantidad_recibida::text as "cantidadRecibida",
                dc.cantidad::text as cantidad,
                dc.costo_unitario::text as "costoUnitario"
              from detalle_compras dc
              join compras c on c.id = dc.compra_id
              left join proveedores pr on pr.id = c.proveedor_id
              where dc.producto_id = ${editId}
                and dc.organizacion_id = ${organizationId}
                and dc.activo = true
                and c.activo = true
                and c.estado = 'verificada'
              order by c.recibida_at desc nulls last, c.fecha_compra desc nulls last
              limit 5
            ) t
          ), '[]'::jsonb) as ultimas_compras`
        : sql`null as editing, '[]'::jsonb as ultimas_compras`}
  `);
  return rows[0];
}
