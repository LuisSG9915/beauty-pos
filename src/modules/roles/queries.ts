import { sql } from "drizzle-orm";

import type { getDatabase } from "@/db/client";

export type RolesSqlRow = {
  roles: Array<{
    id: string;
    clave: string;
    nombre: string;
    esSistema: boolean;
    activo: boolean;
    permisoIds: string[];
    memberCount: number;
  }>;
  permisos: Array<{ id: string; clave: string; nombre: string; modulo: string }>;
};

/**
 * Roles (con sus permisos y conteo de miembros embebidos) + catálogo de
 * permisos activos en UNA sola consulta SQL.
 */
export async function cargarPantallaRoles(
  db: Pick<ReturnType<typeof getDatabase>, "execute">,
  organizationId: string,
): Promise<RolesSqlRow | undefined> {
  const { rows } = await db.execute<RolesSqlRow>(sql`
    select
      coalesce((
        select jsonb_agg(t) from (
          select
            r.id,
            r.clave,
            r.nombre,
            r.es_sistema as "esSistema",
            r.activo,
            coalesce((
              select jsonb_agg(rp.permiso_id)
              from rel_roles_permisos rp
              where rp.rol_id = r.id
            ), '[]'::jsonb) as "permisoIds",
            (
              select count(*)::int
              from rel_miembros_roles mr
              where mr.rol_id = r.id
            ) as "memberCount"
          from cat_roles r
          where r.organizacion_id = ${organizationId}
          order by r.nombre asc
        ) t
      ), '[]'::jsonb) as roles,
      coalesce((
        select jsonb_agg(t) from (
          select p.id, p.clave, p.nombre, p.modulo
          from cat_permisos p
          where p.activo = true
          order by p.modulo asc, p.clave asc
        ) t
      ), '[]'::jsonb) as permisos
  `);
  return rows[0];
}
