"use server";

import { and, desc, eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDatabase } from "@/db/client";
import { withDbRetry } from "@/db/retry";
import { usuarios } from "@/db/schema/core";
import { citas, citasHistorial, detalleCitasServicios, recursos } from "@/db/schema/operations";
import { servicios } from "@/db/schema/catalogs";
import { assertBranchScope, checkPermission } from "@/lib/auth/authorization";
import { isCitaEditable, type CitaRow } from "@/modules/agenda";
import { CITA_STALE_MESSAGE, clienteEnOrganizacion, getCita, lockSucursalAgenda, profesionalAsignadoASucursal, registrarHistorialCita, validarDisponibilidadCita, verificarColisionEstilista, versionCoincide, violacionesAError } from "@/modules/agenda/service";
import { parseFechaHoraInput } from "@/modules/agenda/timezone";
import { emitirTokenGestion } from "@/modules/reservas/gestion";
import { enviarAvisoDiferido } from "@/lib/email/aviso-email";
import { encolarAvisoCita } from "@/modules/notificaciones/service";
import { TIPO_CAMBIO, TIPO_CANCELACION, TIPO_CONFIRMACION, TIPO_RECORDATORIO, type TipoNotificacion } from "@/modules/notificaciones/rules";
import { sugerenciasEnConflicto, syncRecursosCita, syncServiciosCita } from "@/app/admin/agenda/acciones/comun";
import type { CitaActionState, CitaHistorialEvento, CitaMutationResult } from "@/app/admin/agenda/acciones/tipos";

const citaSchema = z.object({
  id: z.string().uuid().optional().or(z.literal("")),
  organizacionId: z.string().uuid(),
  sucursalId: z.string().uuid(),
  clienteId: z.string().uuid().optional().or(z.literal("")),
  usuarioId: z.string().uuid().optional().or(z.literal("")),
  fechaHora: z.string().min(1, "Indica fecha y hora."),
  duracionMinutos: z.coerce.number().int().min(5).max(1440),
  notas: z.string().trim().max(4000).optional().or(z.literal("")),
  // Concurrencia optimista: versión leída al abrir el formulario.
  version: z.coerce.number().int().min(1).optional(),
});

export async function saveCita(_previousState: CitaActionState, formData: FormData): Promise<CitaActionState> {
  const servicioIds = [...new Set(formData.getAll("servicioIds").map(String).filter((v) => v !== ""))];
  if (!servicioIds.every((id) => z.string().uuid().safeParse(id).success)) {
    return { error: "Uno o más servicios son inválidos." };
  }
  const recursoIds = [...new Set(formData.getAll("recursoIds").map(String).filter((v) => v !== ""))];
  if (!recursoIds.every((id) => z.string().uuid().safeParse(id).success)) {
    return { error: "Uno o más recursos son inválidos." };
  }
  const result = citaSchema.safeParse(Object.fromEntries(formData.entries()));
  if (!result.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of result.error.issues) {
      const key = String(issue.path[0] ?? "");
      if (key && !fieldErrors[key]) fieldErrors[key] = issue.message;
    }
    return { error: result.error.issues[0]?.message ?? "Revisa los datos de la cita.", fieldErrors };
  }
  const input = result.data;
  const access = await checkPermission(input.organizacionId, "agenda.editar");
  if (!access) return { error: "No tienes permiso para editar la agenda." };
  const { user } = access;
  const db = getDatabase();

  try {
    const outcome = await withDbRetry(() =>
      db.transaction(async (tx): Promise<CitaActionState> => {
      // Serializa mutaciones de agenda por sucursal antes de validar/escribir.
      const sucursal = await lockSucursalAgenda(tx, input.organizacionId, input.sucursalId);
      if (!sucursal) return { error: "La sucursal no existe o no pertenece a la organización." };
      if (!sucursal.activo) return { error: "La sucursal está inactiva." };
      if (!(await assertBranchScope(access, input.sucursalId, tx))) {
        return { error: "No tienes acceso a esta sucursal." };
      }

      const fechaHora = parseFechaHoraInput(input.fechaHora, sucursal.zonaHoraria);
      if (!fechaHora) return { error: "Fecha y hora inválidas." };

      if (input.clienteId) {
        const existeCliente = await clienteEnOrganizacion(tx, input.organizacionId, input.clienteId);
        if (!existeCliente) return { error: "El cliente no pertenece a la organización." };
      }
      if (input.usuarioId) {
        const asignado = await profesionalAsignadoASucursal(tx, input.organizacionId, input.sucursalId, input.usuarioId);
        if (!asignado) return { error: "El profesional no está asignado a esta sucursal." };
      }

      const servicioRows = servicioIds.length > 0
        ? await tx
            .select({ id: servicios.id, precio: servicios.precioBase })
            .from(servicios)
            .where(and(eq(servicios.organizacionId, input.organizacionId), eq(servicios.activo, true), inArray(servicios.id, servicioIds)))
        : [];
      if (servicioRows.length !== servicioIds.length) return { error: "Uno o más servicios no son válidos." };
      const totalEstimado = servicioRows.reduce((sum, r) => sum + parseFloat(r.precio), 0).toFixed(2);

      if (recursoIds.length > 0) {
        const recursoRows = await tx
          .select({ id: recursos.id })
          .from(recursos)
          .where(
            and(
              eq(recursos.organizacionId, input.organizacionId),
              eq(recursos.sucursalId, input.sucursalId),
              eq(recursos.activo, true),
              inArray(recursos.id, recursoIds),
            ),
          );
        if (recursoRows.length !== recursoIds.length) {
          return { error: "Uno o más recursos no están disponibles en esta sucursal." };
        }
      }

      let previa: CitaRow | null = null;
      if (input.id) {
        previa = await getCita(tx, input.organizacionId, input.id);
        if (!previa || !previa.activo) return { error: "La cita no existe." };
        if (!(await assertBranchScope(access, previa.sucursalId, tx))) {
          return { error: "No tienes acceso a esta sucursal." };
        }
        if (!isCitaEditable(previa.estado)) {
          return { error: "Una cita cancelada, completada o no asistida solo puede cambiar de fecha." };
        }
        if (!versionCoincide(previa, input.version)) {
          return { error: CITA_STALE_MESSAGE };
        }
      }

      const disponibilidad = await validarDisponibilidadCita(tx, {
        organizacionId: input.organizacionId,
        sucursalId: input.sucursalId,
        usuarioId: input.usuarioId || null,
        fechaHora,
        duracionMinutos: input.duracionMinutos,
        zonaHoraria: sucursal.zonaHoraria,
        ignoreCitaId: input.id || null,
        capacidadSinAsignar: sucursal.capacidadSinAsignar,
        recursoIds,
      });
      if (!disponibilidad.ok) {
        const sugerencias = await sugerenciasEnConflicto(tx, {
          organizacionId: input.organizacionId,
          sucursalId: input.sucursalId,
          usuarioId: input.usuarioId || null,
          fechaHora,
          duracionMinutos: input.duracionMinutos,
          zonaHoraria: sucursal.zonaHoraria,
          capacidadSinAsignar: sucursal.capacidadSinAsignar,
          ignoreCitaId: input.id || null,
          recursoIds,
        });
        return { error: violacionesAError(disponibilidad), sugerencias };
      }

      if (input.usuarioId) {
        const colision = await verificarColisionEstilista(tx, {
          sucursalId: input.sucursalId,
          usuarioId: input.usuarioId,
          inicio: fechaHora,
          fin: new Date(fechaHora.getTime() + input.duracionMinutos * 60_000),
          ignoreCitaId: input.id || null,
        });
        if (colision) {
          return { error: "El profesional ya tiene una cita en ese horario." };
        }
      }

      const values = {
        organizacionId: input.organizacionId,
        sucursalId: input.sucursalId,
        clienteId: input.clienteId || null,
        usuarioId: input.usuarioId || null,
        fechaHora,
        duracionMinutos: input.duracionMinutos,
        notas: input.notas || null,
        totalEstimado,
        updatedBy: user.id,
      };

      let citaId: string;
      if (previa) {
        // Edición: el estado se preserva (no forma parte de `values`).
        await tx
          .update(citas)
          .set({ ...values, version: previa.version + 1 })
          .where(eq(citas.id, previa.id));
        citaId = previa.id;
      } else {
        const [inserted] = await tx
          .insert(citas)
          .values({ ...values, estado: "pendiente", createdBy: user.id })
          .returning({ id: citas.id });
        citaId = inserted.id;
      }

      await syncServiciosCita(tx, citaId, servicioRows, user.id);
      await syncRecursosCita(tx, { citaId, organizacionId: input.organizacionId, recursoIds, userId: user.id });
      await registrarHistorialCita(tx, {
        citaId,
        organizacionId: input.organizacionId,
        usuarioId: user.id,
        accion: previa ? "editada" : "creada",
        detalle: {
          fechaHora: fechaHora.toISOString(),
          duracionMinutos: input.duracionMinutos,
          profesionalId: input.usuarioId || null,
          servicioIds,
          recursoIds,
          ...(previa
            ? {
                previo: {
                  fechaHora: previa.fechaHora.toISOString(),
                  duracionMinutos: previa.duracionMinutos,
                  profesionalId: previa.usuarioId,
                },
              }
            : {}),
        },
      });
      let avisoDiferido: {
        organizacionId: string;
        citaId: string;
        tipo: TipoNotificacion;
        fechaHoraPrevia?: Date;
        gestionUrl?: string | null;
      } | null = null;
      if (!previa) {
        // El cliente puede autogestionar la cita: el enlace llega en el correo
        // de confirmación (mismo canal que las reservas web).
        const gestion = await emitirTokenGestion(tx, {
          organizacionId: input.organizacionId,
          citaId,
        });
        avisoDiferido = {
          organizacionId: input.organizacionId,
          citaId,
          tipo: TIPO_CONFIRMACION,
          gestionUrl: gestion?.url ?? null,
        };
      } else if (fechaHora.getTime() !== previa.fechaHora.getTime()) {
        avisoDiferido = {
          organizacionId: input.organizacionId,
          citaId,
          tipo: TIPO_CAMBIO,
          fechaHoraPrevia: previa.fechaHora,
        };
      }
      return { success: true, message: "Cita guardada correctamente.", citaId, avisoDiferido };
    }),
    );

    if (outcome.success) {
      if (outcome.avisoDiferido) {
        const aviso = outcome.avisoDiferido;
        enviarAvisoDiferido(async () => {
          await encolarAvisoCita(getDatabase(), aviso);
          if (aviso.tipo === TIPO_CONFIRMACION) {
            await encolarAvisoCita(getDatabase(), {
              organizacionId: aviso.organizacionId,
              citaId: aviso.citaId,
              tipo: TIPO_RECORDATORIO,
              gestionUrl: aviso.gestionUrl,
            });
          }
        });
      }
      revalidatePath("/admin/agenda");
      revalidatePath("/admin/pos");
    }
    return outcome;
  } catch (error) {
    console.error("saveCita", error);
    return { error: "No se pudo guardar la cita. Intenta de nuevo." };
  }
}

const servicioCitaSchema = z.object({
  organizacionId: z.string().uuid(),
  citaId: z.string().uuid(),
  servicioId: z.string().uuid(),
  agregar: z.coerce.boolean(),
  version: z.coerce.number().int().min(1).optional(),
});

/**
 * Agrega o quita un servicio de la cita desde el panel lateral y recalcula
 * duración y total estimado. Solo aplica a citas editables.
 */
export async function toggleServicioCita(formData: FormData): Promise<CitaMutationResult> {
  const result = servicioCitaSchema.safeParse(Object.fromEntries(formData.entries()));
  if (!result.success) return { success: false, error: "Datos inválidos para el servicio." };
  const input = result.data;
  const access = await checkPermission(input.organizacionId, "agenda.editar");
  if (!access) return { success: false, error: "No tienes permiso para editar la agenda." };
  const { user } = access;
  const db = getDatabase();

  try {
    const outcome = await withDbRetry(() =>
      db.transaction(async (tx): Promise<CitaMutationResult> => {
      const cita = await getCita(tx, input.organizacionId, input.citaId);
      if (!cita || !cita.activo) return { success: false, error: "La cita no existe." };
      if (!(await assertBranchScope(access, cita.sucursalId, tx))) {
        return { success: false, error: "La cita pertenece a una sucursal sin acceso." };
      }
      if (!isCitaEditable(cita.estado)) {
        return { success: false, error: "Solo se pueden modificar servicios en citas pendientes, confirmadas o en proceso." };
      }
      if (!versionCoincide(cita, input.version)) {
        return { success: false, error: CITA_STALE_MESSAGE };
      }

      const [servicio] = await tx
        .select({ id: servicios.id, precio: servicios.precioBase, duracion: servicios.duracionMinutos })
        .from(servicios)
        .where(and(eq(servicios.id, input.servicioId), eq(servicios.organizacionId, input.organizacionId), eq(servicios.activo, true)))
        .limit(1);
      if (!servicio) return { success: false, error: "El servicio no está disponible." };

      const [existente] = await tx
        .select({ id: detalleCitasServicios.id, activo: detalleCitasServicios.activo })
        .from(detalleCitasServicios)
        .where(and(eq(detalleCitasServicios.citaId, cita.id), eq(detalleCitasServicios.servicioId, input.servicioId)))
        .limit(1);

      if (input.agregar) {
        if (existente?.activo) return { success: true, message: "El servicio ya está en la cita." };
        if (existente) {
          await tx.update(detalleCitasServicios).set({ activo: true, precio: servicio.precio, updatedBy: user.id }).where(eq(detalleCitasServicios.id, existente.id));
        } else {
          await tx.insert(detalleCitasServicios).values({ citaId: cita.id, servicioId: servicio.id, precio: servicio.precio, createdBy: user.id });
        }
      } else {
        if (!existente?.activo) return { success: true, message: "El servicio no estaba en la cita." };
        await tx.update(detalleCitasServicios).set({ activo: false, updatedBy: user.id }).where(eq(detalleCitasServicios.id, existente.id));
      }

      const activos = await tx
        .select({ precio: detalleCitasServicios.precio, duracion: servicios.duracionMinutos })
        .from(detalleCitasServicios)
        .innerJoin(servicios, eq(detalleCitasServicios.servicioId, servicios.id))
        .where(and(eq(detalleCitasServicios.citaId, cita.id), eq(detalleCitasServicios.activo, true)));

      const totalEstimado = activos.reduce((sum, a) => sum + Number(a.precio), 0).toFixed(2);
      const duracion = activos.length > 0 ? Math.max(activos.reduce((sum, a) => sum + a.duracion, 0), 5) : cita.duracionMinutos;
      await tx
        .update(citas)
        .set({ totalEstimado, duracionMinutos: duracion, version: cita.version + 1, updatedBy: user.id })
        .where(eq(citas.id, cita.id));
      await registrarHistorialCita(tx, {
        citaId: cita.id,
        organizacionId: input.organizacionId,
        usuarioId: user.id,
        accion: input.agregar ? "servicio_agregado" : "servicio_quitado",
        detalle: { servicioId: input.servicioId },
      });
      return { success: true, message: input.agregar ? "Servicio agregado." : "Servicio quitado." };
    }),
    );

    if (outcome.success) {
      revalidatePath("/admin/agenda");
      revalidatePath("/admin/pos");
    }
    return outcome;
  } catch (error) {
    console.error("toggleServicioCita", error);
    return { success: false, error: "No se pudo actualizar los servicios." };
  }
}

export async function toggleCitaActiva(formData: FormData): Promise<CitaMutationResult> {
  const organizationId = String(formData.get("organizacionId") ?? "");
  const id = String(formData.get("id") ?? "");
  const active = formData.get("activo") === "true";
  const parsed = z
    .object({
      organizationId: z.string().uuid(),
      id: z.string().uuid(),
      version: z.coerce.number().int().min(1).optional(),
    })
    .safeParse({ organizationId, id, version: formData.get("version") ?? undefined });
  if (!parsed.success) return { success: false, error: "Datos inválidos." };
  const access = await checkPermission(organizationId, "agenda.editar");
  if (!access) return { success: false, error: "No tienes permiso para editar la agenda." };
  const { user } = access;
  const db = getDatabase();
  const [cita] = await db
    .select({ sucursalId: citas.sucursalId, version: citas.version })
    .from(citas)
    .where(and(eq(citas.id, id), eq(citas.organizacionId, organizationId)))
    .limit(1);
  if (!cita) return { success: false, error: "La cita no existe." };
  if (!(await assertBranchScope(access, cita.sucursalId))) {
    return { success: false, error: "La cita pertenece a una sucursal sin acceso." };
  }
  if (!versionCoincide(cita, parsed.data.version)) {
    return { success: false, error: CITA_STALE_MESSAGE };
  }
  await withDbRetry(() =>
    db.transaction(async (tx) => {
      await tx
        .update(citas)
      .set({ activo: !active, version: cita.version + 1, updatedBy: user.id })
      .where(and(eq(citas.id, id), eq(citas.organizacionId, organizationId)));
    await registrarHistorialCita(tx, {
      citaId: id,
      organizacionId: organizationId,
      usuarioId: user.id,
      accion: active ? "ocultada" : "reactivada",
    });
  }),
  );
  if (active) {
    enviarAvisoDiferido(async () => {
      await encolarAvisoCita(getDatabase(), { organizacionId: organizationId, citaId: id, tipo: TIPO_CANCELACION });
    });
  }
  revalidatePath("/admin/agenda");
  revalidatePath("/admin/pos");
  return { success: true, message: active ? "Cita desactivada." : "Cita reactivada." };
}

/** Devuelve los últimos movimientos de la cita (más reciente primero). */
export async function getCitaHistorial(formData: FormData): Promise<{
  success: boolean;
  error?: string;
  eventos?: CitaHistorialEvento[];
}> {
  const parsed = z
    .object({ organizacionId: z.string().uuid(), citaId: z.string().uuid() })
    .safeParse(Object.fromEntries(formData.entries()));
  if (!parsed.success) return { success: false, error: "Datos inválidos." };
  const input = parsed.data;
  const access = await checkPermission(input.organizacionId, "agenda.ver");
  if (!access) return { success: false, error: "No tienes permiso para ver la agenda." };
  const db = getDatabase();
  const cita = await getCita(db, input.organizacionId, input.citaId);
  if (!cita) return { success: false, error: "La cita no existe." };
  if (!(await assertBranchScope(access, cita.sucursalId))) {
    return { success: false, error: "La cita pertenece a una sucursal sin acceso." };
  }
  const rows = await db
    .select({
      id: citasHistorial.id,
      accion: citasHistorial.accion,
      detalle: citasHistorial.detalle,
      createdAt: citasHistorial.createdAt,
      usuarioNombre: usuarios.nombre,
    })
    .from(citasHistorial)
    .leftJoin(usuarios, eq(citasHistorial.usuarioId, usuarios.id))
    .where(
      and(
        eq(citasHistorial.citaId, input.citaId),
        eq(citasHistorial.organizacionId, input.organizacionId),
      ),
    )
    .orderBy(desc(citasHistorial.createdAt))
    .limit(30);
  return {
    success: true,
    eventos: rows.map((row) => ({
      id: row.id,
      accion: row.accion,
      detalle: row.detalle ?? null,
      createdAt: row.createdAt.toISOString(),
      usuarioNombre: row.usuarioNombre ?? null,
    })),
  };
}

/* ------------------------------------------------------------------ */
/* Recursos físicos (cabina, silla, equipo) y asignación a citas         */
/* ------------------------------------------------------------------ */

export const crearCitaAction = saveCita;
