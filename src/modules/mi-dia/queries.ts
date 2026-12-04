import { sql } from "drizzle-orm";

import type { getDatabase } from "@/db/client";

export type MiDiaRow = {
  citas: Array<{
    id: string;
    fechaHora: string;
    duracionMinutos: number;
    estado: string;
    notas: string | null;
    totalEstimado: string;
    version: number;
    clienteId: string | null;
    clienteNombre: string | null;
    clienteNotas: string | null;
    ventaId: string | null;
    ventaEstado: string | null;
    servicios: string[];
    alergias: string | null;
  }>;
  propinasTotal: string;
  comisionesTotal: string;
};

/**
 * Una sola ronda SQL: citas del día del usuario con sus servicios y alergias
 * anidados en jsonb + totales de propinas y comisiones como subselects
 * escalares. El gate de expedientes.alergias_ver/privado se evalúa aquí, no en
 * la BD.
 */
export async function cargarMiDia(
  db: Pick<ReturnType<typeof getDatabase>, "execute">,
  input: {
    organizacionId: string;
    sucursalId: string;
    usuarioId: string;
    iniciaAt: Date;
    terminaAt: Date;
    puedeVerAlergias: boolean;
    puedeAlergiaPrivada: boolean;
  },
): Promise<MiDiaRow | undefined> {
  const { organizacionId, sucursalId, usuarioId, iniciaAt, terminaAt, puedeVerAlergias, puedeAlergiaPrivada } = input;
  const { rows } = await db.execute<MiDiaRow>(sql`
    select
      coalesce((
        select jsonb_agg(jsonb_build_object(
            'id', c.id,
            'fechaHora', to_char(c.fecha_hora at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
            'duracionMinutos', c.duracion_minutos,
            'estado', c.estado,
            'notas', c.notas,
            'totalEstimado', c.total_estimado::text,
            'version', c.version,
            'clienteId', c.cliente_id,
            'clienteNombre', cl.nombre,
            'clienteNotas', cl.notas_operativas,
            'ventaId', v.id,
            'ventaEstado', v.estado,
            'servicios', coalesce((
              select jsonb_agg(s.nombre)
                from detalle_citas_servicios dcs
                join servicios s on dcs.servicio_id = s.id
               where dcs.cita_id = c.id and dcs.activo
            ), '[]'::jsonb),
            'alergias', case when ${puedeVerAlergias} then (
              select string_agg(coalesce(f.notas, f.formula), ' · ')
                from clientes_fichas_tecnicas f
               where f.organizacion_id = ${organizacionId} and f.tipo = 'alergia'
                 and f.activo and f.cliente_id = c.cliente_id
                 and (not f.privada or ${puedeAlergiaPrivada})
            ) end
          ) order by c.fecha_hora)
          from citas c
          left join clientes cl on c.cliente_id = cl.id
          left join ventas v on v.cita_id = c.id and v.activo
         where c.organizacion_id = ${organizacionId}
           and c.sucursal_id = ${sucursalId}
           and c.usuario_id = ${usuarioId}
           and c.activo
           and c.fecha_hora >= ${iniciaAt}
           and c.fecha_hora < ${terminaAt}
      ), '[]'::jsonb) as citas,
      (select coalesce(sum(dvp.monto), 0)::text
        from detalle_ventas_propinas dvp
        join ventas v on dvp.venta_id = v.id
       where dvp.usuario_id = ${usuarioId} and dvp.activo
         and v.organizacion_id = ${organizacionId}
         and v.sucursal_id = ${sucursalId}
         and v.activo
         and coalesce(v.cobrada_at, v.created_at) >= ${iniciaAt}
         and coalesce(v.cobrada_at, v.created_at) < ${terminaAt}
      ) as "propinasTotal",
      (select coalesce(sum(dvc.monto), 0)::text
        from detalle_ventas_comisiones dvc
        join ventas v on dvc.venta_id = v.id
       where dvc.usuario_id = ${usuarioId} and dvc.activo
         and v.organizacion_id = ${organizacionId}
         and v.sucursal_id = ${sucursalId}
         and v.activo
         and coalesce(v.cobrada_at, v.created_at) >= ${iniciaAt}
         and coalesce(v.cobrada_at, v.created_at) < ${terminaAt}
      ) as "comisionesTotal"
  `);
  return rows[0];
}
