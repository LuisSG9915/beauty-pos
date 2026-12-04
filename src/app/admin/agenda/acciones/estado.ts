"use server";

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDatabase } from "@/db/client";
import { withDbRetry } from "@/db/retry";
import { citas } from "@/db/schema/operations";
import { assertBranchScope, checkPermission } from "@/lib/auth/authorization";
import { canTransitionEstado } from "@/modules/agenda";
import { ESTADO_BD_LABEL } from "@/modules/agenda/estados";
import { CITA_STALE_MESSAGE, getCita, lockSucursalAgenda, recursosDeCita, registrarHistorialCita, validarDisponibilidadCita, versionCoincide, violacionesAError } from "@/modules/agenda/service";
import { parseFechaHoraInput } from "@/modules/agenda/timezone";
import { emitirTokenGestion } from "@/modules/reservas/gestion";
import { enviarAvisoDiferido } from "@/lib/email/aviso-email";
import { encolarAvisoCita } from "@/modules/notificaciones/service";
import { TIPO_CAMBIO, TIPO_CANCELACION, TIPO_CONFIRMACION, type TipoNotificacion } from "@/modules/notificaciones/rules";
import { CITA_ESTADOS, sugerenciasEnConflicto } from "@/app/admin/agenda/acciones/comun";
import type { CitaMutationResult } from "@/app/admin/agenda/acciones/tipos";

const estadoSchema = z.object({
  organizacionId: z.string().uuid(),
  citaId: z.string().uuid(),
  estado: z.enum(CITA_ESTADOS),
  // Opcional: al reagendar (estado=pendiente) permite indicar la nueva fecha/hora.
  fechaHora: z.string().optional().or(z.literal("")),
  version: z.coerce.number().int().min(1).optional(),
});

export async function updateCitaEstado(formData: FormData): Promise<CitaMutationResult> {
  const result = estadoSchema.safeParse(Object.fromEntries(formData.entries()));
  if (!result.success) return { success: false, error: "Datos inválidos para cambiar el estado." };
  const input = result.data;
  const access = await checkPermission(input.organizacionId, "agenda.editar");
  if (!access) return { success: false, error: "No tienes permiso para editar la agenda." };
  const { user } = access;
  const db = getDatabase();

  try {
    const outcome = await withDbRetry(() =>
      db.transaction(async (tx): Promise<CitaMutationResult> => {
      const referencia = await getCita(tx, input.organizacionId, input.citaId);
      if (!referencia || !referencia.activo) return { success: false, error: "La cita no existe." };
      if (!(await assertBranchScope(access, referencia.sucursalId, tx))) {
        return { success: false, error: "La cita pertenece a una sucursal sin acceso." };
      }
      const sucursal = await lockSucursalAgenda(tx, input.organizacionId, referencia.sucursalId);
      if (!sucursal) return { success: false, error: "La sucursal ya no existe." };
      // Relectura bajo el lock de sucursal para validar el estado más reciente.
      const cita = await getCita(tx, input.organizacionId, input.citaId);
      if (!cita || !cita.activo) return { success: false, error: "La cita no existe." };

      if (!versionCoincide(cita, input.version)) {
        return { success: false, error: CITA_STALE_MESSAGE };
      }
      if (cita.estado === input.estado) return { success: true, message: "La cita ya está en ese estado." };
      if (!canTransitionEstado(cita.estado, input.estado)) {
        return {
          success: false,
          error: `No se puede pasar de "${ESTADO_BD_LABEL[cita.estado] ?? cita.estado}" a "${ESTADO_BD_LABEL[input.estado] ?? input.estado}".`,
        };
      }

      let fechaHora = cita.fechaHora;
      // Reagendar = mover a la nueva fecha/hora (si se indica) y volver a pendiente.
      if (input.estado === "pendiente" && input.fechaHora) {
        const parsed = parseFechaHoraInput(input.fechaHora, sucursal.zonaHoraria);
        if (!parsed) return { success: false, error: "Fecha y hora inválidas." };
        fechaHora = parsed;
      }
      if (input.estado === "pendiente") {
        // La cita conserva sus recursos asignados al reagendar.
        const recursoIds = await recursosDeCita(tx, cita.id);
        const disponibilidad = await validarDisponibilidadCita(tx, {
          organizacionId: input.organizacionId,
          sucursalId: cita.sucursalId,
          usuarioId: cita.usuarioId,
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
            usuarioId: cita.usuarioId,
            fechaHora,
            duracionMinutos: cita.duracionMinutos,
            zonaHoraria: sucursal.zonaHoraria,
            capacidadSinAsignar: sucursal.capacidadSinAsignar,
            ignoreCitaId: cita.id,
            recursoIds,
          });
          return { success: false, error: violacionesAError(disponibilidad), sugerencias };
        }
      }

      await tx
        .update(citas)
        .set({ estado: input.estado, fechaHora, version: cita.version + 1, updatedBy: user.id })
        .where(eq(citas.id, cita.id));
      await registrarHistorialCita(tx, {
        citaId: cita.id,
        organizacionId: input.organizacionId,
        usuarioId: user.id,
        accion: "estado",
        detalle: {
          de: cita.estado,
          a: input.estado,
          ...(fechaHora.getTime() !== cita.fechaHora.getTime()
            ? { fechaHora: fechaHora.toISOString(), fechaHoraPrevia: cita.fechaHora.toISOString() }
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

      if (input.estado === "cancelada") {
        avisoDiferido = { organizacionId: input.organizacionId, citaId: cita.id, tipo: TIPO_CANCELACION };
      } else if (input.estado === "confirmada") {
        // Citas sin token (legadas o internas) reciben su enlace de
        // autogestión en el correo de confirmación.
        const gestion = await emitirTokenGestion(tx, {
          organizacionId: input.organizacionId,
          citaId: cita.id,
        });
        avisoDiferido = {
          organizacionId: input.organizacionId,
          citaId: cita.id,
          tipo: TIPO_CONFIRMACION,
          gestionUrl: gestion?.url ?? null,
        };
      } else if (input.estado === "pendiente" && fechaHora.getTime() !== cita.fechaHora.getTime()) {
        avisoDiferido = {
          organizacionId: input.organizacionId,
          citaId: cita.id,
          tipo: TIPO_CAMBIO,
          fechaHoraPrevia: cita.fechaHora,
        };
      }
      return { success: true, message: "Estado actualizado.", avisoDiferido };
    }),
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
    console.error("updateCitaEstado", error);
    return { success: false, error: "No se pudo actualizar el estado." };
  }
}
