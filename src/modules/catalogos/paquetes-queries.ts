import { sql } from "drizzle-orm";

import type { getDatabase } from "@/db/client";

export type PaqueteJson = {
  id: string;
  clave: string;
  nombre: string;
  sesiones: number;
  precio: string;
  activo: boolean;
  servicioNombre: string;
  updatedAt: string;
};
export type PaquetesSqlRow = {
  paquetes: PaqueteJson[];
  servicios: Array<{ id: string; nombre: string; duracionMinutos: number }>;
  editing: {
    id: string;
    organizacionId: string;
    clave: string;
    nombre: string;
    descripcion: string | null;
    servicioId: string;
    sesiones: number;
    precio: string;
    updatedAt: string;
  } | null;
};

/** Listado + catálogo de servicios + fila en edición (?edit=) en UNA sola consulta SQL. */
export async function cargarPantallaPaquetes(
  db: Pick<ReturnType<typeof getDatabase>, "execute">,
  input: { organizationId: string; query: string; estado: string; editId?: string },
): Promise<PaquetesSqlRow | undefined> {
  const { organizationId, query, estado, editId } = input;
  const filtroBusqueda = query ? sql` and p.nombre ilike ${`%${query}%`}` : sql``;
  const filtroEstado =
    estado === "activo" ? sql` and p.activo = true` : estado === "oculto" ? sql` and p.activo = false` : sql``;
  const { rows } = await db.execute<PaquetesSqlRow>(sql`
    select
      coalesce((
        select jsonb_agg(t) from (
          select
            p.id,
            p.clave,
            p.nombre,
            p.sesiones,
            p.precio::text as precio,
            p.activo,
            s.nombre as "servicioNombre",
            to_char(p.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "updatedAt"
          from paquetes p
          inner join servicios s on s.id = p.servicio_id
          where p.organizacion_id = ${organizationId}${filtroBusqueda}${filtroEstado}
          order by p.nombre asc
          limit 100
        ) t
      ), '[]'::jsonb) as paquetes,
      coalesce((
        select jsonb_agg(jsonb_build_object('id', s.id, 'nombre', s.nombre, 'duracionMinutos', s.duracion_minutos) order by s.nombre)
        from servicios s
        where s.organizacion_id = ${organizationId} and s.activo = true
      ), '[]'::jsonb) as servicios,
      ${editId
        ? sql`(
            select jsonb_build_object(
              'id', p.id,
              'organizacionId', p.organizacion_id,
              'clave', p.clave,
              'nombre', p.nombre,
              'descripcion', p.descripcion,
              'servicioId', p.servicio_id,
              'sesiones', p.sesiones,
              'precio', p.precio::text,
              'updatedAt', to_char(p.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
            )
            from paquetes p
            where p.id = ${editId} and p.organizacion_id = ${organizationId}
            limit 1
          ) as editing`
        : sql`null as editing`}
  `);
  return rows[0];
}
