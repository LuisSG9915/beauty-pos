import { sql } from "drizzle-orm";

import type { getDatabase } from "@/db/client";

export type SucursalItem = {
  id: string;
  nombre: string;
  clave: string;
  direccion: string | null;
  telefono: string | null;
  correo: string | null;
  zonaHoraria: string | null;
  capacidadSinAsignar: number;
  exigirCorteParaCobrar: boolean;
  reservasOnline: boolean;
  reservasAutoConfirmar: boolean;
  reservasCancelacionHoras: number;
  reservasAnticipacionMinutos: number;
  reservasHorizonteDias: number;
  activo: boolean;
};
export type MiembroItem = { usuarioId: string; nombre: string; correo: string };
export type AsignacionItem = { usuarioId: string; sucursalId: string };
export type SucursalesRow = {
  sucursales: SucursalItem[];
  miembros: MiembroItem[];
  asignaciones: AsignacionItem[];
};

/**
 * Sucursales + equipo activo + asignaciones en UNA ronda con subselects jsonb
 * (una consulta, una conexión del pool).
 */
export async function cargarPantallaSucursales(
  db: Pick<ReturnType<typeof getDatabase>, "execute">,
  organizacionId: string,
): Promise<SucursalesRow | undefined> {
  const { rows } = await db.execute<SucursalesRow>(sql`
      select
        coalesce((
          select jsonb_agg(t) from (
            select
              s.id,
              s.nombre,
              s.clave,
              s.direccion,
              s.telefono,
              s.correo,
              s.zona_horaria as "zonaHoraria",
              s.capacidad_sin_asignar as "capacidadSinAsignar",
              s.exigir_corte_para_cobrar as "exigirCorteParaCobrar",
              s.reservas_online as "reservasOnline",
              s.reservas_auto_confirmar as "reservasAutoConfirmar",
              s.reservas_cancelacion_horas as "reservasCancelacionHoras",
              s.reservas_anticipacion_minutos as "reservasAnticipacionMinutos",
              s.reservas_horizonte_dias as "reservasHorizonteDias",
              s.activo
            from sucursales s
            where s.organizacion_id = ${organizacionId}
            order by s.nombre
          ) t
        ), '[]'::jsonb) as sucursales,
        coalesce((
          select jsonb_agg(t) from (
            select u.id as "usuarioId", u.nombre, u.correo
            from miembros_organizaciones mo
            join usuarios u on u.id = mo.usuario_id
            where mo.organizacion_id = ${organizacionId} and mo.estado = 'activo'
            order by u.nombre
          ) t
        ), '[]'::jsonb) as miembros,
        coalesce((
          select jsonb_agg(t) from (
            select rus.usuario_id as "usuarioId", rus.sucursal_id as "sucursalId"
            from rel_usuarios_sucursales rus
            where rus.organizacion_id = ${organizacionId}
          ) t
        ), '[]'::jsonb) as asignaciones
  `);
  return rows[0];
}
