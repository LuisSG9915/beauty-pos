import type { TipoNotificacion } from "@/modules/notificaciones/rules";

export type CitaActionState = {
  error?: string;
  success?: boolean;
  message?: string;
  fieldErrors?: Record<string, string>;
  citaId?: string;
  /** ISO 8601: próximos horarios libres cuando hubo conflicto de disponibilidad. */
  sugerencias?: string[];
  avisoDiferido?: {
    organizacionId: string;
    citaId: string;
    tipo: TipoNotificacion;
    fechaHoraPrevia?: Date;
    gestionUrl?: string | null;
  } | null;
};

export type CitaMutationResult = {
  success: boolean;
  message?: string;
  error?: string;
  sugerencias?: string[];
  avisoDiferido?: {
    organizacionId: string;
    citaId: string;
    tipo: TipoNotificacion;
    fechaHoraPrevia?: Date;
    gestionUrl?: string | null;
  } | null;
};

export interface CitaHistorialEvento {
  id: string;
  accion: string;
  detalle: Record<string, unknown> | null;
  createdAt: string;
  usuarioNombre: string | null;
}
