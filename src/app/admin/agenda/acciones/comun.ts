import { eq } from "drizzle-orm";
import { citaRecursos, detalleCitasServicios } from "@/db/schema/operations";
import { sugerirHorariosLibres, type AgendaDb } from "@/modules/agenda";
import { getOcupacionAgenda } from "@/modules/agenda/service";

export const CITA_ESTADOS = ["pendiente", "confirmada", "en_proceso", "completada", "cancelada", "no_asistio"] as const;

/** Días calendario que explora la búsqueda de sugerencias tras un conflicto. */
export const SUGERENCIA_DIAS = 4;

/**
 * Tras un conflicto de disponibilidad, busca los próximos horarios libres
 * (misma duración y profesional) y los devuelve como ISO 8601 para la UI.
 */
export async function sugerenciasEnConflicto(
  tx: AgendaDb,
  params: {
    organizacionId: string;
    sucursalId: string;
    usuarioId: string | null;
    fechaHora: Date;
    duracionMinutos: number;
    zonaHoraria: string;
    capacidadSinAsignar: number;
    ignoreCitaId?: string | null;
    recursoIds?: readonly string[];
  },
): Promise<string[]> {
  const ocupacion = await getOcupacionAgenda(tx, {
    organizacionId: params.organizacionId,
    sucursalId: params.sucursalId,
    desde: params.fechaHora,
    hasta: new Date(params.fechaHora.getTime() + SUGERENCIA_DIAS * 24 * 60 * 60 * 1000),
  });
  return sugerirHorariosLibres({
    desde: params.fechaHora,
    duracionMinutos: params.duracionMinutos,
    usuarioId: params.usuarioId,
    recursoIds: params.recursoIds,
    ocupacion,
    zonaHoraria: params.zonaHoraria,
    capacidadSinAsignar: params.capacidadSinAsignar,
    ignoreCitaId: params.ignoreCitaId,
  }).map((inicio) => inicio.toISOString());
}

/** Upsert de asignaciones cita↔recurso (mismo patrón que servicios). */
export async function syncRecursosCita(
  tx: AgendaDb,
  params: { citaId: string; organizacionId: string; recursoIds: string[]; userId: string },
) {
  const existentes = await tx
    .select({ id: citaRecursos.id, recursoId: citaRecursos.recursoId })
    .from(citaRecursos)
    .where(eq(citaRecursos.citaId, params.citaId));
  const porRecurso = new Map(existentes.map((e) => [e.recursoId, e.id]));
  for (const recursoId of params.recursoIds) {
    const existenteId = porRecurso.get(recursoId);
    if (existenteId) {
      await tx
        .update(citaRecursos)
        .set({ activo: true, updatedBy: params.userId })
        .where(eq(citaRecursos.id, existenteId));
      porRecurso.delete(recursoId);
    } else {
      await tx.insert(citaRecursos).values({
        citaId: params.citaId,
        recursoId,
        organizacionId: params.organizacionId,
        createdBy: params.userId,
      });
    }
  }
  for (const detalleId of porRecurso.values()) {
    await tx
      .update(citaRecursos)
      .set({ activo: false, updatedBy: params.userId })
      .where(eq(citaRecursos.id, detalleId));
  }
}

/** Inserta/reactiva/desactiva renglones de detalle_citas_servicios sin duplicar. */
export async function syncServiciosCita(
  tx: AgendaDb,
  citaId: string,
  serviciosElegidos: Array<{ id: string; precio: string }>,
  userId: string,
) {
  const existentes = await tx
    .select({ id: detalleCitasServicios.id, servicioId: detalleCitasServicios.servicioId })
    .from(detalleCitasServicios)
    .where(eq(detalleCitasServicios.citaId, citaId));
  const porServicio = new Map(existentes.map((e) => [e.servicioId, e.id]));

  for (const servicio of serviciosElegidos) {
    const existenteId = porServicio.get(servicio.id);
    if (existenteId) {
      await tx
        .update(detalleCitasServicios)
        .set({ activo: true, precio: servicio.precio, updatedBy: userId })
        .where(eq(detalleCitasServicios.id, existenteId));
      porServicio.delete(servicio.id);
    } else {
      await tx.insert(detalleCitasServicios).values({ citaId, servicioId: servicio.id, precio: servicio.precio, createdBy: userId });
    }
  }
  for (const detalleId of porServicio.values()) {
    await tx.update(detalleCitasServicios).set({ activo: false, updatedBy: userId }).where(eq(detalleCitasServicios.id, detalleId));
  }
}
