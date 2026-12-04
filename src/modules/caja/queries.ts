import { sql } from "drizzle-orm";

import type { getDatabase } from "@/db/client";

export type CajaRow = {
  exigirCorteParaCobrar: boolean | null;
  corteAbierto: {
    id: string;
    fondoInicial: string;
    createdAt: string;
    notas: string | null;
  } | null;
  medios: Array<{ id: string; nombre: string; categoria: string }>;
  historial: Array<{
    id: string;
    fondoInicial: string;
    createdAt: string;
    cerradoAt: string | null;
    notas: string | null;
    abiertoPor: string | null;
    detalles: Array<{
      medioNombre: string;
      esperado: string;
      contado: string;
      diferencia: string;
    }>;
    ventasCount: number;
    ventasTotal: string;
    propinas: string;
    comisionesTotal: string;
  }>;
  ventasDelCorte: number;
  movimientosTurno: Array<{
    id: string;
    tipo: string;
    monto: string;
    notas: string | null;
    createdAt: string;
    medioNombre: string;
    usuarioNombre: string;
  }>;
};

/**
 * Toda la pantalla de caja en UNA ronda SQL (antes 9 consultas). El CTE
 * `corte_abierto` evita repetir el subselect del turno vigente; el historial
 * lleva sus detalles y totales anidados en jsonb por corte.
 * En corte abierto solo se cuentan ventas: mostrar importes rompería el cierre
 * ciego. Los movimientos del turno se listan sin sumarlos al esperado visible.
 */
export async function cargarPantallaCaja(
  db: Pick<ReturnType<typeof getDatabase>, "execute">,
  input: { organizacionId: string; sucursalId: string },
): Promise<CajaRow | undefined> {
  const { organizacionId, sucursalId } = input;
  const { rows } = await db.execute<CajaRow>(sql`
    with corte_abierto as materialized (
      select cc.id, cc.fondo_inicial, cc.created_at, cc.notas
        from cortes_caja cc
       where cc.sucursal_id = ${sucursalId}
         and cc.estado = 'abierto'
         and cc.activo
       limit 1
    ),
    -- Materializa los 10 cortes recientes ANTES de los agregados: sin esto,
    -- Cockroach evalúa los subselects de ventas sobre todo el historial de
    -- cortes de la sucursal y aplica el top-k al final.
    ultimos_cortes as materialized (
      select cc.id, cc.fondo_inicial, cc.created_at, cc.cerrado_at, cc.notas,
             u.nombre as abierto_por
        from cortes_caja cc
        left join usuarios u on cc.usuario_id = u.id
       where cc.sucursal_id = ${sucursalId}
         and cc.estado = 'cerrado'
         and cc.activo
       order by cc.cerrado_at desc
       limit 10
    )
    select
      (select s.exigir_corte_para_cobrar from sucursales s
        where s.id = ${sucursalId}) as "exigirCorteParaCobrar",
      (select jsonb_build_object(
          'id', ca.id,
          'fondoInicial', ca.fondo_inicial::text,
          'createdAt', to_char(ca.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
          'notas', ca.notas)
        from corte_abierto ca) as "corteAbierto",
      coalesce((
        select jsonb_agg(jsonb_build_object('id', mp.id, 'nombre', mp.nombre, 'categoria', mp.categoria)
          order by mp.nombre)
          from cat_medios_pago mp
         where mp.organizacion_id = ${organizacionId} and mp.activo
      ), '[]'::jsonb) as medios,
      coalesce((
        select jsonb_agg(t) from (
          select
            uc.id,
            uc.fondo_inicial::text as "fondoInicial",
            to_char(uc.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "createdAt",
            case when uc.cerrado_at is null then null
                 else to_char(uc.cerrado_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') end as "cerradoAt",
            uc.notas,
            uc.abierto_por as "abiertoPor",
            coalesce((
              select jsonb_agg(jsonb_build_object(
                  'medioNombre', mp.nombre,
                  'esperado', dc.esperado::text,
                  'contado', dc.contado::text,
                  'diferencia', dc.diferencia::text))
                from detalle_cortes dc
                join cat_medios_pago mp on dc.medio_pago_id = mp.id
               where dc.corte_id = uc.id
            ), '[]'::jsonb) as detalles,
            agg."ventasCount",
            agg."ventasTotal",
            agg.propinas,
            (select coalesce(sum(dvc.monto), 0)::text
               from detalle_ventas_comisiones dvc
               join ventas v on dvc.venta_id = v.id
              where v.corte_id = uc.id and dvc.activo) as "comisionesTotal"
          from ultimos_cortes uc
          -- Una sola pasada por ventas por corte: antes eran 3 subselects
          -- correlacionados que el optimizador encadenaba como 3 lookup joins.
          cross join lateral (
            select count(*)::int as "ventasCount",
                   coalesce(sum(v.total), 0)::text as "ventasTotal",
                   coalesce(sum(v.propina), 0)::text as propinas
              from ventas v
             where v.corte_id = uc.id and v.estado = 'completada' and v.activo
          ) agg
          order by uc.cerrado_at desc
        ) t
      ), '[]'::jsonb) as historial,
      coalesce((
        select count(*)::int from ventas v
         where v.corte_id = (select id from corte_abierto)
           and v.estado = 'completada' and v.activo
      ), 0) as "ventasDelCorte",
      coalesce((
        select jsonb_agg(jsonb_build_object(
            'id', mc.id,
            'tipo', mc.tipo,
            'monto', mc.monto::text,
            'notas', mc.notas,
            'createdAt', to_char(mc.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
            'medioNombre', mp.nombre,
            'usuarioNombre', u.nombre)
          order by mc.created_at desc)
          from movimientos_caja mc
          join cat_medios_pago mp on mc.medio_pago_id = mp.id
          join usuarios u on mc.usuario_id = u.id
         where mc.corte_id = (select id from corte_abierto)
      ), '[]'::jsonb) as "movimientosTurno"
`);
  return rows[0];
}
