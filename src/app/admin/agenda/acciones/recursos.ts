"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDatabase } from "@/db/client";
import { withDbRetry } from "@/db/retry";
import { citaRecursos, citas, recursos, RECURSO_TIPOS } from "@/db/schema/operations";
import { auditEvent } from "@/lib/audit";
import { assertBranchScope, checkPermission } from "@/lib/auth/authorization";
import { isCitaEditable } from "@/modules/agenda";
import { CITA_STALE_MESSAGE, getCita, lockSucursalAgenda, recursosDeCita, registrarHistorialCita, validarDisponibilidadCita, versionCoincide, violacionesAError } from "@/modules/agenda/service";
import type { CitaMutationResult } from "@/app/admin/agenda/acciones/tipos";

const recursoSchema = z.object({
  organizacionId: z.string().uuid(),
  sucursalId: z.string().uuid(),
  nombre: z.string().trim().min(2, "Indica el nombre del recurso.").max(160),
  tipo: z.enum(RECURSO_TIPOS),
  capacidad: z.coerce.number().int().min(1).max(100),
  notas: z.string().trim().max(400).optional().or(z.literal("")),
});

/** Registra un recurso físico de la sucursal (cabina, silla, equipo…). */
export async function saveRecurso(formData: FormData): Promise<CitaMutationResult> {
  const result = recursoSchema.safeParse(Object.fromEntries(formData.entries()));
  if (!result.success) return { success: false, error: result.error.issues[0]?.message ?? "Datos inválidos." };
  const input = result.data;
  const access = await checkPermission(input.organizacionId, "agenda.editar");
  if (!access) return { success: false, error: "No tienes permiso para configurar la agenda." };
  if (!(await assertBranchScope(access, input.sucursalId))) {
    return { success: false, error: "No tienes acceso a esta sucursal." };
  }
  const db = getDatabase();
  try {
    const outcome = await withDbRetry(() =>
      db.transaction(async (tx): Promise<CitaMutationResult> => {
        const [inserted] = await tx
          .insert(recursos)
        .values({
          organizacionId: input.organizacionId,
          sucursalId: input.sucursalId,
          nombre: input.nombre,
          tipo: input.tipo,
          capacidad: input.capacidad,
          notas: input.notas || null,
          createdBy: access.user.id,
        })
        .returning({ id: recursos.id });
      await auditEvent(tx, {
        organizacionId: input.organizacionId,
        sucursalId: input.sucursalId,
        usuarioId: access.user.id,
        accion: "agenda.recurso_creado",
        entidad: "recursos",
        entidadId: inserted.id,
        detalle: { nombre: input.nombre, tipo: input.tipo, capacidad: input.capacidad },
      });
      return { success: true, message: "Recurso registrado." };
    }),
    );
    if (outcome.success) revalidatePath("/admin/agenda");
    return outcome;
  } catch (error) {
    console.error("saveRecurso", error);
    return { success: false, error: "No se pudo registrar el recurso." };
  }
}

/** Activa/desactiva un recurso. Desactivar no libera citas ya agendadas. */
export async function toggleRecurso(formData: FormData): Promise<CitaMutationResult> {
  const parsed = z
    .object({ organizacionId: z.string().uuid(), id: z.string().uuid(), activo: z.coerce.boolean() })
    .safeParse(Object.fromEntries(formData.entries()));
  if (!parsed.success) return { success: false, error: "Datos inválidos." };
  const input = parsed.data;
  const access = await checkPermission(input.organizacionId, "agenda.editar");
  if (!access) return { success: false, error: "No tienes permiso para configurar la agenda." };
  const db = getDatabase();
  const [recurso] = await db
    .select({ sucursalId: recursos.sucursalId })
    .from(recursos)
    .where(and(eq(recursos.id, input.id), eq(recursos.organizacionId, input.organizacionId)))
    .limit(1);
  if (!recurso) return { success: false, error: "El recurso no existe." };
  if (!(await assertBranchScope(access, recurso.sucursalId))) {
    return { success: false, error: "No tienes acceso a esta sucursal." };
  }
  await db
    .update(recursos)
    .set({ activo: !input.activo, updatedBy: access.user.id })
    .where(eq(recursos.id, input.id));
  revalidatePath("/admin/agenda");
  return { success: true, message: input.activo ? "Recurso desactivado." : "Reactivado." };
}

const recursoCitaSchema = z.object({
  organizacionId: z.string().uuid(),
  citaId: z.string().uuid(),
  recursoId: z.string().uuid(),
  agregar: z.coerce.boolean(),
  version: z.coerce.number().int().min(1).optional(),
});

/**
 * Asigna o libera un recurso en una cita existente (panel lateral). Al
 * agregarlo se valida que el recurso esté libre en el horario de la cita.
 */
export async function toggleRecursoCita(formData: FormData): Promise<CitaMutationResult> {
  const result = recursoCitaSchema.safeParse(Object.fromEntries(formData.entries()));
  if (!result.success) return { success: false, error: "Datos inválidos para el recurso." };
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
        return { success: false, error: "Solo se pueden modificar recursos en citas pendientes, confirmadas o en proceso." };
      }
      if (!versionCoincide(cita, input.version)) {
        return { success: false, error: CITA_STALE_MESSAGE };
      }

      const [recurso] = await tx
        .select({ id: recursos.id, nombre: recursos.nombre })
        .from(recursos)
        .where(
          and(
            eq(recursos.id, input.recursoId),
            eq(recursos.organizacionId, input.organizacionId),
            eq(recursos.sucursalId, cita.sucursalId),
            eq(recursos.activo, true),
          ),
        )
        .limit(1);
      if (!recurso) return { success: false, error: "El recurso no está disponible en esta sucursal." };

      const [existente] = await tx
        .select({ id: citaRecursos.id, activo: citaRecursos.activo })
        .from(citaRecursos)
        .where(and(eq(citaRecursos.citaId, cita.id), eq(citaRecursos.recursoId, input.recursoId)))
        .limit(1);

      if (input.agregar) {
        if (existente?.activo) return { success: true, message: "El recurso ya está en la cita." };
        // El recurso debe estar libre en el horario actual de la cita.
        const sucursal = await lockSucursalAgenda(tx, input.organizacionId, cita.sucursalId);
        if (!sucursal) return { success: false, error: "La sucursal ya no existe." };
        const actuales = await recursosDeCita(tx, cita.id);
        const recursoIds = [...actuales.filter((id) => id !== input.recursoId), input.recursoId];
        const disponibilidad = await validarDisponibilidadCita(tx, {
          organizacionId: input.organizacionId,
          sucursalId: cita.sucursalId,
          usuarioId: cita.usuarioId,
          fechaHora: cita.fechaHora,
          duracionMinutos: cita.duracionMinutos,
          zonaHoraria: sucursal.zonaHoraria,
          ignoreCitaId: cita.id,
          capacidadSinAsignar: sucursal.capacidadSinAsignar,
          recursoIds,
        });
        if (!disponibilidad.ok) return { success: false, error: violacionesAError(disponibilidad) };
        if (existente) {
          await tx.update(citaRecursos).set({ activo: true, updatedBy: user.id }).where(eq(citaRecursos.id, existente.id));
        } else {
          await tx.insert(citaRecursos).values({
            citaId: cita.id,
            recursoId: input.recursoId,
            organizacionId: input.organizacionId,
            createdBy: user.id,
          });
        }
      } else {
        if (!existente?.activo) return { success: true, message: "El recurso no estaba en la cita." };
        await tx.update(citaRecursos).set({ activo: false, updatedBy: user.id }).where(eq(citaRecursos.id, existente.id));
      }

      await tx.update(citas).set({ version: cita.version + 1, updatedBy: user.id }).where(eq(citas.id, cita.id));
      await registrarHistorialCita(tx, {
        citaId: cita.id,
        organizacionId: input.organizacionId,
        usuarioId: user.id,
        accion: input.agregar ? "recurso_agregado" : "recurso_quitado",
        detalle: { recursoId: input.recursoId, nombre: recurso.nombre },
      });
      return { success: true, message: input.agregar ? "Recurso asignado." : "Recurso liberado." };
    }),
    );

    if (outcome.success) {
      revalidatePath("/admin/agenda");
      revalidatePath("/admin/pos");
    }
    return outcome;
  } catch (error) {
    console.error("toggleRecursoCita", error);
    return { success: false, error: "No se pudo actualizar los recursos." };
  }
}
