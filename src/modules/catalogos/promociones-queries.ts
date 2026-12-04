import { sql } from "drizzle-orm";

import type { getDatabase } from "@/db/client";

export type PromocionJson = {
  id: string;
  clave: string;
  nombre: string;
  tipo: string;
  valor: string;
  aplica: string;
  vigenciaDesde: string;
  vigenciaHasta: string | null;
  activo: boolean;
  updatedAt: string;
};
export type PromocionesSqlRow = {
  promociones: PromocionJson[];
  editing: {
    id: string;
    organizacionId: string;
    clave: string;
    nombre: string;
    descripcion: string | null;
    tipo: string;
    valor: string;
    aplica: string;
    vigenciaDesde: string;
    vigenciaHasta: string | null;
    updatedAt: string;
  } | null;
};

/** Listado + fila en edición (?edit=) en UNA sola consulta SQL. */
export async function cargarPantallaPromociones(
  db: Pick<ReturnType<typeof getDatabase>, "execute">,
  input: { organizationId: string; query: string; tipo: string; estado: string; editId?: string },
): Promise<PromocionesSqlRow | undefined> {
  const { organizationId, query, tipo, estado, editId } = input;
  const filtroBusqueda = query ? sql` and p.nombre ilike ${`%${query}%`}` : sql``;
  const filtroTipo =
    tipo === "porcentaje" || tipo === "monto" || tipo === "2x1" || tipo === "paquete"
      ? sql` and p.tipo = ${tipo}`
      : sql``;
  const filtroEstado =
    estado === "activo" ? sql` and p.activo = true` : estado === "oculto" ? sql` and p.activo = false` : sql``;
  const { rows } = await db.execute<PromocionesSqlRow>(sql`
    select
      coalesce((
        select jsonb_agg(t) from (
          select
            p.id,
            p.clave,
            p.nombre,
            p.tipo,
            p.valor::text as valor,
            p.aplica,
            p.vigencia_desde::text as "vigenciaDesde",
            p.vigencia_hasta::text as "vigenciaHasta",
            p.activo,
            to_char(p.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "updatedAt"
          from promociones p
          where p.organizacion_id = ${organizationId}${filtroBusqueda}${filtroTipo}${filtroEstado}
          order by p.created_at desc
          limit 100
        ) t
      ), '[]'::jsonb) as promociones,
      ${editId
        ? sql`(
            select jsonb_build_object(
              'id', p.id,
              'organizacionId', p.organizacion_id,
              'clave', p.clave,
              'nombre', p.nombre,
              'descripcion', p.descripcion,
              'tipo', p.tipo,
              'valor', p.valor::text,
              'aplica', p.aplica,
              'vigenciaDesde', p.vigencia_desde::text,
              'vigenciaHasta', p.vigencia_hasta::text,
              'updatedAt', to_char(p.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
            )
            from promociones p
            where p.id = ${editId} and p.organizacion_id = ${organizationId}
            limit 1
          ) as editing`
        : sql`null as editing`}
  `);
  return rows[0];
}
