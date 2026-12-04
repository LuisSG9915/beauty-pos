"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDatabase } from "@/db/client";
import { withDbRetry } from "@/db/retry";
import { promociones } from "@/db/schema/catalogs";
import { sucursales } from "@/db/schema/core";
import { ventas } from "@/db/schema/operations";
import { actionError, actionSuccess, parseWithSchema, type ActionState } from "@/lib/action-state";
import { auditEvent } from "@/lib/audit";
import { todayDateInput } from "@/lib/format";
import { canAccessBranch, checkPermission } from "@/lib/auth/authorization";
import { requiereCapacidad } from "@/modules/billing/queries";
import { promocionVigente } from "@/modules/pos/promociones";
import { lineaSchema, lockVentaEditable, recalcularVenta } from "@/app/admin/pos/acciones/comun";

const descuentoSchema = lineaSchema.extend({ descuento: z.coerce.number().min(0) });

export async function aplicarDescuento(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(descuentoSchema, Object.fromEntries(formData.entries()));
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
    const { subtotal } = await recalcularVenta(tx, venta.id, user.id);
    const aplicado = Math.min(input.descuento, subtotal);
    await tx
      .update(ventas)
      .set({ descuento: aplicado.toFixed(2), updatedBy: user.id })
      .where(eq(ventas.id, venta.id));
    // Recalcular de nuevo: el total descuenta descuento manual + promoción.
    await recalcularVenta(tx, venta.id, user.id);
    await auditEvent(tx, {
      organizacionId: input.organizacionId,
      sucursalId: venta.sucursalId,
      usuarioId: user.id,
      accion: "venta.descuento",
      entidad: "venta",
      entidadId: venta.id,
      detalle: { descuento: aplicado, subtotal },
    });
    return actionSuccess("Descuento aplicado.");
  });

  if (outcome.success) revalidatePath("/admin/pos");
  return outcome;
}

const promocionVentaSchema = z.object({
  organizacionId: z.string().uuid(),
  ventaId: z.string().uuid(),
  promocionId: z.string().uuid("Selecciona la promoción."),
});

/**
 * Liga una promoción vigente del catálogo al ticket. El descuento promocional
 * se calcula en `recalcularVenta` contra las líneas actuales, así que si el
 * ticket cambia después, la promoción se reevalúa sola.
 */
export async function aplicarPromocionVenta(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(promocionVentaSchema, Object.fromEntries(formData.entries()));
  if (!parsed.success) return parsed.state;
  const input = parsed.data;
  const access = await checkPermission(input.organizacionId, "ventas.crear");
  if (!access) return actionError("No tienes permiso para editar ventas.");
  const negado = await requiereCapacidad(input.organizacionId, "promociones");
  if (negado) return actionError(negado);
  const { user } = access;
  const db = getDatabase();

  const outcome = await withDbRetry(() =>
    db.transaction(async (tx) => {
      const venta = await lockVentaEditable(tx, input.organizacionId, input.ventaId);
      if (!venta) return actionError("Venta no encontrada o ya cerrada.");
      if (!canAccessBranch(access, venta.sucursalId)) return actionError("La venta pertenece a otra sucursal.");

      const [promo] = await tx
        .select({
          id: promociones.id,
          nombre: promociones.nombre,
          activo: promociones.activo,
          vigenciaDesde: promociones.vigenciaDesde,
          vigenciaHasta: promociones.vigenciaHasta,
        })
        .from(promociones)
        .where(and(eq(promociones.id, input.promocionId), eq(promociones.organizacionId, input.organizacionId)))
        .limit(1);
      if (!promo) return actionError("La promoción no existe.");

      const [sucursal] = await tx
        .select({ zonaHoraria: sucursales.zonaHoraria })
        .from(sucursales)
        .where(eq(sucursales.id, venta.sucursalId))
        .limit(1);
      const hoy = todayDateInput(sucursal?.zonaHoraria ?? undefined);
      if (!promocionVigente(promo, hoy)) {
        return actionError("La promoción está inactiva o fuera de vigencia.");
      }

      await tx
        .update(ventas)
        .set({ promocionId: promo.id, updatedBy: user.id })
        .where(eq(ventas.id, venta.id));
      const { subtotal, total } = await recalcularVenta(tx, venta.id, user.id);
      await auditEvent(tx, {
        organizacionId: input.organizacionId,
        sucursalId: venta.sucursalId,
        usuarioId: user.id,
        accion: "venta.promocion",
        entidad: "venta",
        entidadId: venta.id,
        detalle: { promocionId: promo.id, promocion: promo.nombre, subtotal, total },
      });
      return actionSuccess(`Promoción "${promo.nombre}" aplicada.`);
    }),
  );

  if (outcome.success) revalidatePath("/admin/pos");
  return outcome;
}

/** Quita la promoción ligada al ticket (el descuento manual no se toca). */
export async function quitarPromocionVenta(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(
    promocionVentaSchema.omit({ promocionId: true }),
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
        .set({ promocionId: null, descuentoPromocion: "0", updatedBy: user.id })
        .where(eq(ventas.id, venta.id));
      await recalcularVenta(tx, venta.id, user.id);
      await auditEvent(tx, {
        organizacionId: input.organizacionId,
        sucursalId: venta.sucursalId,
        usuarioId: user.id,
        accion: "venta.promocion_quitada",
        entidad: "venta",
        entidadId: venta.id,
      });
      return actionSuccess("Promoción retirada.");
    }),
  );

  if (outcome.success) revalidatePath("/admin/pos");
  return outcome;
}

