"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDatabase } from "@/db/client";
import { withDbRetry } from "@/db/retry";
import { membresias } from "@/db/schema/catalogs";
import { sucursales } from "@/db/schema/core";
import { clienteMembresias, detalleVentasMembresias, ventas } from "@/db/schema/operations";
import { actionError, actionSuccess, parseWithSchema, type ActionState } from "@/lib/action-state";
import { auditEvent } from "@/lib/audit";
import { todayDateInput } from "@/lib/format";
import { canAccessBranch, checkPermission } from "@/lib/auth/authorization";
import { requiereCapacidad } from "@/modules/billing/queries";
import { membresiaVigente } from "@/modules/pos/membresias";
import { lineaSchema, lockVentaEditable, quitarSchema, recalcularVenta } from "@/app/admin/pos/acciones/comun";

// ── Membresías ───────────────────────────────────────────────────────────────

const agregarMembresiaSchema = lineaSchema.extend({ membresiaId: z.string().uuid() });
const aplicarMembresiaSchema = lineaSchema.extend({ clienteMembresiaId: z.string().uuid() });

/** Agrega una línea de membresía al ticket. Requiere cliente asignado: la
 * vigencia se crea a su nombre al cobrar. */
export async function agregarMembresiaVenta(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(agregarMembresiaSchema, Object.fromEntries(formData.entries()));
  if (!parsed.success) return parsed.state;
  const input = parsed.data;
  const access = await checkPermission(input.organizacionId, "ventas.crear");
  if (!access) return actionError("No tienes permiso para editar ventas.");
  const negado = await requiereCapacidad(input.organizacionId, "membresias");
  if (negado) return actionError(negado);
  const { user } = access;
  const db = getDatabase();

  const outcome = await db.transaction(async (tx) => {
    const venta = await lockVentaEditable(tx, input.organizacionId, input.ventaId);
    if (!venta) return actionError("Venta no encontrada o ya cerrada.");
    if (!canAccessBranch(access, venta.sucursalId)) return actionError("La venta pertenece a otra sucursal.");
    if (!venta.clienteId) return actionError("Asigna un cliente a la venta para vender una membresía.");
    const [membresia] = await tx
      .select({ precio: membresias.precio, nombre: membresias.nombre })
      .from(membresias)
      .where(and(eq(membresias.id, input.membresiaId), eq(membresias.organizacionId, input.organizacionId), eq(membresias.activo, true)))
      .limit(1);
    if (!membresia) return actionError("Selecciona una membresía válida.");

    const [existente] = await tx
      .select({ id: detalleVentasMembresias.id, cantidad: detalleVentasMembresias.cantidad })
      .from(detalleVentasMembresias)
      .where(and(eq(detalleVentasMembresias.ventaId, venta.id), eq(detalleVentasMembresias.membresiaId, input.membresiaId), eq(detalleVentasMembresias.activo, true)))
      .limit(1);
    if (existente) {
      await tx.update(detalleVentasMembresias).set({ cantidad: existente.cantidad + 1, updatedBy: user.id }).where(eq(detalleVentasMembresias.id, existente.id));
    } else {
      await tx.insert(detalleVentasMembresias).values({ ventaId: venta.id, membresiaId: input.membresiaId, nombre: membresia.nombre, precio: membresia.precio, cantidad: 1, createdBy: user.id });
    }
    await recalcularVenta(tx, venta.id, user.id);
    return actionSuccess("Membresía agregada al ticket.");
  });
  if (outcome.success) revalidatePath("/admin/pos");
  return outcome;
}

export async function quitarMembresiaVenta(_previousState: ActionState, formData: FormData): Promise<ActionState> {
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
      .update(detalleVentasMembresias)
      .set({ activo: false, updatedBy: user.id })
      .where(and(eq(detalleVentasMembresias.id, input.detalleId), eq(detalleVentasMembresias.ventaId, venta.id)));
    await recalcularVenta(tx, venta.id, user.id);
    return actionSuccess("Membresía quitada del ticket.");
  });
  if (outcome.success) revalidatePath("/admin/pos");
  return outcome;
}

/**
 * Aplica la membresía vigente del cliente al ticket: `ventas.membresia_id`
 * guarda el catálogo de la membresía elegida y `recalcularVenta` calcula el
 * descuento porcentual sobre el subtotal elegible en cada cambio de líneas.
 */
export async function aplicarMembresiaVenta(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(aplicarMembresiaSchema, Object.fromEntries(formData.entries()));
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
      if (!venta.clienteId) return actionError("Asigna un cliente a la venta para usar su membresía.");

      const [clienteMembresia] = await tx
        .select({
          id: clienteMembresias.id,
          membresiaId: clienteMembresias.membresiaId,
          estado: clienteMembresias.estado,
          vigenciaDesde: clienteMembresias.vigenciaDesde,
          vigenciaHasta: clienteMembresias.vigenciaHasta,
          nombre: membresias.nombre,
        })
        .from(clienteMembresias)
        .innerJoin(membresias, eq(clienteMembresias.membresiaId, membresias.id))
        .where(and(
          eq(clienteMembresias.id, input.clienteMembresiaId),
          eq(clienteMembresias.organizacionId, input.organizacionId),
          eq(clienteMembresias.clienteId, venta.clienteId),
          eq(clienteMembresias.activo, true),
        ))
        .limit(1);
      if (!clienteMembresia) return actionError("La membresía no pertenece al cliente de la venta.");

      const [sucursal] = await tx
        .select({ zonaHoraria: sucursales.zonaHoraria })
        .from(sucursales)
        .where(eq(sucursales.id, venta.sucursalId))
        .limit(1);
      const hoy = todayDateInput(sucursal?.zonaHoraria ?? undefined);
      if (!membresiaVigente(clienteMembresia, hoy)) {
        return actionError("La membresía está cancelada o fuera de vigencia.");
      }

      await tx
        .update(ventas)
        .set({ membresiaId: clienteMembresia.membresiaId, updatedBy: user.id })
        .where(eq(ventas.id, venta.id));
      const { subtotal, total } = await recalcularVenta(tx, venta.id, user.id);
      await auditEvent(tx, {
        organizacionId: input.organizacionId,
        sucursalId: venta.sucursalId,
        usuarioId: user.id,
        accion: "venta.membresia",
        entidad: "venta",
        entidadId: venta.id,
        detalle: { clienteMembresiaId: clienteMembresia.id, membresiaId: clienteMembresia.membresiaId, membresia: clienteMembresia.nombre, subtotal, total },
      });
      return actionSuccess(`Membresía "${clienteMembresia.nombre}" aplicada.`);
    }),
  );

  if (outcome.success) revalidatePath("/admin/pos");
  return outcome;
}

/** Quita la membresía ligada al ticket (descuento y promoción no se tocan). */
export async function quitarMembresiaAplicada(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(
    aplicarMembresiaSchema.omit({ clienteMembresiaId: true }),
    Object.fromEntries(formData.entries()),
  );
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
      await tx
        .update(ventas)
        .set({ membresiaId: null, descuentoMembresia: "0", updatedBy: user.id })
        .where(eq(ventas.id, venta.id));
      await recalcularVenta(tx, venta.id, user.id);
      await auditEvent(tx, {
        organizacionId: input.organizacionId,
        sucursalId: venta.sucursalId,
        usuarioId: user.id,
        accion: "venta.membresia_quitada",
        entidad: "venta",
        entidadId: venta.id,
      });
      return actionSuccess("Membresía retirada.");
    }),
  );

  if (outcome.success) revalidatePath("/admin/pos");
  return outcome;
}
