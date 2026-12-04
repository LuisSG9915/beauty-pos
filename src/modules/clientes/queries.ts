import { sql } from "drizzle-orm";

import type { getDatabase } from "@/db/client";

export type ClienteListadoItem = {
  id: string;
  nombre: string;
  apellidoPaterno: string | null;
  apellidoMaterno: string | null;
  telefono: string | null;
  correo: string | null;
  activo: boolean;
  ultimaVisita: string | null;
  totalGastado: string | null;
  citasProximas: number;
};
export type EditingClientJson = {
  id: string;
  organizacion_id: string;
  nombre: string;
  apellido_paterno: string | null;
  apellido_materno: string | null;
  telefono: string | null;
  correo: string | null;
  fecha_nacimiento: string | null;
  notas_operativas: string | null;
  rfc: string | null;
  razon_social: string | null;
  codigo_postal_fiscal: string | null;
  regimen_fiscal: string | null;
  uso_cfdi: string | null;
  activo: boolean;
  updated_at: string | null;
};
export type ClientesRow = {
  stats: { total: number; conTelefono: number; conCorreo: number; nuevosMes: number } | null;
  totalFiltrado: number | null;
  clientes: ClienteListadoItem[];
  editingClient: EditingClientJson | null;
};

/**
 * Una sola ronda SQL: KPIs + página de clientes (con sus enriquecimientos
 * acotados a los de la página, vía CTE `as materialized`) + el cliente en
 * edición cuando viene `editId`.
 */
export async function cargarPantallaClientes(
  db: Pick<ReturnType<typeof getDatabase>, "execute">,
  input: {
    organizacionId: string;
    query: string;
    sortParam?: string;
    directionParam?: string;
    pagina: number;
    pageSize: number;
    inicioMes: Date;
    editId?: string;
  },
): Promise<ClientesRow | undefined> {
  const { organizacionId, query, sortParam, directionParam, pagina, pageSize, inicioMes, editId } = input;
  const filtroBusqueda = query
    ? sql` and (c.nombre ilike ${`%${query}%`} or c.apellido_paterno ilike ${`%${query}%`}
        or c.correo ilike ${`%${query}%`} or c.telefono ilike ${`%${query}%`})`
    : sql``;
  const ordenSql =
    sortParam === "createdAt"
      ? directionParam === "desc"
        ? sql`c.created_at desc`
        : sql`c.created_at asc`
      : directionParam === "desc"
        ? sql`c.nombre desc`
        : sql`c.nombre asc`;
  const { rows } = await db.execute<ClientesRow>(sql`
    with pagina_clientes as materialized (
      select
        c.id,
        c.nombre,
        c.apellido_paterno as "apellidoPaterno",
        c.apellido_materno as "apellidoMaterno",
        c.telefono,
        c.correo,
        c.activo,
        row_number() over (order by ${ordenSql}) as rn
      from clientes c
      where c.organizacion_id = ${organizacionId}${filtroBusqueda}
      order by ${ordenSql}
      limit ${pageSize} offset ${(pagina - 1) * pageSize}
    ),
    ci_agg as materialized (
      select
        ci.cliente_id,
        to_char(
          max(ci.fecha_hora) filter (
            where ci.estado not in ('cancelada', 'no_asistio') and ci.fecha_hora < now()
          ) at time zone 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS"Z"'
        ) as "ultimaVisita",
        count(*) filter (
          where ci.estado in ('pendiente', 'confirmada', 'en_proceso') and ci.fecha_hora >= now()
        )::int as "citasProximas"
      from pagina_clientes pc
      join citas ci on ci.cliente_id = pc.id
      where ci.organizacion_id = ${organizacionId} and ci.activo
      group by ci.cliente_id
    ),
    v_agg as materialized (
      select
        v.cliente_id,
        sum(v.total + v.propina)::text as "totalGastado"
      from pagina_clientes pc
      join ventas v on v.organizacion_id = ${organizacionId} and v.cliente_id = pc.id
      where v.activo and v.estado = 'completada'
      group by v.cliente_id
    )
    select
      (select jsonb_build_object(
          'total', count(*)::int,
          'conTelefono', count(*) filter (where telefono is not null and telefono <> '')::int,
          'conCorreo', count(*) filter (where correo is not null and correo <> '')::int,
          'nuevosMes', count(*) filter (where created_at >= ${inicioMes})::int)
        from clientes
       where organizacion_id = ${organizacionId}) as stats,
      ${query
        ? sql`(select count(*)::int from clientes c
            where c.organizacion_id = ${organizacionId}${filtroBusqueda}) as "totalFiltrado",`
        : sql`null::int as "totalFiltrado",`}
      coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', pc.id,
            'nombre', pc.nombre,
            'apellidoPaterno', pc."apellidoPaterno",
            'apellidoMaterno', pc."apellidoMaterno",
            'telefono', pc.telefono,
            'correo', pc.correo,
            'activo', pc.activo,
            'ultimaVisita', ci_agg."ultimaVisita",
            'totalGastado', v_agg."totalGastado",
            'citasProximas', coalesce(ci_agg."citasProximas", 0)
          )
          order by pc.rn
        )
        from pagina_clientes pc
        left join ci_agg on ci_agg.cliente_id = pc.id
        left join v_agg on v_agg.cliente_id = pc.id
      ), '[]'::jsonb) as clientes,
      ${editId
        ? sql`(select to_jsonb(c) from clientes c
            where c.id = ${editId} and c.organizacion_id = ${organizacionId}) as "editingClient"`
        : sql`null as "editingClient"`}
  `);
  return rows[0];
}
