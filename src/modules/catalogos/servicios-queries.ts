import { sql } from "drizzle-orm";

import type { getDatabase } from "@/db/client";

export type ServiceRowItem = {
  id: string;
  clave: string;
  nombre: string;
  categoriaNombre: string | null;
  duracionMinutos: number;
  precioBase: string;
  activo: boolean;
  vecesVendido: number;
};
export type EditingServiceRow = {
  id: string;
  organizacionId: string;
  categoriaId: string | null;
  clave: string;
  nombre: string;
  descripcion: string | null;
  duracionMinutos: number;
  precioBase: string;
  visibleAgenda: boolean;
  requiereCabina: boolean;
  imagenClaveR2: string | null;
  updatedAt: string | null;
};
export type ServiciosSqlRow = {
  categories: Array<{ id: string; nombre: string }>;
  servicios: ServiceRowItem[];
  roles: Array<{ id: string; nombre: string }>;
  editing: EditingServiceRow | null;
  insumos_data: Array<{
    id: string;
    productoId: string;
    productoNombre: string;
    productoSku: string;
    cantidad: string;
    unidadNombre: string | null;
  }>;
  insumos_disponibles: Array<{
    id: string;
    sku: string;
    nombre: string;
    unidadNombre: string | null;
  }>;
  comisiones_data: Array<{
    id: string;
    tipo: string;
    valor: string;
    rolNombre: string | null;
  }>;
};

export type FiltrosServicios = {
  organizationId: string;
  query: string;
  /** Id del servicio en edición (?edit=): trae también insumos y comisiones. */
  editId?: string;
};

export async function cargarPantallaServicios(
  db: Pick<ReturnType<typeof getDatabase>, "execute">,
  filtros: FiltrosServicios,
): Promise<ServiciosSqlRow | undefined> {
  const { organizationId, query, editId } = filtros;
  const filtroBusqueda = query ? sql` and s.nombre ilike ${`%${query}%`}` : sql``;

  // Toda la pantalla (incluyendo edición con insumos y comisiones cuando viene
  // ?edit=) en UNA sola ronda SQL con CTEs materializados (antes hasta 7
  // consultas repartidas en 3 rondas secuenciales).
  const { rows } = await db.execute<ServiciosSqlRow>(sql`
    with servicios_pagina as materialized (
      select
        s.id,
        s.clave,
        s.nombre,
        cs.nombre as "categoriaNombre",
        s.duracion_minutos as "duracionMinutos",
        s.precio_base::text as "precioBase",
        s.activo,
        s.created_at
      from servicios s
      left join cat_categorias_servicios cs on cs.id = s.categoria_id
      where s.organizacion_id = ${organizationId}${filtroBusqueda}
      order by s.created_at desc
      limit 100
    ),
    vendidos_30d as materialized (
      select
        dvs.servicio_id,
        coalesce(sum(dvs.cantidad), 0)::int as veces
      from servicios_pagina sp
      join detalle_ventas_servicios dvs on dvs.servicio_id = sp.id and dvs.activo
      join ventas v on v.id = dvs.venta_id
      where v.organizacion_id = ${organizationId}
        and v.activo
        and v.estado = 'completada'
        and coalesce(v.cobrada_at, v.created_at) >= now() - interval '30 days'
      group by dvs.servicio_id
    )
    select
      coalesce((
        select jsonb_agg(t) from (
          select cs.id, cs.nombre
          from cat_categorias_servicios cs
          where cs.organizacion_id = ${organizationId} and cs.activo = true
          order by cs.nombre asc
        ) t
      ), '[]'::jsonb) as categories,
      coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', sp.id,
            'clave', sp.clave,
            'nombre', sp.nombre,
            'categoriaNombre', sp."categoriaNombre",
            'duracionMinutos', sp."duracionMinutos",
            'precioBase', sp."precioBase",
            'activo', sp.activo,
            'vecesVendido', coalesce(v30.veces, 0)
          )
          order by sp.created_at desc
        )
        from servicios_pagina sp
        left join vendidos_30d v30 on v30.servicio_id = sp.id
      ), '[]'::jsonb) as servicios,
      coalesce((
        select jsonb_agg(t) from (
          select r.id, r.nombre
          from cat_roles r
          where r.organizacion_id = ${organizationId} and r.activo = true
          order by r.nombre asc
        ) t
      ), '[]'::jsonb) as roles,
      ${editId
        ? sql`(
            select jsonb_build_object(
              'id', s.id,
              'organizacionId', s.organizacion_id,
              'categoriaId', s.categoria_id,
              'clave', s.clave,
              'nombre', s.nombre,
              'descripcion', s.descripcion,
              'duracionMinutos', s.duracion_minutos,
              'precioBase', s.precio_base::text,
              'visibleAgenda', s.visible_agenda,
              'requiereCabina', s.requiere_cabina,
              'imagenClaveR2', m.clave_r2,
              'updatedAt', to_char(s.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
            )
            from servicios s
            left join medios m on m.id = s.imagen_principal_id
            where s.id = ${editId} and s.organizacion_id = ${organizationId}
            limit 1
          ) as editing,
          coalesce((
            select jsonb_agg(t) from (
              select
                rsi.id,
                rsi.producto_id as "productoId",
                p.nombre as "productoNombre",
                p.sku as "productoSku",
                rsi.cantidad::text as cantidad,
                um.nombre as "unidadNombre"
              from rel_servicios_insumos rsi
              join productos p on p.id = rsi.producto_id
              left join cat_unidades_medida um on um.id = p.unidad_medida_id
              where rsi.servicio_id = ${editId}
                and rsi.organizacion_id = ${organizationId}
                and rsi.activo = true
            ) t
          ), '[]'::jsonb) as insumos_data,
          coalesce((
            select jsonb_agg(t) from (
              select
                p.id,
                p.sku,
                p.nombre,
                um.nombre as "unidadNombre"
              from productos p
              left join cat_unidades_medida um on um.id = p.unidad_medida_id
              where p.organizacion_id = ${organizationId}
                and p.activo = true
                and p.tipo in ('insumo', 'ambos')
              order by p.nombre asc
            ) t
          ), '[]'::jsonb) as insumos_disponibles,
          coalesce((
            select jsonb_agg(t) from (
              select
                c.id,
                c.tipo,
                c.valor::text as valor,
                r.nombre as "rolNombre"
              from comisiones c
              left join cat_roles r on r.id = c.rol_id
              where c.servicio_id = ${editId}
                and c.organizacion_id = ${organizationId}
                and c.activo = true
            ) t
          ), '[]'::jsonb) as comisiones_data`
        : sql`null as editing, '[]'::jsonb as insumos_data, '[]'::jsonb as insumos_disponibles, '[]'::jsonb as comisiones_data`}
  `);
  return rows[0];
}
