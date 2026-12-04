"use server";

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDatabase } from "@/db/client";
import { withDbRetry } from "@/db/retry";
import { citas } from "@/db/schema/operations";
import { auditEvent } from "@/lib/audit";
import { assertBranchScope, checkPermission, type ResolvedAccess } from "@/lib/auth/authorization";
import { canRescheduleEstado, isCitaEditable, type AgendaDb } from "@/modules/agenda";
import { CITA_STALE_MESSAGE, getCita, lockSucursalAgenda, profesionalAsignadoASucursal, recursosDeCita, registrarHistorialCita, validarDisponibilidadCita, verificarColisionEstilista, versionCoincide, violacionesAError } from "@/modules/agenda/service";
import { parseFechaHoraInput } from "@/modules/agenda/timezone";
import { emitirTokenGestion } from "@/modules/reservas/gestion";
import { enviarAvisoDiferido } from "@/lib/email/aviso-email";
import { encolarAvisoCita } from "@/modules/notificaciones/service";
import { TIPO_CAMBIO, type TipoNotificacion } from "@/modules/notificaciones/rules";
import { sugerenciasEnConflicto } from "@/app/admin/agenda/acciones/comun";
import type { CitaMutationResult } from "@/app/admin/agenda/acciones/tipos";

const moveSchema = z.object({
  organizacionId: z.string().uuid(),
  citaId: z.string().uuid(),
  fechaHora: z.string().min(1),
  usuarioId: z.string().uuid().optional().or(z.literal("")),
  version: z.coerce.number().int().min(1).optional(),
});

async function moverCitaEnTx(
  tx: AgendaDb,
  input: z.infer<typeof moveSchema>,
  formData: FormData,
  access: ResolvedAccess,
  opts: { reactivarAPendiente: boolean },
): Promise<CitaMutationResult> {
  const userId = access.user.id;
  const referencia = await getCita(tx, input.organizacionId, input.citaId);
  if (!referencia || !referencia.activo) return { success: false, error: "La cita no existe." };
  if (!(await assertBranchScope(access, referencia.sucursalId))) {
    return { success: false, error: "La cita pertenece a una sucursal sin acceso." };
  }
  const sucursal = await lockSucursalAgenda(tx, input.organizacionId, referencia.sucursalId);
  if (!sucursal) return { success: false, error: "La sucursal ya no existe." };
  const cita = await getCita(tx, input.organizacionId, input.citaId);
  if (!cita || !cita.activo) return { success: false, error: "La cita no existe." };

  if (!versionCoincide(cita, input.version)) {
    return { success: false, error: CITA_STALE_MESSAGE };
  }

  if (opts.reactivarAPendiente) {
    if (!canRescheduleEstado(cita.estado)) {
      return { success: false, error: `Una cita en estado "${cita.estado}" no puede cambiar de fecha.` };
    }
  } else if (!isCitaEditable(cita.estado)) {
    return { success: false, error: "Una cita cancelada, completada o no asistida solo puede reagendarse." };
  }

  const fechaHora = parseFechaHoraInput(input.fechaHora, sucursal.zonaHoraria);
  if (!fechaHora) return { success: false, error: "Fecha y hora inválidas." };

  const usuarioId = formData.has("usuarioId") ? input.usuarioId || null : cita.usuarioId;
  if (usuarioId) {
    const asignado = await profesionalAsignadoASucursal(tx, input.organizacionId, cita.sucursalId, usuarioId);
    if (!asignado) return { success: false, error: "El profesional no está asignado a esta sucursal." };
  }

  // Mover conserva los recursos asignados a la cita.
  const recursoIds = await recursosDeCita(tx, cita.id);
  const disponibilidad = await validarDisponibilidadCita(tx, {
    organizacionId: input.organizacionId,
    sucursalId: cita.sucursalId,
    usuarioId,
    fechaHora,
    duracionMinutos: cita.duracionMinutos,
    zonaHoraria: sucursal.zonaHoraria,
    ignoreCitaId: cita.id,
    capacidadSinAsignar: sucursal.capacidadSinAsignar,
    recursoIds,
  });
  if (!disponibilidad.ok) {
    const sugerencias = await sugerenciasEnConflicto(tx, {
      organizacionId: input.organizacionId,
      sucursalId: cita.sucursalId,
      usuarioId,
      fechaHora,
      duracionMinutos: cita.duracionMinutos,
      zonaHoraria: sucursal.zonaHoraria,
      capacidadSinAsignar: sucursal.capacidadSinAsignar,
      ignoreCitaId: cita.id,
      recursoIds,
    });
    return { success: false, error: violacionesAError(disponibilidad), sugerencias };
  }

  if (usuarioId) {
    const colision = await verificarColisionEstilista(tx, {
      sucursalId: cita.sucursalId,
      usuarioId,
      inicio: fechaHora,
      fin: new Date(fechaHora.getTime() + cita.duracionMinutos * 60_000),
      ignoreCitaId: cita.id,
    });
    if (colision) {
      return { success: false, error: "El profesional ya tiene una cita en ese horario." };
    }
  }

  await tx
    .update(citas)
    .set({
      fechaHora,
      usuarioId,
      ...(opts.reactivarAPendiente ? { estado: "pendiente" } : {}),
      version: cita.version + 1,
      updatedBy: userId,
    })
    .where(eq(citas.id, cita.id));
  await registrarHistorialCita(tx, {
    citaId: cita.id,
    organizacionId: input.organizacionId,
    usuarioId: userId,
    accion: opts.reactivarAPendiente ? "reagendada" : "movida",
    detalle: {
      fechaHoraDe: cita.fechaHora.toISOString(),
      fechaHoraA: fechaHora.toISOString(),
      profesionalDe: cita.usuarioId,
      profesionalA: usuarioId,
      ...(opts.reactivarAPendiente ? { estadoDe: cita.estado } : {}),
    },
  });
  let avisoDiferido: {
    organizacionId: string;
    citaId: string;
    tipo: TipoNotificacion;
    fechaHoraPrevia?: Date;
    gestionUrl?: string | null;
  } | null = null;
  if (fechaHora.getTime() !== cita.fechaHora.getTime()) {
    // Si la cita aún no tiene enlace de autogestión (legada), el correo de
    // cambio lo entrega; si ya lo tiene, el enlace original sigue vigente.
    const gestion = await emitirTokenGestion(tx, {
      organizacionId: input.organizacionId,
      citaId: cita.id,
    });
    avisoDiferido = {
      organizacionId: input.organizacionId,
      citaId: cita.id,
      tipo: TIPO_CAMBIO,
      fechaHoraPrevia: cita.fechaHora,
      gestionUrl: gestion?.url ?? null,
    };
  }
  return {
    success: true,
    message: opts.reactivarAPendiente ? "Cita cambió de fecha y quedó pendiente." : "Cita movida.",
    avisoDiferido,
  };
}

/** Mueve la cita a otra fecha/hora (y opcionalmente a otro profesional) conservando su estado. */
export async function moveCita(formData: FormData): Promise<CitaMutationResult> {
  const result = moveSchema.safeParse(Object.fromEntries(formData.entries()));
  if (!result.success) return { success: false, error: "Datos inválidos para mover la cita." };
  const input = result.data;
  const access = await checkPermission(input.organizacionId, "agenda.editar");
  if (!access) return { success: false, error: "No tienes permiso para editar la agenda." };
  const db = getDatabase();

  try {
    const outcome = await withDbRetry(() =>
      db.transaction((tx) => moverCitaEnTx(tx, input, formData, access, { reactivarAPendiente: false })),
    );
    if (outcome.success) {
      if (outcome.avisoDiferido) {
        const aviso = outcome.avisoDiferido;
        enviarAvisoDiferido(async () => {
          await encolarAvisoCita(getDatabase(), aviso);
        });
      }
      revalidatePath("/admin/agenda");
      revalidatePath("/admin/pos");
    }
    return outcome;
  } catch (error) {
    console.error("moveCita", error);
    return { success: false, error: "No se pudo mover la cita." };
  }
}

/**
 * Reagenda explícitamente: mueve la cita a una nueva fecha/hora y la regresa a
 * "pendiente". Permite rescatar citas canceladas o no asistidas; no aplica a
 * citas en proceso ni completadas (ligadas a una venta).
 */
export async function rescheduleCita(formData: FormData): Promise<CitaMutationResult> {
  const result = moveSchema.safeParse(Object.fromEntries(formData.entries()));
  if (!result.success) return { success: false, error: "Datos inválidos para cambiar la fecha de la cita." };
  const input = result.data;
  const access = await checkPermission(input.organizacionId, "agenda.editar");
  if (!access) return { success: false, error: "No tienes permiso para editar la agenda." };
  const db = getDatabase();

  try {
    const outcome = await withDbRetry(() =>
      db.transaction((tx) => moverCitaEnTx(tx, input, formData, access, { reactivarAPendiente: true })),
    );
    if (outcome.success) {
      if (outcome.avisoDiferido) {
        const aviso = outcome.avisoDiferido;
        enviarAvisoDiferido(async () => {
          await encolarAvisoCita(getDatabase(), aviso);
        });
      }
      revalidatePath("/admin/agenda");
      revalidatePath("/admin/pos");
    }
    return outcome;
  } catch (error) {
    console.error("rescheduleCita", error);
    return { success: false, error: "No se pudo cambiar la fecha de la cita." };
  }
}

const duracionSchema = z.object({
  organizacionId: z.string().uuid(),
  citaId: z.string().uuid(),
  // Rango alineado al asa de la tarjeta: snap de 15 min, 15–720.
  duracionMinutos: z.coerce.number().int().min(15).max(720),
  version: z.coerce.number().int().min(1).optional(),
});

/**
 * Ajusta la duración de una cita (asa inferior de la tarjeta) conservando su
 * inicio, profesional y estado. Valida múltiplo de 15, versión optimista y
 * disponibilidad contra citas, bloqueos y recursos existentes. No encola aviso
 * al cliente: la hora de inicio no cambia.
 */
export async function cambiarDuracionCita(formData: FormData): Promise<CitaMutationResult> {
  const result = duracionSchema.safeParse(Object.fromEntries(formData.entries()));
  if (!result.success) {
    return { success: false, error: "La duración debe ser un múltiplo de 15 entre 15 y 720 minutos." };
  }
  const input = result.data;
  if (input.duracionMinutos % 15 !== 0) {
    return { success: false, error: "La duración debe ser múltiplo de 15 minutos." };
  }
  const access = await checkPermission(input.organizacionId, "agenda.editar");
  if (!access) return { success: false, error: "No tienes permiso para editar la agenda." };
  const userId = access.user.id;
  const db = getDatabase();

  try {
    const outcome = await withDbRetry(() =>
      db.transaction(async (tx): Promise<CitaMutationResult> => {
        const referencia = await getCita(tx, input.organizacionId, input.citaId);
      if (!referencia || !referencia.activo) {
        return { success: false, error: "La cita no existe." };
      }
      if (!(await assertBranchScope(access, referencia.sucursalId, tx))) {
        return { success: false, error: "La cita pertenece a una sucursal sin acceso." };
      }
      const sucursal = await lockSucursalAgenda(tx, input.organizacionId, referencia.sucursalId);
      if (!sucursal) return { success: false, error: "La sucursal ya no existe." };
      // Relectura bajo el lock de sucursal para validar el estado más reciente.
      const cita = await getCita(tx, input.organizacionId, input.citaId);
      if (!cita || !cita.activo) return { success: false, error: "La cita no existe." };
      if (!isCitaEditable(cita.estado)) {
        return {
          success: false,
          error: "Solo se puede ajustar la duración de citas pendientes, confirmadas o en proceso.",
        };
      }
      if (!versionCoincide(cita, input.version)) {
        return { success: false, error: CITA_STALE_MESSAGE };
      }
      if (input.duracionMinutos === cita.duracionMinutos) {
        return { success: true, message: "La duración ya era la indicada." };
      }

      // La cita conserva sus recursos asignados al cambiar duración.
      const recursoIds = await recursosDeCita(tx, cita.id);
      const disponibilidad = await validarDisponibilidadCita(tx, {
        organizacionId: input.organizacionId,
        sucursalId: cita.sucursalId,
        usuarioId: cita.usuarioId,
        fechaHora: cita.fechaHora,
        duracionMinutos: input.duracionMinutos,
        zonaHoraria: sucursal.zonaHoraria,
        ignoreCitaId: cita.id,
        capacidadSinAsignar: sucursal.capacidadSinAsignar,
        recursoIds,
      });
      if (!disponibilidad.ok) {
        const sugerencias = await sugerenciasEnConflicto(tx, {
          organizacionId: input.organizacionId,
          sucursalId: cita.sucursalId,
          usuarioId: cita.usuarioId,
          fechaHora: cita.fechaHora,
          duracionMinutos: input.duracionMinutos,
          zonaHoraria: sucursal.zonaHoraria,
          capacidadSinAsignar: sucursal.capacidadSinAsignar,
          ignoreCitaId: cita.id,
          recursoIds,
        });
        return { success: false, error: violacionesAError(disponibilidad), sugerencias };
      }

      await tx
        .update(citas)
        .set({
          duracionMinutos: input.duracionMinutos,
          version: cita.version + 1,
          updatedBy: userId,
        })
        .where(eq(citas.id, cita.id));
      await registrarHistorialCita(tx, {
        citaId: cita.id,
        organizacionId: input.organizacionId,
        usuarioId: userId,
        accion: "duracion",
        detalle: { de: cita.duracionMinutos, a: input.duracionMinutos },
      });
      await auditEvent(tx, {
        organizacionId: input.organizacionId,
        sucursalId: cita.sucursalId,
        usuarioId: userId,
        accion: "agenda.cita_duracion",
        entidad: "citas",
        entidadId: cita.id,
        detalle: {
          duracionDe: cita.duracionMinutos,
          duracionA: input.duracionMinutos,
        },
      });
      return { success: true, message: "Duración actualizada." };
    }),
    );

    if (outcome.success) {
      revalidatePath("/admin/agenda");
      revalidatePath("/admin/pos");
    }
    return outcome;
  } catch (error) {
    console.error("cambiarDuracionCita", error);
    return { success: false, error: "No se pudo cambiar la duración." };
  }
}

/* ------------------------------------------------------------------ */
/* Disponibilidad: horarios, bloqueos y capacidad "sin asignar"          */
/* ------------------------------------------------------------------ */

export const moverCitaAction = moveCita;
