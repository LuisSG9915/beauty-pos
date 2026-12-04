"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDatabase } from "@/db/client";
import { withDbRetry } from "@/db/retry";
import { organizaciones, sucursales } from "@/db/schema/core";
import { bloqueosAgenda, horariosSucursales } from "@/db/schema/operations";
import { auditEvent } from "@/lib/audit";
import { assertBranchScope, checkPermission } from "@/lib/auth/authorization";
import { BLOQUEO_TIPOS } from "@/modules/agenda";
import { lockSucursalAgenda, profesionalAsignadoASucursal } from "@/modules/agenda/service";
import { parseFechaHoraInput } from "@/modules/agenda/timezone";
import { requiereCapacidad } from "@/modules/billing/queries";
import type { CitaMutationResult } from "@/app/admin/agenda/acciones/tipos";

const horarioSchema = z.object({
  organizacionId: z.string().uuid(),
  sucursalId: z.string().uuid(),
  diaSemana: z.coerce.number().int().min(0).max(6),
  iniciaMinutos: z.coerce.number().int().min(0).max(1439),
  terminaMinutos: z.coerce.number().int().min(1).max(1440),
});

/** Crea un turno de atención para un día de la semana en la sucursal. */
export async function saveHorarioSucursal(formData: FormData): Promise<CitaMutationResult> {
  const result = horarioSchema.safeParse(Object.fromEntries(formData.entries()));
  if (!result.success) return { success: false, error: "Datos inválidos para el horario." };
  const input = result.data;
  if (input.iniciaMinutos >= input.terminaMinutos) {
    return { success: false, error: "La hora de inicio debe ser anterior a la de cierre." };
  }
  const access = await checkPermission(input.organizacionId, "agenda.editar");
  if (!access) return { success: false, error: "No tienes permiso para configurar la agenda." };
  if (!(await assertBranchScope(access, input.sucursalId))) {
    return { success: false, error: "No tienes acceso a esta sucursal." };
  }
  const db = getDatabase();

  try {
    const outcome = await withDbRetry(() =>
      db.transaction(async (tx): Promise<CitaMutationResult> => {
        // Rechaza turnos traslapados en el mismo día: los huecos entre turnos
      // (comida, limpieza) se modelan como dos turnos no traslapados.
      const existentes = await tx
        .select({ iniciaMinutos: horariosSucursales.iniciaMinutos, terminaMinutos: horariosSucursales.terminaMinutos })
        .from(horariosSucursales)
        .where(
          and(
            eq(horariosSucursales.sucursalId, input.sucursalId),
            eq(horariosSucursales.diaSemana, input.diaSemana),
            eq(horariosSucursales.activo, true),
          ),
        );
      const traslapa = existentes.some(
        (turno) => input.iniciaMinutos < turno.terminaMinutos && turno.iniciaMinutos < input.terminaMinutos,
      );
      if (traslapa) {
        return { success: false, error: "El turno se traslapa con otro horario activo de ese día." };
      }
      await tx.insert(horariosSucursales).values({
        organizacionId: input.organizacionId,
        sucursalId: input.sucursalId,
        diaSemana: input.diaSemana,
        iniciaMinutos: input.iniciaMinutos,
        terminaMinutos: input.terminaMinutos,
        createdBy: access.user.id,
      });
      await auditEvent(tx, {
        organizacionId: input.organizacionId,
        sucursalId: input.sucursalId,
        usuarioId: access.user.id,
        accion: "agenda.horario_creado",
        entidad: "horarios_sucursales",
        detalle: {
          diaSemana: input.diaSemana,
          iniciaMinutos: input.iniciaMinutos,
          terminaMinutos: input.terminaMinutos,
        },
      });
      return { success: true, message: "Horario agregado." };
    }),
    );
    if (outcome.success) revalidatePath("/admin/agenda");
    return outcome;
  } catch (error) {
    console.error("saveHorarioSucursal", error);
    return { success: false, error: "No se pudo guardar el horario." };
  }
}

/** Activa/desactiva un turno de horario existente. */
export async function toggleHorarioSucursal(formData: FormData): Promise<CitaMutationResult> {
  const parsed = z
    .object({ organizacionId: z.string().uuid(), id: z.string().uuid(), activo: z.coerce.boolean() })
    .safeParse(Object.fromEntries(formData.entries()));
  if (!parsed.success) return { success: false, error: "Datos inválidos." };
  const input = parsed.data;
  const access = await checkPermission(input.organizacionId, "agenda.editar");
  if (!access) return { success: false, error: "No tienes permiso para configurar la agenda." };
  const db = getDatabase();
  const [horario] = await db
    .select({ sucursalId: horariosSucursales.sucursalId })
    .from(horariosSucursales)
    .where(and(eq(horariosSucursales.id, input.id), eq(horariosSucursales.organizacionId, input.organizacionId)))
    .limit(1);
  if (!horario) return { success: false, error: "El horario no existe." };
  if (!(await assertBranchScope(access, horario.sucursalId))) {
    return { success: false, error: "No tienes acceso a esta sucursal." };
  }
  await db
    .update(horariosSucursales)
    .set({ activo: !input.activo, updatedBy: access.user.id })
    .where(eq(horariosSucursales.id, input.id));
  revalidatePath("/admin/agenda");
  return { success: true, message: input.activo ? "Horario desactivado." : "Horario reactivado." };
}

const bloqueoSchema = z.object({
  organizacionId: z.string().uuid(),
  sucursalId: z.string().uuid(),
  usuarioId: z.string().uuid().optional().or(z.literal("")),
  iniciaAt: z.string().min(1, "Indica el inicio del bloqueo."),
  terminaAt: z.string().min(1, "Indica el fin del bloqueo."),
  tipo: z.enum(BLOQUEO_TIPOS),
  motivo: z.string().trim().max(400).optional().or(z.literal("")),
});

/**
 * Crea un bloqueo de agenda (descanso, cierre, personal, mantenimiento).
 * `usuarioId` vacío = bloqueo general de la sucursal. Las horas se interpretan
 * en la zona horaria de la sucursal.
 */
export async function saveBloqueoAgenda(formData: FormData): Promise<CitaMutationResult> {
  const result = bloqueoSchema.safeParse(Object.fromEntries(formData.entries()));
  if (!result.success) return { success: false, error: result.error.issues[0]?.message ?? "Datos inválidos." };
  const input = result.data;
  const access = await checkPermission(input.organizacionId, "agenda.editar");
  if (!access) return { success: false, error: "No tienes permiso para configurar la agenda." };
  const db = getDatabase();

  try {
    const outcome = await withDbRetry(() =>
      db.transaction(async (tx): Promise<CitaMutationResult> => {
        const sucursal = await lockSucursalAgenda(tx, input.organizacionId, input.sucursalId);
      if (!sucursal) return { success: false, error: "La sucursal no existe o no pertenece a la organización." };
      if (!sucursal.activo) return { success: false, error: "La sucursal está inactiva." };
      if (!(await assertBranchScope(access, input.sucursalId, tx))) {
        return { success: false, error: "No tienes acceso a esta sucursal." };
      }
      const inicia = parseFechaHoraInput(input.iniciaAt, sucursal.zonaHoraria);
      const termina = parseFechaHoraInput(input.terminaAt, sucursal.zonaHoraria);
      if (!inicia || !termina) return { success: false, error: "Fechas de bloqueo inválidas." };
      if (inicia.getTime() >= termina.getTime()) {
        return { success: false, error: "El inicio del bloqueo debe ser anterior a su fin." };
      }
      if (input.usuarioId) {
        const asignado = await profesionalAsignadoASucursal(tx, input.organizacionId, input.sucursalId, input.usuarioId);
        if (!asignado) return { success: false, error: "El profesional no está asignado a esta sucursal." };
      }
      const [inserted] = await tx
        .insert(bloqueosAgenda)
        .values({
          organizacionId: input.organizacionId,
          sucursalId: input.sucursalId,
          usuarioId: input.usuarioId || null,
          iniciaAt: inicia,
          terminaAt: termina,
          tipo: input.tipo,
          motivo: input.motivo || null,
          createdBy: access.user.id,
        })
        .returning({ id: bloqueosAgenda.id });
      await auditEvent(tx, {
        organizacionId: input.organizacionId,
        sucursalId: input.sucursalId,
        usuarioId: access.user.id,
        accion: "agenda.bloqueo_creado",
        entidad: "bloqueos_agenda",
        entidadId: inserted.id,
        detalle: {
          usuarioId: input.usuarioId || null,
          iniciaAt: inicia.toISOString(),
          terminaAt: termina.toISOString(),
          tipo: input.tipo,
        },
      });
      return { success: true, message: "Bloqueo creado." };
    }),
    );
    if (outcome.success) revalidatePath("/admin/agenda");
    return outcome;
  } catch (error) {
    console.error("saveBloqueoAgenda", error);
    return { success: false, error: "No se pudo crear el bloqueo." };
  }
}

/** Activa/desactiva un bloqueo de agenda. */
export async function toggleBloqueoAgenda(formData: FormData): Promise<CitaMutationResult> {
  const parsed = z
    .object({ organizacionId: z.string().uuid(), id: z.string().uuid(), activo: z.coerce.boolean() })
    .safeParse(Object.fromEntries(formData.entries()));
  if (!parsed.success) return { success: false, error: "Datos inválidos." };
  const input = parsed.data;
  const access = await checkPermission(input.organizacionId, "agenda.editar");
  if (!access) return { success: false, error: "No tienes permiso para configurar la agenda." };
  const db = getDatabase();
  const [bloqueo] = await db
    .select({ sucursalId: bloqueosAgenda.sucursalId })
    .from(bloqueosAgenda)
    .where(and(eq(bloqueosAgenda.id, input.id), eq(bloqueosAgenda.organizacionId, input.organizacionId)))
    .limit(1);
  if (!bloqueo) return { success: false, error: "El bloqueo no existe." };
  if (!(await assertBranchScope(access, bloqueo.sucursalId))) {
    return { success: false, error: "No tienes acceso a esta sucursal." };
  }
  await db
    .update(bloqueosAgenda)
    .set({ activo: !input.activo, updatedBy: access.user.id })
    .where(eq(bloqueosAgenda.id, input.id));
  revalidatePath("/admin/agenda");
  return { success: true, message: input.activo ? "Bloqueo desactivado." : "Bloqueo reactivado." };
}

/**
 * Política de citas sin profesional: cuántas citas "sin asignar" pueden
 * coexistir en el mismo horario de la sucursal (1 = una a la vez).
 */
export async function updateCapacidadSinAsignar(formData: FormData): Promise<CitaMutationResult> {
  const parsed = z
    .object({
      organizacionId: z.string().uuid(),
      sucursalId: z.string().uuid(),
      capacidadSinAsignar: z.coerce.number().int().min(1).max(50),
    })
    .safeParse(Object.fromEntries(formData.entries()));
  if (!parsed.success) return { success: false, error: "Indica una capacidad entre 1 y 50." };
  const input = parsed.data;
  const access = await checkPermission(input.organizacionId, "agenda.editar");
  if (!access) return { success: false, error: "No tienes permiso para configurar la agenda." };
  if (!(await assertBranchScope(access, input.sucursalId))) {
    return { success: false, error: "No tienes acceso a esta sucursal." };
  }
  const db = getDatabase();
  await withDbRetry(() =>
    db.transaction(async (tx) => {
      await tx
        .update(sucursales)
        .set({ capacidadSinAsignar: input.capacidadSinAsignar, updatedBy: access.user.id })
      .where(and(eq(sucursales.id, input.sucursalId), eq(sucursales.organizacionId, input.organizacionId)));
    await auditEvent(tx, {
      organizacionId: input.organizacionId,
      sucursalId: input.sucursalId,
      usuarioId: access.user.id,
      accion: "agenda.capacidad_sin_asignar",
      entidad: "sucursales",
      entidadId: input.sucursalId,
      detalle: { capacidadSinAsignar: input.capacidadSinAsignar },
    });
  }),
  );
  revalidatePath("/admin/agenda");
  return { success: true, message: "Capacidad actualizada." };
}

/**
 * Portal público de reservas (/reservar/[slug]): activa/desactiva la
 * sucursal y define si las reservas web se confirman al instante o quedan
 * pendientes de confirmación por el equipo.
 */
export async function updateReservasConfig(formData: FormData): Promise<CitaMutationResult> {
  const parsed = z
    .object({
      organizacionId: z.string().uuid(),
      sucursalId: z.string().uuid(),
      reservasOnline: z.coerce.boolean(),
      reservasAutoConfirmar: z.coerce.boolean(),
      reservasCancelacionHoras: z.coerce.number().int().min(0).max(720).optional(),
      reservasAnticipacionMinutos: z.coerce.number().int().min(0).max(10080).optional(),
      reservasHorizonteDias: z.coerce.number().int().min(1).max(365).optional(),
    })
    .safeParse(Object.fromEntries(formData.entries()));
  if (!parsed.success) return { success: false, error: "Configuración inválida." };
  const input = parsed.data;
  const access = await checkPermission(input.organizacionId, "agenda.editar");
  if (!access) return { success: false, error: "No tienes permiso para configurar la agenda." };
  if (!(await assertBranchScope(access, input.sucursalId))) {
    return { success: false, error: "No tienes acceso a esta sucursal." };
  }
  if (input.reservasOnline) {
    const negado = await requiereCapacidad(input.organizacionId, "reservas_online");
    if (negado) return { success: false, error: negado };
  }
  if (input.reservasOnline && input.reservasAutoConfirmar) {
    const negado = await requiereCapacidad(input.organizacionId, "reservas_auto_confirmar");
    if (negado) return { success: false, error: negado };
  }
  const db = getDatabase();
  await withDbRetry(() =>
    db.transaction(async (tx) => {
      await tx
        .update(sucursales)
        .set({
          reservasOnline: input.reservasOnline,
        reservasAutoConfirmar: input.reservasOnline ? input.reservasAutoConfirmar : false,
        ...(input.reservasCancelacionHoras !== undefined
          ? { reservasCancelacionHoras: input.reservasCancelacionHoras }
          : {}),
        ...(input.reservasAnticipacionMinutos !== undefined
          ? { reservasAnticipacionMinutos: input.reservasAnticipacionMinutos }
          : {}),
        ...(input.reservasHorizonteDias !== undefined
          ? { reservasHorizonteDias: input.reservasHorizonteDias }
          : {}),
        updatedBy: access.user.id,
      })
      .where(and(eq(sucursales.id, input.sucursalId), eq(sucursales.organizacionId, input.organizacionId)));
    await auditEvent(tx, {
      organizacionId: input.organizacionId,
      sucursalId: input.sucursalId,
      usuarioId: access.user.id,
      accion: "agenda.reservas_config",
      entidad: "sucursales",
      entidadId: input.sucursalId,
      detalle: {
        reservasOnline: input.reservasOnline,
        reservasAutoConfirmar: input.reservasAutoConfirmar,
        reservasCancelacionHoras: input.reservasCancelacionHoras,
        reservasAnticipacionMinutos: input.reservasAnticipacionMinutos,
        reservasHorizonteDias: input.reservasHorizonteDias,
      },
    });
  }),
  );
  revalidatePath("/admin/agenda");
  return {
    success: true,
    message: input.reservasOnline
      ? "Reservas en línea activadas. Comparte el enlace con tus clientes."
      : "Reservas en línea desactivadas.",
  };
}

/**
 * Recordatorios automáticos por correo (config a nivel organización):
 * activar/desactivar y horas de anticipación (1–168). El cron
 * `/api/cron/recordatorios` respeta esta configuración.
 */
export async function updateRecordatoriosConfig(formData: FormData): Promise<CitaMutationResult> {
  const parsed = z
    .object({
      organizacionId: z.string().uuid(),
      recordatoriosActivos: z.coerce.boolean(),
      recordatoriosHorasAntes: z.coerce.number().int().min(1).max(168),
    })
    .safeParse(Object.fromEntries(formData.entries()));
  if (!parsed.success) return { success: false, error: "Indica entre 1 y 168 horas de anticipación." };
  const input = parsed.data;
  const access = await checkPermission(input.organizacionId, "agenda.editar");
  if (!access) return { success: false, error: "No tienes permiso para configurar la agenda." };
  if (input.recordatoriosActivos) {
    const negado = await requiereCapacidad(input.organizacionId, "recordatorios_email");
    if (negado) return { success: false, error: negado };
  }
  const db = getDatabase();
  await withDbRetry(() =>
    db.transaction(async (tx) => {
      await tx
        .update(organizaciones)
        .set({
        recordatoriosActivos: input.recordatoriosActivos,
        recordatoriosHorasAntes: input.recordatoriosHorasAntes,
        updatedBy: access.user.id,
      })
      .where(eq(organizaciones.id, input.organizacionId));
    await auditEvent(tx, {
      organizacionId: input.organizacionId,
      usuarioId: access.user.id,
      accion: "agenda.recordatorios_config",
      entidad: "organizaciones",
      entidadId: input.organizacionId,
      detalle: {
        recordatoriosActivos: input.recordatoriosActivos,
        recordatoriosHorasAntes: input.recordatoriosHorasAntes,
      },
    });
  }),
  );
  revalidatePath("/admin/agenda");
  return {
    success: true,
    message: input.recordatoriosActivos
      ? `Recordatorios activados: se enviarán ${input.recordatoriosHorasAntes} h antes de cada cita con correo.`
      : "Recordatorios por correo desactivados.",
  };
}

/* ------------------------------------------------------------------ */
/* Historial de la cita (panel lateral, carga perezosa)                  */
/* ------------------------------------------------------------------ */
