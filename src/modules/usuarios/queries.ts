import { sql } from "drizzle-orm";

import type { getDatabase } from "@/db/client";

import type { MemberRow } from "@/app/admin/usuarios/member-card";

export type UsuariosSqlRow = {
  miembros: MemberRow[];
  roles: Array<{ id: string; clave: string; nombre: string; esSistema: boolean }>;
  invitaciones: Array<{
    id: string;
    correo: string;
    nombre: string;
    expiraAt: string;
    sucursalId: string | null;
    rolId: string | null;
  }>;
  sucursales: Array<{ id: string; nombre: string; activo: boolean }>;
};

/**
 * Miembros (con sus roles y sucursales activas asignadas), catálogo de roles,
 * invitaciones pendientes y nombres de sucursales en UNA sola ronda SQL.
 */
export async function cargarPantallaUsuarios(
  db: Pick<ReturnType<typeof getDatabase>, "execute">,
  organizationId: string,
): Promise<UsuariosSqlRow | undefined> {
  const { rows } = await db.execute<UsuariosSqlRow>(sql`
    select
      coalesce((
        select jsonb_agg(t) from (
          select
            mo.id as "miembroId",
            mo.usuario_id as "usuarioId",
            mo.estado,
            u.nombre,
            u.correo,
            coalesce((
              select jsonb_agg(rmr.rol_id)
              from rel_miembros_roles rmr
              where rmr.miembro_organizacion_id = mo.id
            ), '[]'::jsonb) as "rolIds",
            coalesce((
              select jsonb_agg(rus.sucursal_id)
              from rel_usuarios_sucursales rus
              join sucursales s on s.id = rus.sucursal_id and s.activo
              where rus.organizacion_id = ${organizationId}
                and rus.usuario_id = mo.usuario_id
            ), '[]'::jsonb) as "sucursalIds"
          from miembros_organizaciones mo
          join usuarios u on u.id = mo.usuario_id
          where mo.organizacion_id = ${organizationId}
          order by u.nombre asc
        ) t
      ), '[]'::jsonb) as miembros,
      coalesce((
        select jsonb_agg(t) from (
          select r.id, r.clave, r.nombre, r.es_sistema as "esSistema"
          from cat_roles r
          where r.organizacion_id = ${organizationId} and r.activo = true
          order by r.nombre asc
        ) t
      ), '[]'::jsonb) as roles,
      coalesce((
        select jsonb_agg(t) from (
          select
            inv.id,
            inv.correo,
            inv.nombre,
            to_char(inv.expira_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "expiraAt",
            inv.sucursal_id as "sucursalId",
            inv.rol_id as "rolId"
          from invitaciones_usuarios inv
          where inv.organizacion_id = ${organizationId} and inv.estado = 'pendiente'
          order by inv.correo asc
        ) t
      ), '[]'::jsonb) as invitaciones,
      coalesce((
        select jsonb_agg(jsonb_build_object('id', s.id, 'nombre', s.nombre, 'activo', s.activo))
        from sucursales s
        where s.organizacion_id = ${organizationId}
      ), '[]'::jsonb) as sucursales
  `);
  return rows[0];
}
