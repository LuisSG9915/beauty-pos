import { sql } from "drizzle-orm";

import type { getDatabase } from "@/db/client";

export type MembresiaJson = {
  id: string;
  clave: string;
  nombre: string;
  duracionDias: number;
  descuentoPorcentaje: string;
  aplica: string;
  precio: string;
  activo: boolean;
  updatedAt: string;
};
export type MembresiasSqlRow = {
  membresias: MembresiaJson[];
  editing: {
    id: string;
    organizacionId: string;
    clave: string;
    nombre: string;
    descripcion: string | null;
    duracionDias: number;
    descuentoPorcentaje: string;
    aplica: string;
    precio: string;
    updatedAt: string;
  } | null;
};

/** Listado + fila en edición (?edit=) en UNA sola consulta SQL. */
export async function cargarPantallaMembresias(
  db: Pick<ReturnType<typeof getDatabase>, "execute">,
  input: { organizationId: string; query: string; estado: string; editId?: string },
): Promise<MembresiasSqlRow | undefined> {
  const { organizationId, query, estado, editId } = input;
  const filtroBusqueda = query ? sql` and m.nombre ilike ${`%${query}%`}` : sql``;
  const filtroEstado =
    estado === "activo" ? sql` and m.activo = true` : estado === "oculto" ? sql` and m.activo = false` : sql``;
  const { rows } = await db.execute<MembresiasSqlRow>(sql`
    select
      coalesce((
        select jsonb_agg(t) from (
          select
            m.id,
            m.clave,
            m.nombre,
            m.duracion_dias as "duracionDias",
            m.descuento_porcentaje::text as "descuentoPorcentaje",
            m.aplica,
            m.precio::text as precio,
            m.activo,
            to_char(m.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "updatedAt"
          from membresias m
          where m.organizacion_id = ${organizationId}${filtroBusqueda}${filtroEstado}
          order by m.nombre asc
          limit 100
        ) t
      ), '[]'::jsonb) as membresias,
      ${editId
        ? sql`(
            select jsonb_build_object(
              'id', m.id,
              'organizacionId', m.organizacion_id,
              'clave', m.clave,
              'nombre', m.nombre,
              'descripcion', m.descripcion,
              'duracionDias', m.duracion_dias,
              'descuentoPorcentaje', m.descuento_porcentaje::text,
              'aplica', m.aplica,
              'precio', m.precio::text,
              'updatedAt', to_char(m.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
            )
            from membresias m
            where m.id = ${editId} and m.organizacion_id = ${organizationId}
            limit 1
          ) as editing`
        : sql`null as editing`}
  `);
  return rows[0];
}
