import { sql } from "drizzle-orm";

import type { getDatabase } from "@/db/client";

export type EventoJson = {
  id: string;
  accion: string;
  entidad: string | null;
  entidadId: string | null;
  detalle: unknown;
  createdAt: string;
  usuario: string | null;
  sucursal: string | null;
};
export type AuditoriaSqlRow = {
  eventos: EventoJson[];
  usuarios: Array<{ id: string; nombre: string }>;
  acciones: Array<{ accion: string }>;
};

/**
 * Eventos paginados (pageSize + 1: la extra indica "hay más") + usuarios con
 * actividad + acciones registradas en UNA sola consulta SQL.
 */
export async function cargarPantallaAuditoria(
  db: Pick<ReturnType<typeof getDatabase>, "execute">,
  input: {
    organizationId: string;
    /** YYYY-MM-DD o "". */
    desde: string;
    hasta: string;
    accion: string;
    usuarioId: string;
    page: number;
    pageSize: number;
  },
): Promise<AuditoriaSqlRow | undefined> {
  const { organizationId, desde, hasta, accion, usuarioId, page, pageSize } = input;
  const filtroDesde = desde ? sql` and ae.created_at >= ${new Date(`${desde}T00:00:00`)}` : sql``;
  const filtroHasta = hasta ? sql` and ae.created_at < ${new Date(`${hasta}T23:59:59.999`)}` : sql``;
  const filtroAccion = accion ? sql` and ae.accion = ${accion}` : sql``;
  const filtroUsuario = usuarioId ? sql` and ae.usuario_id = ${usuarioId}` : sql``;
  const { rows } = await db.execute<AuditoriaSqlRow>(sql`
    select
      coalesce((
        select jsonb_agg(t) from (
          select
            ae.id,
            ae.accion,
            ae.entidad,
            ae.entidad_id as "entidadId",
            ae.detalle,
            to_char(ae.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "createdAt",
            u.nombre as usuario,
            s.nombre as sucursal
          from auditoria_eventos ae
          left join usuarios u on u.id = ae.usuario_id
          left join sucursales s on s.id = ae.sucursal_id
          where ae.organizacion_id = ${organizationId}${filtroDesde}${filtroHasta}${filtroAccion}${filtroUsuario}
          order by ae.created_at desc
          limit ${pageSize + 1} offset ${(page - 1) * pageSize}
        ) t
      ), '[]'::jsonb) as eventos,
      coalesce((
        select jsonb_agg(t) from (
          select u.id, u.nombre
          from usuarios u
          join auditoria_eventos ae2 on ae2.usuario_id = u.id
          where ae2.organizacion_id = ${organizationId}
          group by u.id, u.nombre
          order by u.nombre asc
        ) t
      ), '[]'::jsonb) as usuarios,
      coalesce((
        select jsonb_agg(jsonb_build_object('accion', accion) order by accion)
        from (
          select distinct ae3.accion
          from auditoria_eventos ae3
          where ae3.organizacion_id = ${organizationId}
        ) t
      ), '[]'::jsonb) as acciones
  `);
  return rows[0];
}
