import { and, desc, eq, gte, isNull, lt, sql } from "drizzle-orm";

import { getDatabase } from "@/db/client";
import { catMediosPago } from "@/db/schema/catalogs";
import { usuarios } from "@/db/schema/core";
import { detalleVentasComisiones, detalleVentasServicios, liquidacionesComisiones, ventas } from "@/db/schema/operations";
import { servicios } from "@/db/schema/catalogs";

type Db = ReturnType<typeof getDatabase>;

/** Momento de la comisión: cobro confirmado, con fallback histórico explícito. */
const fechaComision = () => sql<Date>`coalesce(${ventas.cobradaAt}, ${ventas.createdAt})`;

export type FiltroComisiones = {
  organizacionId: string;
  sucursalId: string;
  /** Límites UTC del periodo sobre la fecha de cobro de la venta. */
  iniciaAt: Date;
  terminaAt: Date;
  usuarioId?: string;
};

export type ComisionPendienteRow = {
  id: string;
  usuarioId: string;
  profesional: string;
  servicio: string | null;
  ventaId: string;
  base: string;
  monto: string;
  fecha: Date;
};

/** Comisiones devengadas, activas y aún sin liquidar en el periodo. */
export async function listarComisionesPendientes(db: Db, filtro: FiltroComisiones): Promise<ComisionPendienteRow[]> {
  const fecha = fechaComision();
  return db
    .select({
      id: detalleVentasComisiones.id,
      usuarioId: detalleVentasComisiones.usuarioId,
      profesional: usuarios.nombre,
      servicio: servicios.nombre,
      ventaId: detalleVentasComisiones.ventaId,
      base: detalleVentasComisiones.base,
      monto: detalleVentasComisiones.monto,
      fecha,
    })
    .from(detalleVentasComisiones)
    .innerJoin(ventas, eq(detalleVentasComisiones.ventaId, ventas.id))
    .innerJoin(usuarios, eq(detalleVentasComisiones.usuarioId, usuarios.id))
    .leftJoin(detalleVentasServicios, eq(detalleVentasComisiones.detalleVentaServicioId, detalleVentasServicios.id))
    .leftJoin(servicios, eq(detalleVentasServicios.servicioId, servicios.id))
    .where(
      and(
        eq(ventas.organizacionId, filtro.organizacionId),
        eq(ventas.sucursalId, filtro.sucursalId),
        eq(ventas.activo, true),
        eq(detalleVentasComisiones.activo, true),
        isNull(detalleVentasComisiones.liquidacionId),
        gte(fecha, filtro.iniciaAt),
        lt(fecha, filtro.terminaAt),
        filtro.usuarioId ? eq(detalleVentasComisiones.usuarioId, filtro.usuarioId) : undefined,
      ),
    )
    .orderBy(usuarios.nombre, fecha);
}

export type LiquidacionRow = {
  id: string;
  profesional: string;
  periodoDesde: string;
  periodoHasta: string;
  total: string;
  medio: string;
  estado: string;
  notas: string | null;
  motivoReversion: string | null;
  createdAt: Date;
};

/** Historial de liquidaciones del periodo (por fecha de creación). */
export async function listarLiquidaciones(
  db: Db,
  filtro: Pick<FiltroComisiones, "organizacionId" | "sucursalId">,
): Promise<LiquidacionRow[]> {
  return db
    .select({
      id: liquidacionesComisiones.id,
      profesional: usuarios.nombre,
      periodoDesde: liquidacionesComisiones.periodoDesde,
      periodoHasta: liquidacionesComisiones.periodoHasta,
      total: liquidacionesComisiones.total,
      medio: catMediosPago.nombre,
      estado: liquidacionesComisiones.estado,
      notas: liquidacionesComisiones.notas,
      motivoReversion: liquidacionesComisiones.motivoReversion,
      createdAt: liquidacionesComisiones.createdAt,
    })
    .from(liquidacionesComisiones)
    .innerJoin(usuarios, eq(liquidacionesComisiones.usuarioId, usuarios.id))
    .innerJoin(catMediosPago, eq(liquidacionesComisiones.medioPagoId, catMediosPago.id))
    .where(
      and(
        eq(liquidacionesComisiones.organizacionId, filtro.organizacionId),
        eq(liquidacionesComisiones.sucursalId, filtro.sucursalId),
      ),
    )
    .orderBy(desc(liquidacionesComisiones.createdAt))
    .limit(50);
}

export type PendienteJson = Omit<ComisionPendienteRow, "fecha"> & { fecha: string };
export type LiquidacionJson = Omit<LiquidacionRow, "createdAt"> & { createdAt: string };
export type ComisionesSqlRow = {
  medios: Array<{ id: string; nombre: string; categoria: string }>;
  pendientes: PendienteJson[];
  liquidaciones: LiquidacionJson[];
};

/**
 * Medios de pago, comisiones pendientes del rango e historial de liquidaciones
 * (últimas 50) en UNA sola consulta SQL.
 */
export async function cargarPantallaComisiones(
  db: Db,
  input: { organizacionId: string; sucursalId: string; iniciaAt: Date; terminaAt: Date },
): Promise<ComisionesSqlRow | undefined> {
  const { organizacionId, sucursalId, iniciaAt, terminaAt } = input;
  const { rows } = await db.execute<ComisionesSqlRow>(sql`
    select
      coalesce((
        select jsonb_agg(t) from (
          select mp.id, mp.nombre, mp.categoria
          from cat_medios_pago mp
          where mp.organizacion_id = ${organizacionId} and mp.activo = true
          order by mp.nombre asc
        ) t
      ), '[]'::jsonb) as medios,
      coalesce((
        select jsonb_agg(t) from (
          select
            dvc.id,
            dvc.usuario_id as "usuarioId",
            u.nombre as profesional,
            s.nombre as servicio,
            dvc.venta_id as "ventaId",
            dvc.base::text as base,
            dvc.monto::text as monto,
            to_char(coalesce(v.cobrada_at, v.created_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as fecha
          from detalle_ventas_comisiones dvc
          join ventas v on v.id = dvc.venta_id
          join usuarios u on u.id = dvc.usuario_id
          left join detalle_ventas_servicios dvs on dvs.id = dvc.detalle_venta_servicio_id
          left join servicios s on s.id = dvs.servicio_id
          where v.organizacion_id = ${organizacionId}
            and v.sucursal_id = ${sucursalId}
            and v.activo = true
            and dvc.activo = true
            and dvc.liquidacion_id is null
            and coalesce(v.cobrada_at, v.created_at) >= ${iniciaAt}
            and coalesce(v.cobrada_at, v.created_at) < ${terminaAt}
          order by u.nombre asc, coalesce(v.cobrada_at, v.created_at) asc
        ) t
      ), '[]'::jsonb) as pendientes,
      coalesce((
        select jsonb_agg(t) from (
          select
            lc.id,
            u.nombre as profesional,
            lc.periodo_desde::text as "periodoDesde",
            lc.periodo_hasta::text as "periodoHasta",
            lc.total::text as total,
            mp.nombre as medio,
            lc.estado,
            lc.notas,
            lc.motivo_reversion as "motivoReversion",
            to_char(lc.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "createdAt"
          from liquidaciones_comisiones lc
          join usuarios u on u.id = lc.usuario_id
          join cat_medios_pago mp on mp.id = lc.medio_pago_id
          where lc.organizacion_id = ${organizacionId}
            and lc.sucursal_id = ${sucursalId}
          order by lc.created_at desc
          limit 50
        ) t
      ), '[]'::jsonb) as liquidaciones
  `);
  return rows[0];
}
