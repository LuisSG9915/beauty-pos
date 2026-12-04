"use server";

import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDatabase } from "@/db/client";
import { withDbRetry } from "@/db/retry";
import { catMediosPago } from "@/db/schema/catalogs";
import { anticipos, citas, clienteMembresias, clientePaquetes, cortesCaja, detalleDevoluciones, detalleVentasComisiones, detalleVentasMediosPagos, detalleVentasMembresias, detalleVentasPaquetes, detalleVentasProductos, detalleVentasPropinas, detalleVentasServicios, devoluciones, movimientosCaja, paqueteUsos, ventas } from "@/db/schema/operations";
import { actionError, actionSuccess, parseWithSchema, type ActionState } from "@/lib/action-state";
import { auditEvent } from "@/lib/audit";
import { canAccessBranch, checkPermission } from "@/lib/auth/authorization";
import { applyInventoryMovement } from "@/modules/inventory";
import { motivoBloqueoCancelacion } from "@/modules/pos/cancelacion";
import { resolverLineasDevolucion } from "@/modules/pos/devoluciones";
import { PosOperationError, registrarRetiroDevolucion } from "@/app/admin/pos/acciones/comun";

const cancelarVentaSchema = z.object({
  organizacionId: z.string().uuid(),
  ventaId: z.string().uuid(),
  motivo: z.string().trim().min(3, "Indica el motivo de la cancelación.").max(500),
});

/**
 * Cancela una venta cobrada generando documentos compensatorios: la venta
 * queda en estado "cancelada" (nunca se borra ni se editan sus líneas), se
 * registra la devolución con sus líneas, se revierte el stock de productos,
 * se anulan comisiones/propinas devengadas y la cita vuelve a "en_proceso"
 * para permitir un nuevo cobro. Los insumos consumidos NO regresan al stock
 * (físicamente ya se utilizaron); quedan en el historial de movimientos.
 */
export async function cancelarVentaCobrada(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(cancelarVentaSchema, Object.fromEntries(formData.entries()), "Revisa el motivo de cancelación.");
  if (!parsed.success) return parsed.state;
  const input = parsed.data;

  const access = await checkPermission(input.organizacionId, "ventas.cancelar");
  if (!access) return actionError("No tienes permiso para cancelar ventas.");
  const { user } = access;
  const db = getDatabase();

  let outcome: ActionState;
  try {
    outcome = await withDbRetry(() =>
      db.transaction(async (tx): Promise<ActionState> => {
        const [venta] = await tx
          .select()
          .from(ventas)
          .where(and(eq(ventas.id, input.ventaId), eq(ventas.organizacionId, input.organizacionId), eq(ventas.activo, true)))
          .limit(1)
          .for("update");
        if (!venta) return actionError("La venta no existe.");
        if (venta.estado !== "completada") {
          return actionError(venta.estado === "cancelada" ? "La venta ya fue cancelada." : "Solo se cancelan ventas cobradas.");
        }
        if (!canAccessBranch(access, venta.sucursalId)) {
          return actionError("La venta pertenece a otra sucursal.");
        }
        if (venta.corteId) {
          const [corte] = await tx
            .select({ estado: cortesCaja.estado })
            .from(cortesCaja)
            .where(eq(cortesCaja.id, venta.corteId))
            .limit(1);
          if (corte?.estado === "cerrado") {
            return actionError("La venta pertenece a un corte ya cerrado. Registra la devolución como movimiento de caja.");
          }
        }

        const montoDevuelto = Math.round((Number(venta.total) + Number(venta.propina)) * 100) / 100;
        // Lo que saldrá del cajón = lo cobrado en el momento de la venta (los
        // pagos registrados). Si un anticipo cubrió parte, ese dinero ya estaba
        // en caja desde el depósito y vuelve a quedar vigente, no se re-entrega.
        const pagosVenta = await tx
          .select({ monto: detalleVentasMediosPagos.monto })
          .from(detalleVentasMediosPagos)
          .where(and(eq(detalleVentasMediosPagos.ventaId, venta.id), eq(detalleVentasMediosPagos.activo, true)));
        const montoRetiro = Math.round(pagosVenta.reduce((s, p) => s + Number(p.monto), 0) * 100) / 100;

        const [lineasServicios, lineasProductos, lineasPaquetes, lineasMembresias, usosVenta] = await Promise.all([
          tx
            .select({ id: detalleVentasServicios.id, cantidad: detalleVentasServicios.cantidad, precio: detalleVentasServicios.precio })
            .from(detalleVentasServicios)
            .where(and(eq(detalleVentasServicios.ventaId, venta.id), eq(detalleVentasServicios.activo, true))),
          tx
            .select({ id: detalleVentasProductos.id, productoId: detalleVentasProductos.productoId, cantidad: detalleVentasProductos.cantidad, precio: detalleVentasProductos.precio })
            .from(detalleVentasProductos)
            .where(and(eq(detalleVentasProductos.ventaId, venta.id), eq(detalleVentasProductos.activo, true))),
          tx
            .select({ id: detalleVentasPaquetes.id, cantidad: detalleVentasPaquetes.cantidad, precio: detalleVentasPaquetes.precio })
            .from(detalleVentasPaquetes)
            .where(and(eq(detalleVentasPaquetes.ventaId, venta.id), eq(detalleVentasPaquetes.activo, true))),
          tx
            .select({ id: detalleVentasMembresias.id, membresiaId: detalleVentasMembresias.membresiaId, cantidad: detalleVentasMembresias.cantidad, precio: detalleVentasMembresias.precio })
            .from(detalleVentasMembresias)
            .where(and(eq(detalleVentasMembresias.ventaId, venta.id), eq(detalleVentasMembresias.activo, true))),
          tx
            .select({ id: paqueteUsos.id, clientePaqueteId: paqueteUsos.clientePaqueteId, cantidad: paqueteUsos.cantidad })
            .from(paqueteUsos)
            .where(and(eq(paqueteUsos.ventaId, venta.id), eq(paqueteUsos.activo, true))),
        ]);

        // No se puede cancelar la compra de un paquete que ya consumió
        // sesiones en otra venta; primero se resuelven esos usos.
        const paquetesComprados = await tx
          .select({ id: clientePaquetes.id })
          .from(clientePaquetes)
          .where(and(eq(clientePaquetes.ventaId, venta.id), eq(clientePaquetes.organizacionId, input.organizacionId), ne(clientePaquetes.estado, "cancelado"), eq(clientePaquetes.activo, true)));
        let bloqueoPaquete = false;
        if (paquetesComprados.length > 0) {
          const [usoExterno] = await tx
            .select({ id: paqueteUsos.id })
            .from(paqueteUsos)
            .where(and(inArray(paqueteUsos.clientePaqueteId, paquetesComprados.map((p) => p.id)), eq(paqueteUsos.activo, true), ne(paqueteUsos.ventaId, venta.id)))
            .limit(1);
          bloqueoPaquete = Boolean(usoExterno);
        }

        // Ídem membresías: si el beneficio ya se aplicó en otra venta
        // cobrada del mismo cliente, cancelar la compra dejaría ese
        // descuento "gratis". Primero se resuelve esa venta.
        const membresiasCompradas = await tx
          .select({ id: clienteMembresias.id, membresiaId: clienteMembresias.membresiaId })
          .from(clienteMembresias)
          .where(and(eq(clienteMembresias.ventaId, venta.id), eq(clienteMembresias.organizacionId, input.organizacionId), ne(clienteMembresias.estado, "cancelado"), eq(clienteMembresias.activo, true)));
        let bloqueoMembresia = false;
        if (membresiasCompradas.length > 0 && venta.clienteId) {
          const [aplicadaEnOtra] = await tx
            .select({ id: ventas.id })
            .from(ventas)
            .where(and(inArray(ventas.membresiaId, membresiasCompradas.map((m) => m.membresiaId)), eq(ventas.clienteId, venta.clienteId), eq(ventas.estado, "completada"), eq(ventas.activo, true), ne(ventas.id, venta.id)))
            .limit(1);
          bloqueoMembresia = Boolean(aplicadaEnOtra);
        }
        const motivo = motivoBloqueoCancelacion({
          paqueteTieneUsosExternos: bloqueoPaquete,
          membresiaTieneAplicacionExterna: bloqueoMembresia,
        });
        if (motivo) return actionError(motivo);

        // Todas las validaciones que pueden rechazar la cancelación terminan
        // antes de crear la devolución. Así un `return actionError(...)` dentro
        // de la transacción no confirma un documento parcial.
        const [devolucion] = await tx
          .insert(devoluciones)
          .values({
            organizacionId: input.organizacionId,
            sucursalId: venta.sucursalId,
            ventaId: venta.id,
            monto: montoDevuelto.toFixed(2),
            motivo: input.motivo,
            usuarioId: user.id,
            createdBy: user.id,
          })
          .returning({ id: devoluciones.id });

        for (const linea of lineasServicios) {
          await tx.insert(detalleDevoluciones).values({
            devolucionId: devolucion.id,
            tipo: "servicio",
            detalleId: linea.id,
            cantidad: String(linea.cantidad),
            monto: (Number(linea.precio) * linea.cantidad).toFixed(2),
          });
        }
        for (const linea of lineasProductos) {
          await tx.insert(detalleDevoluciones).values({
            devolucionId: devolucion.id,
            tipo: "producto",
            detalleId: linea.id,
            cantidad: String(linea.cantidad),
            monto: (Number(linea.precio) * linea.cantidad).toFixed(2),
          });
          const outcomeStock = await applyInventoryMovement(tx, {
            organizacionId: input.organizacionId,
            sucursalId: venta.sucursalId,
            productoId: linea.productoId,
            ventaId: venta.id,
            tipo: "devolucion",
            cantidad: linea.cantidad,
            notas: `Devolución por cancelación de venta`,
            userId: user.id,
          });
          if (!outcomeStock.success) throw new PosOperationError(outcomeStock.error ?? "No se pudo revertir el stock.");
        }
        for (const linea of lineasPaquetes) {
          await tx.insert(detalleDevoluciones).values({
            devolucionId: devolucion.id,
            tipo: "paquete",
            detalleId: linea.id,
            cantidad: String(linea.cantidad),
            monto: (Number(linea.precio) * linea.cantidad).toFixed(2),
          });
        }
        for (const linea of lineasMembresias) {
          await tx.insert(detalleDevoluciones).values({
            devolucionId: devolucion.id,
            tipo: "membresia",
            detalleId: linea.id,
            cantidad: String(linea.cantidad),
            monto: (Number(linea.precio) * linea.cantidad).toFixed(2),
          });
        }

        // Sesiones consumidas en esta venta regresan al saldo del cliente.
        for (const uso of usosVenta) {
          await tx.update(paqueteUsos).set({ activo: false, updatedBy: user.id }).where(eq(paqueteUsos.id, uso.id));
          const [saldo] = await tx
            .select({ sesionesRestantes: clientePaquetes.sesionesRestantes })
            .from(clientePaquetes)
            .where(eq(clientePaquetes.id, uso.clientePaqueteId))
            .limit(1)
            .for("update");
          if (saldo) {
            await tx
              .update(clientePaquetes)
              .set({ sesionesRestantes: saldo.sesionesRestantes + uso.cantidad, estado: "vigente", updatedBy: user.id })
              .where(eq(clientePaquetes.id, uso.clientePaqueteId));
          }
        }
        // Los paquetes comprados en esta venta se cancelan (sin usos: el guard
        // de arriba garantiza que ninguno consumió sesiones fuera de la venta).
        if (paquetesComprados.length > 0) {
          await tx
            .update(clientePaquetes)
            .set({ estado: "cancelado", sesionesRestantes: 0, updatedBy: user.id })
            .where(inArray(clientePaquetes.id, paquetesComprados.map((p) => p.id)));
        }
        // Las membresías compradas en esta venta se cancelan: dejan de dar
        // beneficio en ventas futuras (las ya cobradas conservan su total).
        if (membresiasCompradas.length > 0) {
          await tx
            .update(clienteMembresias)
            .set({ estado: "cancelado", updatedBy: user.id })
            .where(inArray(clienteMembresias.id, membresiasCompradas.map((m) => m.id)));
        }

        // Comisiones y propinas devengadas quedan anuladas (trazabilidad: las
        // filas siguen existiendo con activo=false, no se borran).
        await tx
          .update(detalleVentasComisiones)
          .set({ activo: false, updatedBy: user.id })
          .where(eq(detalleVentasComisiones.ventaId, venta.id));
        await tx
          .update(detalleVentasPropinas)
          .set({ activo: false, updatedBy: user.id })
          .where(eq(detalleVentasPropinas.ventaId, venta.id));

        // La devolución sale del cajón si hay un corte abierto.
        await registrarRetiroDevolucion(tx, {
          organizacionId: input.organizacionId,
          sucursalId: venta.sucursalId,
          ventaId: venta.id,
          monto: montoRetiro,
          notas: `Devolución por cancelación de venta`,
          userId: user.id,
        });

        // Anticipos que se aplicaron a esta venta vuelven a vigente: el crédito
        // sigue en la cita para re-cobro o devolución manual.
        await tx
          .update(anticipos)
          .set({ estado: "vigente", ventaId: null, updatedBy: user.id })
          .where(and(eq(anticipos.ventaId, venta.id), eq(anticipos.estado, "aplicado")));

        await tx
          .update(ventas)
          .set({ estado: "cancelada", updatedBy: user.id })
          .where(eq(ventas.id, venta.id));

        // La cita vuelve a "en_proceso" para poder re-cobrarla si fue un error.
        if (venta.citaId) {
          await tx
            .update(citas)
            .set({ estado: "en_proceso", updatedBy: user.id })
            .where(and(eq(citas.id, venta.citaId), eq(citas.estado, "completada")));
        }

        await auditEvent(tx, {
          organizacionId: input.organizacionId,
          sucursalId: venta.sucursalId,
          usuarioId: user.id,
          accion: "venta.cancelada",
          entidad: "venta",
          entidadId: venta.id,
          detalle: { montoDevuelto, motivo: input.motivo, devolucionId: devolucion.id },
        });
        return actionSuccess("Venta cancelada y devolución registrada.", { ventaId: venta.id });
      }),
    );
  } catch (error) {
    if (error instanceof PosOperationError) return actionError(error.message);
    console.error("cancelarVentaCobrada", error);
    return actionError("No se pudo cancelar la venta. Intenta de nuevo.");
  }

  if (outcome.success) {
    revalidatePath("/admin/pos");
    revalidatePath("/admin/agenda");
    revalidatePath("/admin/inventario");
    revalidatePath("/admin/caja");
  }
  return outcome;
}

const reactivarVentaSchema = z.object({
  organizacionId: z.string().uuid(),
  ventaId: z.string().uuid(),
});

/**
 * Revierte una cancelación de venta cobrada: la venta vuelve a "completada",
 * se re-consumen inventario y caja, se reactivan comisiones/propinas y
 * sesiones de paquete, y los anticipos vuelven a aplicados. Falla si el corte
 * de la venta ya está cerrado (no se puede reabrir la caja).
 */
export async function reactivarVenta(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(reactivarVentaSchema, Object.fromEntries(formData.entries()), "Revisa la venta.");
  if (!parsed.success) return parsed.state;
  const input = parsed.data;

  const access = await checkPermission(input.organizacionId, "ventas.cancelar");
  if (!access) return actionError("No tienes permiso para reactivar ventas.");
  const { user } = access;
  const db = getDatabase();

  let outcome: ActionState;
  try {
    outcome = await withDbRetry(() =>
      db.transaction(async (tx): Promise<ActionState> => {
        const [venta] = await tx
          .select()
          .from(ventas)
          .where(and(eq(ventas.id, input.ventaId), eq(ventas.organizacionId, input.organizacionId), eq(ventas.activo, true)))
          .limit(1)
          .for("update");
        if (!venta) return actionError("La venta no existe.");
        if (venta.estado !== "cancelada") {
          return actionError(venta.estado === "completada" ? "La venta ya está activa." : "Solo se reactivan ventas canceladas.");
        }
        if (!canAccessBranch(access, venta.sucursalId)) {
          return actionError("La venta pertenece a otra sucursal.");
        }
        if (venta.corteId) {
          const [corte] = await tx
            .select({ estado: cortesCaja.estado })
            .from(cortesCaja)
            .where(eq(cortesCaja.id, venta.corteId))
            .limit(1);
          if (corte?.estado === "cerrado") {
            return actionError("La venta pertenece a un corte ya cerrado. No se puede deshacer la cancelación.");
          }
        }

        // Stock: re-consumir productos (cancel los devolvió al inventario).
        const lineasProductos = await tx
          .select({ productoId: detalleVentasProductos.productoId, cantidad: detalleVentasProductos.cantidad })
          .from(detalleVentasProductos)
          .where(and(eq(detalleVentasProductos.ventaId, venta.id), eq(detalleVentasProductos.activo, true)));
        for (const linea of lineasProductos) {
          const outcomeStock = await applyInventoryMovement(tx, {
            organizacionId: input.organizacionId,
            sucursalId: venta.sucursalId,
            productoId: linea.productoId,
            ventaId: venta.id,
            tipo: "venta",
            cantidad: linea.cantidad,
            notas: "Reactivación de venta cancelada",
            userId: user.id,
          });
          if (!outcomeStock.success) throw new PosOperationError(outcomeStock.error ?? "No se pudo re-consumir el stock.");
        }

        // Caja: si hay corte abierto, registrar un ingreso compensatorio.
        const pagosVenta = await tx
          .select({ monto: detalleVentasMediosPagos.monto })
          .from(detalleVentasMediosPagos)
          .where(and(eq(detalleVentasMediosPagos.ventaId, venta.id), eq(detalleVentasMediosPagos.activo, true)));
        const montoRetiro = Math.round(pagosVenta.reduce((s, p) => s + Number(p.monto), 0) * 100) / 100;
        const [corteAbierto] = await tx
          .select({ id: cortesCaja.id })
          .from(cortesCaja)
          .where(
            and(
              eq(cortesCaja.sucursalId, venta.sucursalId),
              eq(cortesCaja.organizacionId, input.organizacionId),
              eq(cortesCaja.estado, "abierto"),
              eq(cortesCaja.activo, true),
            ),
          )
          .limit(1);
        if (corteAbierto && montoRetiro > 0) {
          // medio: usar el primer medio en efectivo de la venta o el primero activo
          const [medioDeVenta] = await tx
            .select({ medioPagoId: detalleVentasMediosPagos.medioPagoId })
            .from(detalleVentasMediosPagos)
            .innerJoin(catMediosPago, eq(detalleVentasMediosPagos.medioPagoId, catMediosPago.id))
            .where(
              and(
                eq(detalleVentasMediosPagos.ventaId, venta.id),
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
                    eq(catMediosPago.activo, true),
                  ),
                )
                .limit(1)
            )[0]?.id;
          if (medioId) {
            await tx.insert(movimientosCaja).values({
              organizacionId: input.organizacionId,
              sucursalId: venta.sucursalId,
              corteId: corteAbierto.id,
              medioPagoId: medioId,
              tipo: "ingreso",
              monto: montoRetiro.toFixed(2),
              notas: "Reactivación de venta cancelada",
              usuarioId: user.id,
              createdBy: user.id,
            });
          }
        }

        // Comisiones y propinas: reactivar.
        await tx
          .update(detalleVentasComisiones)
          .set({ activo: true, updatedBy: user.id })
          .where(eq(detalleVentasComisiones.ventaId, venta.id));
        await tx
          .update(detalleVentasPropinas)
          .set({ activo: true, updatedBy: user.id })
          .where(eq(detalleVentasPropinas.ventaId, venta.id));

        // Paquetes comprados: reactivar primero (restaurar sesiones totales).
        const paquetesComprados = await tx
          .select({ id: clientePaquetes.id })
          .from(clientePaquetes)
          .where(and(eq(clientePaquetes.ventaId, venta.id), eq(clientePaquetes.organizacionId, input.organizacionId), eq(clientePaquetes.estado, "cancelado"), eq(clientePaquetes.activo, true)));
        if (paquetesComprados.length > 0) {
          await tx
            .update(clientePaquetes)
            .set({ estado: "vigente", sesionesRestantes: sql`${clientePaquetes.sesionesTotal}`, updatedBy: user.id })
            .where(inArray(clientePaquetes.id, paquetesComprados.map((p) => p.id)));
        }

        // Sesiones consumidas: re-consumir.
        const usosVenta = await tx
          .select({ id: paqueteUsos.id, clientePaqueteId: paqueteUsos.clientePaqueteId, cantidad: paqueteUsos.cantidad })
          .from(paqueteUsos)
          .where(and(eq(paqueteUsos.ventaId, venta.id), eq(paqueteUsos.activo, false)));
        for (const uso of usosVenta) {
          await tx.update(paqueteUsos).set({ activo: true, updatedBy: user.id }).where(eq(paqueteUsos.id, uso.id));
          const [saldo] = await tx
            .select({ sesionesRestantes: clientePaquetes.sesionesRestantes, sesionesTotal: clientePaquetes.sesionesTotal })
            .from(clientePaquetes)
            .where(eq(clientePaquetes.id, uso.clientePaqueteId))
            .limit(1)
            .for("update");
          if (saldo) {
            const nuevo = Math.max(saldo.sesionesRestantes - uso.cantidad, 0);
            await tx
              .update(clientePaquetes)
              .set({ sesionesRestantes: nuevo, estado: nuevo > 0 ? "vigente" : "agotado", updatedBy: user.id })
              .where(eq(clientePaquetes.id, uso.clientePaqueteId));
          }
        }

        // Membresías compradas: reactivar.
        const membresiasCompradas = await tx
          .select({ id: clienteMembresias.id })
          .from(clienteMembresias)
          .where(and(eq(clienteMembresias.ventaId, venta.id), eq(clienteMembresias.organizacionId, input.organizacionId), eq(clienteMembresias.estado, "cancelado"), eq(clienteMembresias.activo, true)));
        if (membresiasCompradas.length > 0) {
          await tx
            .update(clienteMembresias)
            .set({ estado: "vigente", updatedBy: user.id })
            .where(inArray(clienteMembresias.id, membresiasCompradas.map((m) => m.id)));
        }

        // Anticipos: volver a aplicados (se identifican por la cita de la venta).
        if (venta.citaId) {
          await tx
            .update(anticipos)
            .set({ estado: "aplicado", ventaId: venta.id, updatedBy: user.id })
            .where(and(eq(anticipos.citaId, venta.citaId), eq(anticipos.estado, "vigente"), eq(anticipos.activo, true)));
        }

        // Venta: completada.
        await tx
          .update(ventas)
          .set({ estado: "completada", updatedBy: user.id })
          .where(eq(ventas.id, venta.id));

        // Cita: completada.
        if (venta.citaId) {
          await tx
            .update(citas)
            .set({ estado: "completada", updatedBy: user.id })
            .where(and(eq(citas.id, venta.citaId), eq(citas.estado, "en_proceso")));
        }

        await auditEvent(tx, {
          organizacionId: input.organizacionId,
          sucursalId: venta.sucursalId,
          usuarioId: user.id,
          accion: "venta.reactivada",
          entidad: "venta",
          entidadId: venta.id,
        });
        return actionSuccess("Venta reactivada.", { ventaId: venta.id });
      }),
    );
  } catch (error) {
    if (error instanceof PosOperationError) return actionError(error.message);
    console.error("reactivarVenta", error);
    return actionError("No se pudo reactivar la venta. Intenta de nuevo.");
  }

  if (outcome.success) {
    revalidatePath("/admin/pos");
    revalidatePath("/admin/agenda");
    revalidatePath("/admin/inventario");
    revalidatePath("/admin/caja");
  }
  return outcome;
}

const lineaDevolucionSchema = z.object({
  tipo: z.enum(["servicio", "producto", "paquete", "membresia"]),
  detalleId: z.string().uuid(),
  cantidad: z.coerce.number().positive("Cantidad inválida.").max(9999),
});

const devolverLineasSchema = z.object({
  organizacionId: z.string().uuid(),
  ventaId: z.string().uuid(),
  motivo: z.string().trim().min(3, "Indica el motivo de la devolución.").max(500),
  lineas: z.string().min(2).max(4000),
});

/**
 * Devolución parcial por líneas: el cliente regresa parte del ticket. La venta
 * permanece "completada" (sus líneas son inmutables); se genera una devolución
 * con las líneas y cantidades elegidas, el stock de productos se revierte por
 * la cantidad devuelta y las comisiones de líneas de servicio devueltas por
 * completo quedan anuladas. El monto de cada línea se prorratea con el factor
 * neto del ticket (total/subtotal) para repartir el descuento manual.
 */
export async function devolverLineasVenta(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(devolverLineasSchema, Object.fromEntries(formData.entries()), "Revisa los datos de la devolución.");
  if (!parsed.success) return parsed.state;
  const input = parsed.data;

  const lineasRaw = z.array(lineaDevolucionSchema).min(1).max(50).safeParse(JSON.parse(input.lineas));
  if (!lineasRaw.success) return actionError("Selecciona al menos una línea a devolver.");
  const lineasInput = lineasRaw.data;

  const access = await checkPermission(input.organizacionId, "ventas.cancelar");
  if (!access) return actionError("No tienes permiso para registrar devoluciones.");
  const { user } = access;
  const db = getDatabase();

  let outcome: ActionState;
  try {
    outcome = await withDbRetry(() =>
      db.transaction(async (tx): Promise<ActionState> => {
        const [venta] = await tx
          .select()
          .from(ventas)
          .where(and(eq(ventas.id, input.ventaId), eq(ventas.organizacionId, input.organizacionId), eq(ventas.activo, true)))
          .limit(1)
          .for("update");
        if (!venta) return actionError("La venta no existe.");
        if (venta.estado !== "completada") {
          return actionError(venta.estado === "cancelada" ? "La venta ya fue cancelada." : "Solo se pueden devolver ventas cobradas.");
        }
        if (!canAccessBranch(access, venta.sucursalId)) {
          return actionError("La venta pertenece a otra sucursal.");
        }
        if (venta.corteId) {
          const [corte] = await tx
            .select({ estado: cortesCaja.estado })
            .from(cortesCaja)
            .where(eq(cortesCaja.id, venta.corteId))
            .limit(1);
          if (corte?.estado === "cerrado") {
            return actionError("La venta pertenece a un corte ya cerrado. Registra la salida como movimiento de caja.");
          }
        }

        const [lineasServicios, lineasProductos, lineasPaquetes, lineasMembresias, usosVenta, devueltasPrevias] = await Promise.all([
          tx
            .select({ id: detalleVentasServicios.id, cantidad: detalleVentasServicios.cantidad, precio: detalleVentasServicios.precio })
            .from(detalleVentasServicios)
            .where(and(eq(detalleVentasServicios.ventaId, venta.id), eq(detalleVentasServicios.activo, true))),
          tx
            .select({ id: detalleVentasProductos.id, productoId: detalleVentasProductos.productoId, cantidad: detalleVentasProductos.cantidad, precio: detalleVentasProductos.precio })
            .from(detalleVentasProductos)
            .where(and(eq(detalleVentasProductos.ventaId, venta.id), eq(detalleVentasProductos.activo, true))),
          tx
            .select({ id: detalleVentasPaquetes.id, paqueteId: detalleVentasPaquetes.paqueteId, cantidad: detalleVentasPaquetes.cantidad, precio: detalleVentasPaquetes.precio })
            .from(detalleVentasPaquetes)
            .where(and(eq(detalleVentasPaquetes.ventaId, venta.id), eq(detalleVentasPaquetes.activo, true))),
          tx
            .select({ id: detalleVentasMembresias.id, membresiaId: detalleVentasMembresias.membresiaId, cantidad: detalleVentasMembresias.cantidad, precio: detalleVentasMembresias.precio })
            .from(detalleVentasMembresias)
            .where(and(eq(detalleVentasMembresias.ventaId, venta.id), eq(detalleVentasMembresias.activo, true))),
          tx
            .select({ id: paqueteUsos.id, clientePaqueteId: paqueteUsos.clientePaqueteId, detalleVentaServicioId: paqueteUsos.detalleVentaServicioId, cantidad: paqueteUsos.cantidad })
            .from(paqueteUsos)
            .where(and(eq(paqueteUsos.ventaId, venta.id), eq(paqueteUsos.activo, true))),
          tx
            .select({ detalleId: detalleDevoluciones.detalleId, devuelta: detalleDevoluciones.cantidad })
            .from(detalleDevoluciones)
            .innerJoin(devoluciones, eq(detalleDevoluciones.devolucionId, devoluciones.id))
            .where(eq(devoluciones.ventaId, venta.id)),
        ]);
        const usoPorDetalle = new Map(usosVenta.map((u) => [u.detalleVentaServicioId, u]));

        // Cantidad ya devuelta por línea en devoluciones anteriores.
        const devueltoPorDetalle = new Map<string, number>();
        for (const row of devueltasPrevias) {
          if (!row.detalleId) continue;
          devueltoPorDetalle.set(row.detalleId, (devueltoPorDetalle.get(row.detalleId) ?? 0) + Number(row.devuelta));
        }

        const subtotalNum = Number(venta.subtotal);
        const factorNeto = subtotalNum > 0 ? Number(venta.total) / subtotalNum : 1;

        // Resuelve y valida cada línea pedida contra el ticket y lo ya devuelto.
        // Líneas cubiertas por paquete no regresan dinero: restauran sesiones.
        const resultado = resolverLineasDevolucion({
          solicitadas: lineasInput,
          ticketPorTipo: {
            servicio: lineasServicios,
            producto: lineasProductos,
            paquete: lineasPaquetes,
            membresia: lineasMembresias,
          },
          devueltasPrevias: devueltoPorDetalle,
          serviciosCubiertosPorPaquete: new Set(usosVenta.map((u) => u.detalleVentaServicioId)),
          factorNeto,
        });
        if (!resultado.ok) return actionError(resultado.error);
        const { resueltas, montoDevuelto } = resultado;

        const [devolucion] = await tx
          .insert(devoluciones)
          .values({
            organizacionId: input.organizacionId,
            sucursalId: venta.sucursalId,
            ventaId: venta.id,
            monto: montoDevuelto.toFixed(2),
            motivo: input.motivo,
            usuarioId: user.id,
            createdBy: user.id,
          })
          .returning({ id: devoluciones.id });

        for (const linea of resueltas) {
          await tx.insert(detalleDevoluciones).values({
            devolucionId: devolucion.id,
            tipo: linea.tipo,
            detalleId: linea.detalleId,
            cantidad: String(linea.cantidad),
            monto: linea.monto.toFixed(2),
          });
          if (linea.tipo === "producto" && linea.productoId) {
            const outcomeStock = await applyInventoryMovement(tx, {
              organizacionId: input.organizacionId,
              sucursalId: venta.sucursalId,
              productoId: linea.productoId,
              ventaId: venta.id,
              tipo: "devolucion",
              cantidad: linea.cantidad,
              notas: "Devolución parcial de venta",
              userId: user.id,
            });
            if (!outcomeStock.success) throw new PosOperationError(outcomeStock.error ?? "No se pudo revertir el stock.");
          }
          // Línea de servicio devuelta por completo: su comisión se anula.
          if (linea.tipo === "servicio" && linea.completa) {
            await tx
              .update(detalleVentasComisiones)
              .set({ activo: false, updatedBy: user.id })
              .where(eq(detalleVentasComisiones.detalleVentaServicioId, linea.detalleId));
          }
          // Línea cubierta por paquete: la devolución restaura la sesión al
          // saldo del cliente en lugar de regresar dinero.
          const uso = linea.tipo === "servicio" ? usoPorDetalle.get(linea.detalleId) : undefined;
          if (uso) {
            const restaurar = Math.min(linea.cantidad, uso.cantidad);
            if (linea.cantidad >= uso.cantidad) {
              await tx.update(paqueteUsos).set({ activo: false, updatedBy: user.id }).where(eq(paqueteUsos.id, uso.id));
            } else {
              await tx.update(paqueteUsos).set({ cantidad: uso.cantidad - linea.cantidad, updatedBy: user.id }).where(eq(paqueteUsos.id, uso.id));
            }
            const [saldo] = await tx
              .select({ sesionesRestantes: clientePaquetes.sesionesRestantes, sesionesTotal: clientePaquetes.sesionesTotal })
              .from(clientePaquetes)
              .where(eq(clientePaquetes.id, uso.clientePaqueteId))
              .limit(1)
              .for("update");
            if (saldo) {
              const nuevas = Math.min(saldo.sesionesRestantes + restaurar, saldo.sesionesTotal);
              await tx
                .update(clientePaquetes)
                .set({ sesionesRestantes: nuevas, estado: "vigente", updatedBy: user.id })
                .where(eq(clientePaquetes.id, uso.clientePaqueteId));
            }
          }
          // Línea de paquete: cancela unidades del saldo comprado en esta
          // venta. Solo se cancelan paquetes sin sesiones ya consumidas.
          if (linea.tipo === "paquete" && linea.paqueteId) {
            const comprados = await tx
              .select({ id: clientePaquetes.id })
              .from(clientePaquetes)
              .where(and(eq(clientePaquetes.ventaId, venta.id), eq(clientePaquetes.paqueteId, linea.paqueteId), ne(clientePaquetes.estado, "cancelado"), eq(clientePaquetes.activo, true)))
              .for("update");
            const usados = comprados.length
              ? await tx
                  .select({ clientePaqueteId: paqueteUsos.clientePaqueteId })
                  .from(paqueteUsos)
                  .where(and(inArray(paqueteUsos.clientePaqueteId, comprados.map((c) => c.id)), eq(paqueteUsos.activo, true)))
              : [];
            const conUsos = new Set(usados.map((u) => u.clientePaqueteId));
            const cancelables = comprados.filter((c) => !conUsos.has(c.id));
            if (cancelables.length < linea.cantidad) {
              throw new PosOperationError("El paquete ya consumió sesiones; no se puede devolver.");
            }
            await tx
              .update(clientePaquetes)
              .set({ estado: "cancelado", sesionesRestantes: 0, updatedBy: user.id })
              .where(inArray(clientePaquetes.id, cancelables.slice(0, linea.cantidad).map((c) => c.id)));
          }
          // Línea de membresía: cancela unidades vigentes compradas en esta
          // venta (el beneficio deja de aplicar en ventas futuras).
          if (linea.tipo === "membresia" && linea.membresiaId) {
            const vigentes = await tx
              .select({ id: clienteMembresias.id })
              .from(clienteMembresias)
              .where(and(eq(clienteMembresias.ventaId, venta.id), eq(clienteMembresias.membresiaId, linea.membresiaId), eq(clienteMembresias.estado, "vigente"), eq(clienteMembresias.activo, true)))
              .for("update");
            if (vigentes.length < linea.cantidad) {
              throw new PosOperationError("La membresía ya no está vigente o ya fue cancelada; no se puede devolver.");
            }
            await tx
              .update(clienteMembresias)
              .set({ estado: "cancelado", updatedBy: user.id })
              .where(inArray(clienteMembresias.id, vigentes.slice(0, linea.cantidad).map((c) => c.id)));
          }
        }

        // La devolución sale del cajón si hay un corte abierto.
        await registrarRetiroDevolucion(tx, {
          organizacionId: input.organizacionId,
          sucursalId: venta.sucursalId,
          ventaId: venta.id,
          monto: montoDevuelto,
          notas: `Devolución parcial de venta`,
          userId: user.id,
        });

        await auditEvent(tx, {
          organizacionId: input.organizacionId,
          sucursalId: venta.sucursalId,
          usuarioId: user.id,
          accion: "venta.devolucion_parcial",
          entidad: "venta",
          entidadId: venta.id,
          detalle: { montoDevuelto, motivo: input.motivo, devolucionId: devolucion.id, lineas: resueltas.length },
        });
        return actionSuccess(`Devolución registrada por ${montoDevuelto.toFixed(2)}.`, { ventaId: venta.id });
      }),
    );
  } catch (error) {
    if (error instanceof PosOperationError) return actionError(error.message);
    console.error("devolverLineasVenta", error);
    return actionError("No se pudo registrar la devolución. Intenta de nuevo.");
  }

  if (outcome.success) {
    revalidatePath("/admin/pos");
    revalidatePath("/admin/inventario");
    revalidatePath("/admin/caja");
  }
  return outcome;
}
