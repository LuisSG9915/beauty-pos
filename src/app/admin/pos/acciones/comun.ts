import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { catMediosPago, membresias, promociones } from "@/db/schema/catalogs";
import { clavesIdempotencia, cortesCaja, detalleVentasMediosPagos, detalleVentasMembresias, detalleVentasPaquetes, detalleVentasProductos, detalleVentasServicios, movimientosCaja, paqueteUsos, ventas } from "@/db/schema/operations";
import { type InventoryDb } from "@/modules/inventory";
import { calcularDescuentoMembresia } from "@/modules/pos/membresias";
import { calcularDescuentoPromocion } from "@/modules/pos/promociones";

export type PosDb = InventoryDb;

export class PosOperationError extends Error {}

/**
 * Idempotencia dentro de la transacción: inserta la clave; si ya existía,
 * devuelve el resultado persistido del primer intento. Si la transacción hace
 * rollback, la fila desaparece y un reintento vuelve a ejecutar el trabajo.
 */
export async function registrarClaveIdempotencia(
  db: PosDb,
  input: { organizacionId: string; clave?: string; accion: string },
): Promise<{ repetida: boolean; resultado: Record<string, unknown> | null; claveId: string | null }> {
  if (!input.clave) return { repetida: false, resultado: null, claveId: null };
  const [inserted] = await db
    .insert(clavesIdempotencia)
    .values({ organizacionId: input.organizacionId, clave: input.clave, accion: input.accion })
    .onConflictDoNothing({ target: [clavesIdempotencia.organizacionId, clavesIdempotencia.clave] })
    .returning({ id: clavesIdempotencia.id });
  if (inserted) return { repetida: false, resultado: null, claveId: inserted.id };
  const [prev] = await db
    .select({ resultado: clavesIdempotencia.resultado })
    .from(clavesIdempotencia)
    .where(and(eq(clavesIdempotencia.organizacionId, input.organizacionId), eq(clavesIdempotencia.clave, input.clave)))
    .limit(1);
  return { repetida: true, resultado: prev?.resultado ?? null, claveId: null };
}

export async function recalcularVenta(db: PosDb, ventaId: string, userId: string | null) {
  const [servs, prods, packs, membs, ventaRows] = await Promise.all([
    db
      .select({ id: detalleVentasServicios.id, precio: detalleVentasServicios.precio, cantidad: detalleVentasServicios.cantidad })
      .from(detalleVentasServicios)
      .where(and(eq(detalleVentasServicios.ventaId, ventaId), eq(detalleVentasServicios.activo, true))),
    db
      .select({ precio: detalleVentasProductos.precio, cantidad: detalleVentasProductos.cantidad })
      .from(detalleVentasProductos)
      .where(and(eq(detalleVentasProductos.ventaId, ventaId), eq(detalleVentasProductos.activo, true))),
    db
      .select({ precio: detalleVentasPaquetes.precio, cantidad: detalleVentasPaquetes.cantidad })
      .from(detalleVentasPaquetes)
      .where(and(eq(detalleVentasPaquetes.ventaId, ventaId), eq(detalleVentasPaquetes.activo, true))),
    db
      .select({ precio: detalleVentasMembresias.precio, cantidad: detalleVentasMembresias.cantidad })
      .from(detalleVentasMembresias)
      .where(and(eq(detalleVentasMembresias.ventaId, ventaId), eq(detalleVentasMembresias.activo, true))),
    db
      .select({ descuento: ventas.descuento, promocionId: ventas.promocionId, membresiaId: ventas.membresiaId, organizacionId: ventas.organizacionId })
      .from(ventas)
      .where(eq(ventas.id, ventaId))
      .limit(1),
  ]);
  const venta = ventaRows[0];
  // Líneas de servicio cubiertas por una sesión de paquete: no suman al
  // subtotal (ya se pagaron por adelantado) pero siguen generando comisión.
  const servIds = servs.map((s) => s.id);
  const [usos, promoRows, membresiaRows] = await Promise.all([
    servIds.length
      ? db
          .select({ detalleVentaServicioId: paqueteUsos.detalleVentaServicioId })
          .from(paqueteUsos)
          .where(and(inArray(paqueteUsos.detalleVentaServicioId, servIds), eq(paqueteUsos.activo, true)))
      : Promise.resolve([]),
    venta?.promocionId
      ? db
          .select({ tipo: promociones.tipo, valor: promociones.valor, aplica: promociones.aplica })
          .from(promociones)
          .where(and(eq(promociones.id, venta.promocionId), eq(promociones.organizacionId, venta.organizacionId)))
          .limit(1)
      : Promise.resolve([]),
    venta?.membresiaId
      ? db
          .select({ descuentoPorcentaje: membresias.descuentoPorcentaje, aplica: membresias.aplica })
          .from(membresias)
          .where(and(eq(membresias.id, venta.membresiaId), eq(membresias.organizacionId, venta.organizacionId)))
          .limit(1)
      : Promise.resolve([]),
  ]);
  const cubiertas = new Set(usos.map((u) => u.detalleVentaServicioId));
  const subtotalServicios = servs
    .filter((line) => !cubiertas.has(line.id))
    .reduce((sum, line) => sum + Number(line.precio) * line.cantidad, 0);
  const subtotalProductos = prods.reduce((sum, line) => sum + Number(line.precio) * line.cantidad, 0);
  const subtotalPaquetes = packs.reduce((sum, line) => sum + Number(line.precio) * line.cantidad, 0);
  const subtotalMembresias = membs.reduce((sum, line) => sum + Number(line.precio) * line.cantidad, 0);
  const subtotal = subtotalServicios + subtotalProductos + subtotalPaquetes + subtotalMembresias;
  const descuento = venta ? Number(venta.descuento) : 0;
  // La promoción aplicada se reevalúa contra las líneas actuales: si el ticket
  // cambia, el descuento promocional se ajusta solo.
  const promo = promoRows[0];
  const descuentoPromocion = promo
    ? calcularDescuentoPromocion(
        { tipo: promo.tipo, valor: Number(promo.valor), aplica: promo.aplica },
        subtotalServicios,
        subtotalProductos,
      )
    : 0;
  // Ídem la membresía aplicada: porcentaje sobre el subtotal elegible
  // (servicios/productos según `aplica`; paquetes/membresías no descuentan).
  const membresia = membresiaRows[0];
  const descuentoMembresia = membresia
    ? calcularDescuentoMembresia(
        { descuentoPorcentaje: Number(membresia.descuentoPorcentaje), aplica: membresia.aplica },
        subtotalServicios,
        subtotalProductos,
      )
    : 0;
  const total = Math.max(subtotal - descuento - descuentoPromocion - descuentoMembresia, 0);
  await db
    .update(ventas)
    .set({
      subtotal: subtotal.toFixed(2),
      descuentoPromocion: descuentoPromocion.toFixed(2),
      descuentoMembresia: descuentoMembresia.toFixed(2),
      total: total.toFixed(2),
      updatedBy: userId,
    })
    .where(eq(ventas.id, ventaId));
  return { subtotal, total, lineasActivas: servs.length + prods.length + packs.length + membs.length };
}

export async function lockVentaEditable(db: PosDb, organizacionId: string, ventaId: string) {
  const [venta] = await db
    .select()
    .from(ventas)
    .where(and(eq(ventas.id, ventaId), eq(ventas.organizacionId, organizacionId), eq(ventas.activo, true)))
    .limit(1)
    .for("update");
  if (!venta || venta.estado !== "en_proceso") return null;
  return venta;
}

/**
 * Devolución con corte abierto: el dinero sale físicamente del cajón, así que
 * se registra un retiro en efectivo sobre el corte abierto de la sucursal para
 * que el esperado del cierre cuadre. Medio: el efectivo usado en la venta; si
 * no hubo, el primer medio en efectivo activo. Sin medio en efectivo no se
 * registra movimiento (la devolución documenta la salida igualmente).
 */
export async function registrarRetiroDevolucion(
  tx: PosDb,
  input: {
    organizacionId: string;
    sucursalId: string;
    ventaId: string;
    monto: number;
    notas: string;
    userId: string;
  },
) {
  const [corteAbierto] = await tx
    .select({ id: cortesCaja.id })
    .from(cortesCaja)
    .where(
      and(
        eq(cortesCaja.sucursalId, input.sucursalId),
        eq(cortesCaja.organizacionId, input.organizacionId),
        eq(cortesCaja.estado, "abierto"),
        eq(cortesCaja.activo, true),
      ),
    )
    .limit(1);
  if (!corteAbierto || input.monto <= 0) return;

  const [medioDeVenta] = await tx
    .select({ medioPagoId: detalleVentasMediosPagos.medioPagoId })
    .from(detalleVentasMediosPagos)
    .innerJoin(catMediosPago, eq(detalleVentasMediosPagos.medioPagoId, catMediosPago.id))
    .where(
      and(
        eq(detalleVentasMediosPagos.ventaId, input.ventaId),
        eq(detalleVentasMediosPagos.activo, true),
        eq(catMediosPago.categoria, "efectivo"),
      ),
    )
    .limit(1);
  const medioId =
    medioDeVenta?.medioPagoId ??
    (
      await tx
        .select({ id: catMediosPago.id })
        .from(catMediosPago)
        .where(
          and(
            eq(catMediosPago.organizacionId, input.organizacionId),
            eq(catMediosPago.categoria, "efectivo"),
            eq(catMediosPago.activo, true),
          ),
        )
        .limit(1)
    )[0]?.id;
  if (!medioId) return;

  await tx.insert(movimientosCaja).values({
    organizacionId: input.organizacionId,
    sucursalId: input.sucursalId,
    corteId: corteAbierto.id,
    medioPagoId: medioId,
    tipo: "retiro",
    monto: input.monto.toFixed(2),
    notas: input.notas,
    usuarioId: input.userId,
    createdBy: input.userId,
  });
}

export function safeAdminReturnTo(value: FormDataEntryValue | string | null | undefined, fallback: string) {
  const returnTo = String(value ?? "");
  return returnTo.startsWith("/admin/") && !returnTo.startsWith("//") ? returnTo : fallback;
}

export const lineaSchema = z.object({
  organizacionId: z.string().uuid(),
  ventaId: z.string().uuid(),
});

export const quitarSchema = lineaSchema.extend({ detalleId: z.string().uuid() });
