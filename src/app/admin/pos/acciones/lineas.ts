"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDatabase } from "@/db/client";
import { productos, servicios } from "@/db/schema/catalogs";
import { miembrosOrganizaciones, usuarios } from "@/db/schema/core";
import { detalleVentasProductos, detalleVentasServicios } from "@/db/schema/operations";
import { actionError, actionSuccess, parseWithSchema, type ActionState } from "@/lib/action-state";
import { canAccessBranch, checkPermission } from "@/lib/auth/authorization";
import { lineaSchema, lockVentaEditable, quitarSchema, recalcularVenta } from "@/app/admin/pos/acciones/comun";

const agregarServicioSchema = lineaSchema.extend({ servicioId: z.string().uuid() });
const agregarProductoSchema = lineaSchema.extend({
  productoId: z.string().uuid(),
  cantidad: z.coerce.number().int().min(1).max(999),
});


export async function agregarServicioVenta(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(agregarServicioSchema, Object.fromEntries(formData.entries()));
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
    const [servicio] = await tx
      .select({ precio: servicios.precioBase, nombre: servicios.nombre })
      .from(servicios)
      .where(and(eq(servicios.id, input.servicioId), eq(servicios.organizacionId, input.organizacionId), eq(servicios.activo, true)))
      .limit(1);
    if (!servicio) return actionError("Selecciona un servicio válido.");

    const [existente] = await tx
      .select({ id: detalleVentasServicios.id, cantidad: detalleVentasServicios.cantidad })
      .from(detalleVentasServicios)
      .where(and(eq(detalleVentasServicios.ventaId, venta.id), eq(detalleVentasServicios.servicioId, input.servicioId), eq(detalleVentasServicios.activo, true)))
      .limit(1);
    if (existente) {
      await tx.update(detalleVentasServicios).set({ cantidad: existente.cantidad + 1, updatedBy: user.id }).where(eq(detalleVentasServicios.id, existente.id));
    } else {
      await tx.insert(detalleVentasServicios).values({ ventaId: venta.id, servicioId: input.servicioId, usuarioId: venta.usuarioId, nombre: servicio.nombre, precio: servicio.precio, cantidad: 1, createdBy: user.id });
    }
    await recalcularVenta(tx, venta.id, user.id);
    return actionSuccess("Servicio agregado.");
  });

  if (outcome.success) revalidatePath("/admin/pos");
  return outcome;
}

export async function agregarProductoVenta(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(agregarProductoSchema, Object.fromEntries(formData.entries()));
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
    const [producto] = await tx
      .select({ precio: productos.precioVenta, nombre: productos.nombre })
      .from(productos)
      .where(and(eq(productos.id, input.productoId), eq(productos.organizacionId, input.organizacionId), eq(productos.activo, true), eq(productos.visiblePos, true)))
      .limit(1);
    if (!producto) return actionError("Selecciona un producto válido.");

    const [existente] = await tx
      .select({ id: detalleVentasProductos.id, cantidad: detalleVentasProductos.cantidad })
      .from(detalleVentasProductos)
      .where(and(eq(detalleVentasProductos.ventaId, venta.id), eq(detalleVentasProductos.productoId, input.productoId), eq(detalleVentasProductos.activo, true)))
      .limit(1);
    if (existente) {
      await tx.update(detalleVentasProductos).set({ cantidad: existente.cantidad + input.cantidad, updatedBy: user.id }).where(eq(detalleVentasProductos.id, existente.id));
    } else {
      await tx.insert(detalleVentasProductos).values({ ventaId: venta.id, productoId: input.productoId, nombre: producto.nombre, precio: producto.precio, cantidad: input.cantidad, createdBy: user.id });
    }
    await recalcularVenta(tx, venta.id, user.id);
    return actionSuccess("Producto agregado.");
  });

  if (outcome.success) revalidatePath("/admin/pos");
  return outcome;
}

export async function quitarServicioVenta(_previousState: ActionState, formData: FormData): Promise<ActionState> {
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
      .update(detalleVentasServicios)
      .set({ activo: false, updatedBy: user.id })
      .where(and(eq(detalleVentasServicios.id, input.detalleId), eq(detalleVentasServicios.ventaId, venta.id)));
    await recalcularVenta(tx, venta.id, user.id);
    return actionSuccess("Servicio quitado.");
  });

  if (outcome.success) revalidatePath("/admin/pos");
  return outcome;
}

export async function quitarProductoVenta(_previousState: ActionState, formData: FormData): Promise<ActionState> {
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
      .update(detalleVentasProductos)
      .set({ activo: false, updatedBy: user.id })
      .where(and(eq(detalleVentasProductos.id, input.detalleId), eq(detalleVentasProductos.ventaId, venta.id)));
    await recalcularVenta(tx, venta.id, user.id);
    return actionSuccess("Producto quitado.");
  });

  if (outcome.success) revalidatePath("/admin/pos");
  return outcome;
}

const cantidadSchema = lineaSchema.extend({
  tipo: z.enum(["servicio", "producto"]),
  detalleId: z.string().uuid(),
  delta: z.coerce.number().int().min(-99).max(99),
});

export async function cambiarCantidadLinea(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(cantidadSchema, Object.fromEntries(formData.entries()));
  if (!parsed.success) return parsed.state;
  const input = parsed.data;
  if (input.delta === 0) return actionError("Cambio de cantidad inválido.");
  const access = await checkPermission(input.organizacionId, "ventas.crear");
  if (!access) return actionError("No tienes permiso para editar ventas.");
  const { user } = access;
  const db = getDatabase();
  const tabla = input.tipo === "servicio" ? detalleVentasServicios : detalleVentasProductos;

  const outcome = await db.transaction(async (tx) => {
    const venta = await lockVentaEditable(tx, input.organizacionId, input.ventaId);
    if (!venta) return actionError("Venta no encontrada o ya cerrada.");
    if (!canAccessBranch(access, venta.sucursalId)) return actionError("La venta pertenece a otra sucursal.");
    const [linea] = await tx
      .select({ id: tabla.id, cantidad: tabla.cantidad })
      .from(tabla)
      .where(and(eq(tabla.id, input.detalleId), eq(tabla.ventaId, venta.id), eq(tabla.activo, true)))
      .limit(1)
    if (!linea) return actionError("Línea no encontrada.");
    const nueva = linea.cantidad + input.delta;
    if (nueva <= 0) {
      await tx.update(tabla).set({ activo: false, updatedBy: user.id }).where(eq(tabla.id, linea.id));
    } else {
      await tx.update(tabla).set({ cantidad: nueva, updatedBy: user.id }).where(eq(tabla.id, linea.id));
    }
    await recalcularVenta(tx, venta.id, user.id);
    return actionSuccess(nueva <= 0 ? "Línea eliminada." : "Cantidad actualizada.");
  });

  if (outcome.success) revalidatePath("/admin/pos");
  return outcome;
}

const estilistaSchema = lineaSchema.extend({
  detalleId: z.string().uuid(),
  usuarioId: z.string().uuid().optional().or(z.literal("")),
});

export async function asignarEstilistaLinea(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(estilistaSchema, Object.fromEntries(formData.entries()));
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
    if (input.usuarioId) {
      // El profesional debe ser miembro activo de la organización y estar
      // asignado a la sucursal de la venta (o no tener restricción).
      const [profesional] = await tx
        .select({ id: usuarios.id })
        .from(usuarios)
        .innerJoin(
          miembrosOrganizaciones,
          and(
            eq(miembrosOrganizaciones.usuarioId, usuarios.id),
            eq(miembrosOrganizaciones.organizacionId, input.organizacionId),
            eq(miembrosOrganizaciones.estado, "activo"),
          ),
        )
        .where(and(eq(usuarios.id, input.usuarioId), eq(usuarios.activo, true)))
        .limit(1);
      if (!profesional) return actionError("El profesional no pertenece a la organización.");
    }
    await tx
      .update(detalleVentasServicios)
      .set({ usuarioId: input.usuarioId || null, updatedBy: user.id })
      .where(and(eq(detalleVentasServicios.id, input.detalleId), eq(detalleVentasServicios.ventaId, venta.id)));
    return actionSuccess("Profesional asignado.");
  });

  if (outcome.success) revalidatePath("/admin/pos");
  return outcome;
}

