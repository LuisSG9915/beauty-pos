"use server";

import { and, asc, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDatabase } from "@/db/client";
import { withDbRetry } from "@/db/retry";
import { paquetes } from "@/db/schema/catalogs";
import { clientePaquetes, detalleVentasPaquetes, detalleVentasServicios, paqueteUsos } from "@/db/schema/operations";
import { actionError, actionSuccess, parseWithSchema, type ActionState } from "@/lib/action-state";
import { auditEvent } from "@/lib/audit";
import { canAccessBranch, checkPermission } from "@/lib/auth/authorization";
import { requiereCapacidad } from "@/modules/billing/queries";
import { elegirPaqueteParaServicio, estadoTrasUso, restarSesiones } from "@/modules/pos/paquetes";
import { lineaSchema, lockVentaEditable, quitarSchema, recalcularVenta } from "@/app/admin/pos/acciones/comun";

const agregarPaqueteSchema = lineaSchema.extend({ paqueteId: z.string().uuid() });

/** Agrega una línea de paquete prepagado al ticket. Requiere cliente asignado:
 * el saldo de sesiones se genera al cobrar a nombre de ese cliente. */
export async function agregarPaqueteVenta(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(agregarPaqueteSchema, Object.fromEntries(formData.entries()));
  if (!parsed.success) return parsed.state;
  const input = parsed.data;
  const access = await checkPermission(input.organizacionId, "ventas.crear");
  if (!access) return actionError("No tienes permiso para editar ventas.");
  const negado = await requiereCapacidad(input.organizacionId, "paquetes");
  if (negado) return actionError(negado);
  const { user } = access;
  const db = getDatabase();

  const outcome = await db.transaction(async (tx) => {
    const venta = await lockVentaEditable(tx, input.organizacionId, input.ventaId);
    if (!venta) return actionError("Venta no encontrada o ya cerrada.");
    if (!canAccessBranch(access, venta.sucursalId)) return actionError("La venta pertenece a otra sucursal.");
    if (!venta.clienteId) return actionError("Asigna un cliente a la venta para vender un paquete.");
    const [paquete] = await tx
      .select({ precio: paquetes.precio, nombre: paquetes.nombre })
      .from(paquetes)
      .where(and(eq(paquetes.id, input.paqueteId), eq(paquetes.organizacionId, input.organizacionId), eq(paquetes.activo, true)))
      .limit(1);
    if (!paquete) return actionError("Selecciona un paquete válido.");

    const [existente] = await tx
      .select({ id: detalleVentasPaquetes.id, cantidad: detalleVentasPaquetes.cantidad })
      .from(detalleVentasPaquetes)
      .where(and(eq(detalleVentasPaquetes.ventaId, venta.id), eq(detalleVentasPaquetes.paqueteId, input.paqueteId), eq(detalleVentasPaquetes.activo, true)))
      .limit(1);
    if (existente) {
      await tx.update(detalleVentasPaquetes).set({ cantidad: existente.cantidad + 1, updatedBy: user.id }).where(eq(detalleVentasPaquetes.id, existente.id));
    } else {
      await tx.insert(detalleVentasPaquetes).values({ ventaId: venta.id, paqueteId: input.paqueteId, nombre: paquete.nombre, precio: paquete.precio, cantidad: 1, createdBy: user.id });
    }
    await recalcularVenta(tx, venta.id, user.id);
    return actionSuccess("Paquete agregado al ticket.");
  });
  if (outcome.success) revalidatePath("/admin/pos");
  return outcome;
}

export async function quitarPaqueteVenta(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(quitarSchema, Object.fromEntries(formData.entries()));
  if (!parsed.success) return parsed.state;
  const input = parsed.data;
  const access = await checkPermission(input.organizacionId, "ventas.crear");
  if (!access) return actionError("No tienes permiso para editar ventas.");
  const { user } = access;
  const db = getDatabase();

  const outcome = await db.transaction(async (tx) => {
    const venta = await lockVentaEditable(tx, input.organizacionId, input.ventaId);
    if (!venta) return actionError("Venta no encontrada o ya cerrada.");
    if (!canAccessBranch(access, venta.sucursalId)) return actionError("La venta pertenece a otra sucursal.");
    await tx
      .update(detalleVentasPaquetes)
      .set({ activo: false, updatedBy: user.id })
      .where(and(eq(detalleVentasPaquetes.id, input.detalleId), eq(detalleVentasPaquetes.ventaId, venta.id)));
    await recalcularVenta(tx, venta.id, user.id);
    return actionSuccess("Paquete quitado del ticket.");
  });
  if (outcome.success) revalidatePath("/admin/pos");
  return outcome;
}

/**
 * Consume sesiones del paquete del cliente para cubrir una línea de servicio:
 * la línea deja de sumar al subtotal (queda "pagada" con el prepago) y el
 * saldo del paquete baja. Elección FIFO entre los paquetes vigentes que
 * cubren el servicio. `quitarPaqueteDeLinea` revierte el consumo.
 */
export async function usarPaqueteEnLinea(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(quitarSchema, Object.fromEntries(formData.entries()));
  if (!parsed.success) return parsed.state;
  const input = parsed.data;
  const access = await checkPermission(input.organizacionId, "ventas.crear");
  if (!access) return actionError("No tienes permiso para editar ventas.");
  const { user } = access;
  const db = getDatabase();

  const outcome = await withDbRetry(() =>
    db.transaction(async (tx) => {
      const venta = await lockVentaEditable(tx, input.organizacionId, input.ventaId);
      if (!venta) return actionError("Venta no encontrada o ya cerrada.");
      if (!canAccessBranch(access, venta.sucursalId)) return actionError("La venta pertenece a otra sucursal.");
      if (!venta.clienteId) return actionError("Asigna un cliente a la venta para usar su paquete.");
      const [linea] = await tx
        .select({ id: detalleVentasServicios.id, servicioId: detalleVentasServicios.servicioId, cantidad: detalleVentasServicios.cantidad })
        .from(detalleVentasServicios)
        .where(and(eq(detalleVentasServicios.id, input.detalleId), eq(detalleVentasServicios.ventaId, venta.id), eq(detalleVentasServicios.activo, true)))
        .limit(1);
      if (!linea) return actionError("La línea ya no pertenece a la venta.");
      const [usoPrevio] = await tx
        .select({ id: paqueteUsos.id })
        .from(paqueteUsos)
        .where(and(eq(paqueteUsos.detalleVentaServicioId, linea.id), eq(paqueteUsos.activo, true)))
        .limit(1);
      if (usoPrevio) return actionError("La línea ya está cubierta por un paquete.");

      const saldos = await tx
        .select({ id: clientePaquetes.id, servicioId: paquetes.servicioId, sesionesRestantes: clientePaquetes.sesionesRestantes })
        .from(clientePaquetes)
        .innerJoin(paquetes, eq(clientePaquetes.paqueteId, paquetes.id))
        .where(
          and(
            eq(clientePaquetes.organizacionId, input.organizacionId),
            eq(clientePaquetes.clienteId, venta.clienteId),
            eq(clientePaquetes.estado, "vigente"),
            eq(clientePaquetes.activo, true),
            eq(paquetes.servicioId, linea.servicioId),
          ),
        )
        .orderBy(asc(clientePaquetes.createdAt))
        .for("update");
      const elegido = elegirPaqueteParaServicio(saldos, linea.servicioId, linea.cantidad);
      if (!elegido) return actionError("El cliente no tiene sesiones disponibles para este servicio.");

      const restantes = restarSesiones(elegido.sesionesRestantes, linea.cantidad);
      await tx
        .update(clientePaquetes)
        .set({ sesionesRestantes: restantes, estado: estadoTrasUso(restantes), updatedBy: user.id })
        .where(eq(clientePaquetes.id, elegido.id));
      await tx.insert(paqueteUsos).values({
        organizacionId: input.organizacionId,
        clientePaqueteId: elegido.id,
        ventaId: venta.id,
        detalleVentaServicioId: linea.id,
        cantidad: linea.cantidad,
        createdBy: user.id,
      });
      await recalcularVenta(tx, venta.id, user.id);
      await auditEvent(tx, {
        organizacionId: input.organizacionId,
        sucursalId: venta.sucursalId,
        usuarioId: user.id,
        accion: "paquete.uso",
        entidad: "cliente_paquete",
        entidadId: elegido.id,
        detalle: { ventaId: venta.id, detalleId: linea.id, cantidad: linea.cantidad, restantes },
      });
      return actionSuccess("Sesión de paquete aplicada a la línea.");
    }),
  );
  if (outcome.success) revalidatePath("/admin/pos");
  return outcome;
}

/** Libera el consumo de paquete de una línea: la sesión regresa al saldo del
 * cliente y la línea vuelve a cobrarse. */
export async function quitarPaqueteDeLinea(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(quitarSchema, Object.fromEntries(formData.entries()));
  if (!parsed.success) return parsed.state;
  const input = parsed.data;
  const access = await checkPermission(input.organizacionId, "ventas.crear");
  if (!access) return actionError("No tienes permiso para editar ventas.");
  const { user } = access;
  const db = getDatabase();

  const outcome = await withDbRetry(() =>
    db.transaction(async (tx) => {
      const venta = await lockVentaEditable(tx, input.organizacionId, input.ventaId);
      if (!venta) return actionError("Venta no encontrada o ya cerrada.");
      if (!canAccessBranch(access, venta.sucursalId)) return actionError("La venta pertenece a otra sucursal.");
      const [uso] = await tx
        .select({ id: paqueteUsos.id, clientePaqueteId: paqueteUsos.clientePaqueteId, cantidad: paqueteUsos.cantidad })
        .from(paqueteUsos)
        .where(and(eq(paqueteUsos.detalleVentaServicioId, input.detalleId), eq(paqueteUsos.ventaId, venta.id), eq(paqueteUsos.activo, true)))
        .limit(1);
      if (!uso) return actionError("La línea no está cubierta por un paquete.");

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
      await recalcularVenta(tx, venta.id, user.id);
      await auditEvent(tx, {
        organizacionId: input.organizacionId,
        sucursalId: venta.sucursalId,
        usuarioId: user.id,
        accion: "paquete.uso_liberado",
        entidad: "cliente_paquete",
        entidadId: uso.clientePaqueteId,
        detalle: { ventaId: venta.id, detalleId: input.detalleId, cantidad: uso.cantidad },
      });
      return actionSuccess("Sesión devuelta al paquete del cliente.");
    }),
  );
  if (outcome.success) revalidatePath("/admin/pos");
  return outcome;
}
