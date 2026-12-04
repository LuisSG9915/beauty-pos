"use server";

import { and, eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { getDatabase } from "@/db/client";
import { servicios } from "@/db/schema/catalogs";
import { clientes } from "@/db/schema/core";
import { citas, detalleCitasServicios, detalleVentasServicios, ventas } from "@/db/schema/operations";
import { actionError, actionSuccess, parseWithSchema, type ActionState } from "@/lib/action-state";
import { auditEvent } from "@/lib/audit";
import { canAccessBranch, checkPermission, hasPermission, sucursalesActivasDelAcceso } from "@/lib/auth/authorization";
import { leerSucursalCookie } from "@/lib/sucursal-cookie";
import { canTransitionEstado } from "@/modules/agenda";
import { getTicketData, type TicketData } from "@/modules/pos/ticket";
import { lineaSchema, lockVentaEditable, recalcularVenta, safeAdminReturnTo } from "@/app/admin/pos/acciones/comun";

export async function getOrCreateVentaDeCita(organizacionId: string, citaId: string): Promise<string | null> {
  const access = await checkPermission(organizacionId, "ventas.crear");
  if (!access) return null;
  const { user } = access;
  const db = getDatabase();

  return db.transaction(async (tx) => {
    const [cita] = await tx
      .select()
      .from(citas)
      .where(and(eq(citas.id, citaId), eq(citas.organizacionId, organizacionId), eq(citas.activo, true)))
      .limit(1)
      .for("update");
    if (!cita || !canAccessBranch(access, cita.sucursalId)) return null;

    const [existente] = await tx
      .select({ id: ventas.id })
      .from(ventas)
      .where(
        and(
          eq(ventas.citaId, cita.id),
          eq(ventas.organizacionId, organizacionId),
          eq(ventas.activo, true),
          // Una venta cancelada no bloquea reabrir el cobro de la cita.
          inArray(ventas.estado, ["en_proceso", "completada"]),
        ),
      )
      .limit(1);
    if (existente) return existente.id;

    const puedeIniciar = cita.estado === "en_proceso" || canTransitionEstado(cita.estado, "en_proceso");
    if (!puedeIniciar) return null;

    const serviciosCita = await tx
      .select({
        servicioId: detalleCitasServicios.servicioId,
        nombre: servicios.nombre,
        precio: detalleCitasServicios.precio,
      })
      .from(detalleCitasServicios)
      .innerJoin(servicios, eq(detalleCitasServicios.servicioId, servicios.id))
      .where(and(eq(detalleCitasServicios.citaId, cita.id), eq(detalleCitasServicios.activo, true)));

    const [venta] = await tx
      .insert(ventas)
      .values({
        organizacionId,
        sucursalId: cita.sucursalId,
        citaId: cita.id,
        clienteId: cita.clienteId,
        usuarioId: cita.usuarioId,
        estado: "en_proceso",
        createdBy: user.id,
      })
      .returning({ id: ventas.id });

    for (const servicio of serviciosCita) {
      await tx.insert(detalleVentasServicios).values({
        ventaId: venta.id,
        servicioId: servicio.servicioId,
        usuarioId: cita.usuarioId,
        nombre: servicio.nombre,
        precio: servicio.precio,
        cantidad: 1,
        createdBy: user.id,
      });
    }
    await recalcularVenta(tx, venta.id, user.id);
    if (cita.estado !== "en_proceso") {
      await tx.update(citas).set({ estado: "en_proceso", updatedBy: user.id }).where(eq(citas.id, cita.id));
    }
    return venta.id;
  });
}

export async function abrirVentaDeCita(formData: FormData) {
  const organizacionId = String(formData.get("organizacionId") ?? "");
  const citaId = String(formData.get("citaId") ?? "");
  const returnTo = safeAdminReturnTo(formData.get("returnTo"), `/admin/agenda?organizationId=${organizacionId}`);
  const ventaId = await getOrCreateVentaDeCita(organizacionId, citaId);
  if (ventaId) {
    const db = getDatabase();
    const [venta] = await db.select({ sucursalId: ventas.sucursalId }).from(ventas).where(eq(ventas.id, ventaId)).limit(1);
    const search = new URLSearchParams({ organizationId: organizacionId, ventaId, returnTo });
    if (venta?.sucursalId) search.set("sucursalId", venta.sucursalId);
    redirect(`/admin/pos?${search.toString()}`);
  }
  revalidatePath("/admin/agenda");
  redirect(returnTo);
}

/**
 * Variante sin redirect del "abrir venta": la usa el panel lateral de agenda
 * para abrir el checkout inline sin salir de la vista.
 */
export async function iniciarVentaDeCita(
  _previousState: ActionState<{ ventaId: string }>,
  formData: FormData,
): Promise<ActionState<{ ventaId: string }>> {
  const parsed = parseWithSchema(
    z.object({ organizacionId: z.string().uuid(), citaId: z.string().uuid() }),
    Object.fromEntries(formData.entries()),
  );
  if (!parsed.success) return parsed.state;
  const ventaId = await getOrCreateVentaDeCita(parsed.data.organizacionId, parsed.data.citaId);
  if (!ventaId) {
    return actionError("No se pudo abrir la venta. Revisa el estado de la cita.");
  }
  revalidatePath("/admin/agenda");
  return actionSuccess("Venta lista para cobrar.", { ventaId });
}

/** Datos del ticket para el checkout inline (sheet de agenda). */
export async function cargarTicket(
  organizacionId: string,
  ventaId: string,
): Promise<TicketData | null> {
  const access = await checkPermission(organizacionId, "ventas.ver");
  if (!access) return null;
  const ticket = await getTicketData(organizacionId, ventaId);
  if (!ticket || !canAccessBranch(access, ticket.venta.sucursalId)) return null;
  return {
    ...ticket,
    puedeCancelar: hasPermission(access, "ventas.cancelar"),
    puedeAjustarPago: hasPermission(access, "ventas.ajustar_pago") || hasPermission(access, "ventas.cancelar"),
    puedeFacturar: hasPermission(access, "facturacion.emitir"),
  };
}

export async function crearVentaDirecta(formData: FormData) {
  const parsed = parseWithSchema(
    z.object({
      organizacionId: z.string().uuid(),
      sucursalId: z.string().uuid().optional(),
    }),
    {
      organizacionId: formData.get("organizacionId"),
      sucursalId: formData.get("sucursalId") || undefined,
    },
  );
  if (!parsed.success) redirect("/admin/pos");
  const input = parsed.data;
  const access = await checkPermission(input.organizacionId, "ventas.crear");
  if (!access) redirect(`/admin/pos?organizationId=${input.organizacionId}`);
  const { user } = access;

  // La sucursal se resuelve en servidor con el mismo orden que el contexto de
  // página: el valor que trae el formulario (la página lo fijó con
  // `context.sucursalId`) solo cuenta si cae dentro del alcance; después la
  // cookie preferida y al final la primera activa. Verificar pertenencia a
  // `branches` equivale a `assertBranchScope` (org + activa + alcance) sin una
  // ronda extra a la base.
  const branches = await sucursalesActivasDelAcceso(access);
  const preferidaId = await leerSucursalCookie(input.organizacionId);
  const branch =
    (input.sucursalId ? branches.find((item) => item.id === input.sucursalId) : undefined) ??
    (preferidaId ? branches.find((item) => item.id === preferidaId) : undefined) ??
    branches[0];
  if (!branch) redirect(`/admin/pos?organizationId=${input.organizacionId}`);

  const db = getDatabase();
  const [venta] = await db
    .insert(ventas)
    .values({ organizacionId: input.organizacionId, sucursalId: branch.id, estado: "en_proceso", createdBy: user.id })
    .returning({ id: ventas.id });
  redirect(`/admin/pos?organizationId=${input.organizacionId}&sucursalId=${branch.id}&ventaId=${venta.id}`);
}

const asignarClienteSchema = lineaSchema.extend({ clienteId: z.string().uuid() });


/** Asigna (o cambia) el cliente de una venta en proceso. Requisito para
 * vender paquetes o consumir sesiones del cliente. */
export async function asignarClienteVenta(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(asignarClienteSchema, Object.fromEntries(formData.entries()));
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
    const [cliente] = await tx
      .select({ id: clientes.id, nombre: clientes.nombre })
      .from(clientes)
      .where(and(eq(clientes.id, input.clienteId), eq(clientes.organizacionId, input.organizacionId), eq(clientes.activo, true)))
      .limit(1);
    if (!cliente) return actionError("Selecciona un cliente válido.");
    await tx.update(ventas).set({ clienteId: cliente.id, updatedBy: user.id }).where(eq(ventas.id, venta.id));
    await auditEvent(tx, {
      organizacionId: input.organizacionId,
      sucursalId: venta.sucursalId,
      usuarioId: user.id,
      accion: "venta.cliente",
      entidad: "venta",
      entidadId: venta.id,
      detalle: { clienteId: cliente.id, clienteNombre: cliente.nombre },
    });
    return actionSuccess(`Cliente asignado: ${cliente.nombre}.`);
  });
  if (outcome.success) revalidatePath("/admin/pos");
  return outcome;
}
