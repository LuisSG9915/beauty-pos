import { sql } from "drizzle-orm";

import type { getDatabase } from "@/db/client";
import type { FichaFotoDetalle, FichaInsumo } from "@/db/schema/operations";

export type ClienteJson = {
  id: string;
  nombre: string;
  apellido_paterno: string | null;
  apellido_materno: string | null;
  telefono: string | null;
  correo: string | null;
  notas_operativas: string | null;
  rfc: string | null;
  regimen_fiscal: string | null;
};
export type CitaExpediente = {
  id: string;
  fechaHora: string;
  estado: string;
  total: string;
  notas: string | null;
  ventaId: string | null;
};
export type VentaExpediente = { id: string; fecha: string; estado: string; total: string; propina: string };
export type FichaExpediente = {
  id: string;
  tipo: string;
  formula: string | null;
  insumos: FichaInsumo[];
  tiempoPoseMinutos: number | null;
  notas: string | null;
  privada: boolean;
  fotos: string[];
  fotosDetalle: FichaFotoDetalle[];
  createdAt: string;
  servicioNombre: string | null;
  autorNombre: string | null;
};
export type ConsentimientoExpediente = {
  id: string;
  titulo: string;
  contenido: string;
  firmadoPor: string | null;
  respuesta: string;
  createdAt: string;
  servicioNombre: string | null;
  autorNombre: string | null;
};
export type ExpedienteRow = {
  cliente: ClienteJson | null;
  citas: CitaExpediente[];
  ventas: VentaExpediente[];
  fichas: FichaExpediente[];
  consentimientos: ConsentimientoExpediente[];
};

// El contenido sensible se excluye a nivel de consulta: las entradas
// privadas requieren `expedientes.privado` y las alergias
// `expedientes.alergias_ver`. Es exactamente el mismo predicado que antes,
// ahora evaluado dentro del SQL fusionado.
export async function cargarExpedienteCliente(
  db: Pick<ReturnType<typeof getDatabase>, "execute">,
  input: { organizacionId: string; clienteId: string; puedePrivado: boolean; puedeAlergias: boolean },
): Promise<ExpedienteRow | undefined> {
  const { organizacionId, clienteId, puedePrivado, puedeAlergias } = input;
  const fichaFilter =
    !puedePrivado && !puedeAlergias
      ? sql` and not f.privada and f.tipo <> 'alergia'`
      : !puedePrivado
        ? sql` and not f.privada`
        : !puedeAlergias
          ? sql` and (f.privada or f.tipo <> 'alergia')`
          : sql``;

  // Una sola ronda: la ficha del cliente + sus historiales como subselects
  // jsonb (antes eran 5 consultas repartidas en 2 rondas secuenciales). El
  // `ventaId` por cita sale de `ventas_cita_idx` vía join lateral limitado a 1.
  const { rows } = await db.execute<ExpedienteRow>(sql`
    select
      to_jsonb(c) as cliente,
      coalesce((
        select jsonb_agg(t) from (
          select
            ci.id,
            to_char(ci.fecha_hora at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "fechaHora",
            ci.estado,
            ci.total_estimado::text as total,
            ci.notas,
            vv.venta_id as "ventaId"
          from citas ci
          left join lateral (
            select v.id as venta_id from ventas v
             where v.cita_id = ci.id and v.activo and v.estado = 'completada'
             order by v.cobrada_at desc nulls last
             limit 1
          ) vv on true
          where ci.cliente_id = c.id and ci.organizacion_id = ${organizacionId} and ci.activo
          order by ci.fecha_hora desc
          limit 50
        ) t
      ), '[]'::jsonb) as citas,
      coalesce((
        select jsonb_agg(t) from (
          select
            v.id,
            to_char(coalesce(v.cobrada_at, v.created_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as fecha,
            v.estado,
            v.total::text as total,
            v.propina::text as propina
          from ventas v
          where v.cliente_id = c.id and v.organizacion_id = ${organizacionId} and v.activo
          order by coalesce(v.cobrada_at, v.created_at) desc
          limit 50
        ) t
      ), '[]'::jsonb) as ventas,
      coalesce((
        select jsonb_agg(t) from (
          select
            f.id,
            f.tipo,
            f.formula,
            f.insumos,
            f.tiempo_pose_minutos as "tiempoPoseMinutos",
            f.notas,
            f.privada,
            f.fotos,
            f.fotos_detalle as "fotosDetalle",
            to_char(f.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "createdAt",
            s.nombre as "servicioNombre",
            u.nombre as "autorNombre"
          from clientes_fichas_tecnicas f
          left join servicios s on s.id = f.servicio_id
          left join usuarios u on u.id = f.usuario_id
          where f.cliente_id = c.id and f.organizacion_id = ${organizacionId} and f.activo
            ${fichaFilter}
          order by f.created_at desc
        ) t
      ), '[]'::jsonb) as fichas,
      coalesce((
        select jsonb_agg(t) from (
          select
            co.id,
            co.titulo,
            co.contenido,
            co.firmado_por as "firmadoPor",
            co.respuesta,
            to_char(co.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "createdAt",
            s.nombre as "servicioNombre",
            u.nombre as "autorNombre"
          from clientes_consentimientos co
          left join servicios s on s.id = co.servicio_id
          left join usuarios u on u.id = co.usuario_id
          where co.cliente_id = c.id and co.organizacion_id = ${organizacionId} and co.activo
          order by co.created_at desc
        ) t
      ), '[]'::jsonb) as consentimientos
    from clientes c
    where c.id = ${clienteId} and c.organizacion_id = ${organizacionId} and c.activo
    limit 1
  `);
  return rows[0];
}
