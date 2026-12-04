"use server";

import { and, asc, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDatabase } from "@/db/client";
import { withDbRetry } from "@/db/retry";
import { catMediosPago } from "@/db/schema/catalogs";
import { sucursales } from "@/db/schema/core";
import { anticipos, citas, citasHistorial, cortesCaja, movimientosCaja, ventas } from "@/db/schema/operations";
import { actionError, actionSuccess, parseWithSchema, type ActionState } from "@/lib/action-state";
import { auditEvent } from "@/lib/audit";
import { canAccessBranch, checkPermission, hasPermission } from "@/lib/auth/authorization";
import { PosOperationError, registrarClaveIdempotencia } from "@/app/admin/pos/acciones/comun";


// ── Anticipos (depósitos de cita) ────────────────────────────────────────────

export type CitaAnticipo = {
  id: string;
  monto: string;
  estado: string;
  medioNombre: string | null;
  notas: string | null;
  createdAt: Date;
};

/**
 * Datos del panel lateral de agenda: anticipos de la cita, medios de pago
 * disponibles y permisos resueltos del usuario que consulta.
 */
export async function getCitaAnticipos(
  formData: FormData,
): Promise<
  | { success: true; anticipos: CitaAnticipo[]; mediosPago: Array<{ id: string; nombre: string; categoria: string }>; puedeCobrar: boolean; puedeDevolver: boolean }
  | { success: false; error: string }
> {
  const parsed = parseWithSchema(
    z.object({ organizacionId: z.string().uuid(), citaId: z.string().uuid() }),
    Object.fromEntries(formData.entries()),
  );
  if (!parsed.success) return { success: false, error: "Datos inválidos." };
  const input = parsed.data;

  const access = await checkPermission(input.organizacionId, "agenda.ver");
  if (!access) return { success: false, error: "No tienes permiso para ver la agenda." };
  const db = getDatabase();

  const [cita] = await db
    .select({ sucursalId: citas.sucursalId })
    .from(citas)
    .where(and(eq(citas.id, input.citaId), eq(citas.organizacionId, input.organizacionId), eq(citas.activo, true)))
    .limit(1);
  if (!cita || !canAccessBranch(access, cita.sucursalId)) {
    return { success: false, error: "La cita no existe." };
  }

  const [anticipoRows, mediosPago] = await Promise.all([
    db
      .select({
        id: anticipos.id,
        monto: anticipos.monto,
        estado: anticipos.estado,
        notas: anticipos.notas,
        createdAt: anticipos.createdAt,
        medioNombre: catMediosPago.nombre,
      })
      .from(anticipos)
      .leftJoin(catMediosPago, eq(anticipos.medioPagoId, catMediosPago.id))
      .where(and(eq(anticipos.citaId, input.citaId), eq(anticipos.organizacionId, input.organizacionId), eq(anticipos.activo, true)))
      .orderBy(asc(anticipos.createdAt)),
    db
      .select({ id: catMediosPago.id, nombre: catMediosPago.nombre, categoria: catMediosPago.categoria })
      .from(catMediosPago)
      .where(and(eq(catMediosPago.organizacionId, input.organizacionId), eq(catMediosPago.activo, true)))
      .orderBy(asc(catMediosPago.nombre)),
  ]);

  return {
    success: true,
    anticipos: anticipoRows,
    mediosPago,
    puedeCobrar: hasPermission(access, "ventas.cobrar"),
    puedeDevolver: hasPermission(access, "ventas.cancelar"),
  };
}

const anticipoSchema = z.object({
  organizacionId: z.string().uuid(),
  citaId: z.string().uuid(),
  monto: z.coerce.number().positive("Indica un monto mayor a cero.").max(999_999),
  medioPagoId: z.string().uuid("Selecciona el medio de pago."),
  referencia: z.string().trim().max(120).optional().or(z.literal("")),
  notas: z.string().trim().max(500).optional().or(z.literal("")),
  idempotencia: z.string().uuid().optional().or(z.literal("")),
});

/**
 * Cobra un anticipo/depósito sobre una cita. El dinero entra al cajón del
 * corte abierto como movimiento de entrada por su medio de pago; si la
 * sucursal exige corte para cobrar y no hay, se rechaza (misma política del
 * POS). Se aplica automáticamente al cobrar la venta de la cita.
 */
export async function cobrarAnticipo(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(anticipoSchema, Object.fromEntries(formData.entries()), "Revisa los datos del anticipo.");
  if (!parsed.success) return parsed.state;
  const input = parsed.data;

  const access = await checkPermission(input.organizacionId, "ventas.cobrar");
  if (!access) return actionError("No tienes permiso para cobrar anticipos.");
  const { user } = access;
  const db = getDatabase();

  let outcome: ActionState;
  try {
    outcome = await withDbRetry(() =>
      db.transaction(async (tx): Promise<ActionState> => {
        const idem = await registrarClaveIdempotencia(tx, {
          organizacionId: input.organizacionId,
          clave: input.idempotencia || undefined,
          accion: "anticipo.cobrar",
        });
        if (idem.repetida) return actionSuccess("Anticipo registrado correctamente.");

        const [cita] = await tx
          .select()
          .from(citas)
          .where(and(eq(citas.id, input.citaId), eq(citas.organizacionId, input.organizacionId), eq(citas.activo, true)))
          .limit(1)
          .for("update");
        if (!cita) return actionError("La cita no existe.");
        if (!canAccessBranch(access, cita.sucursalId)) {
          return actionError("La cita pertenece a otra sucursal.");
        }
        if (!["pendiente", "confirmada", "en_proceso"].includes(cita.estado)) {
          return actionError(`No se puede cobrar anticipo de una cita "${cita.estado}".`);
        }
        const [ventaCobrada] = await tx
          .select({ id: ventas.id })
          .from(ventas)
          .where(and(eq(ventas.citaId, cita.id), eq(ventas.organizacionId, input.organizacionId), eq(ventas.estado, "completada"), eq(ventas.activo, true)))
          .limit(1);
        if (ventaCobrada) return actionError("La cita ya tiene una venta cobrada.");

        const [medio] = await tx
          .select()
          .from(catMediosPago)
          .where(and(eq(catMediosPago.id, input.medioPagoId), eq(catMediosPago.organizacionId, input.organizacionId), eq(catMediosPago.activo, true)))
          .limit(1);
        if (!medio) return actionError("El medio de pago no es válido.");

        const [[sucursalRow], [corteAbierto]] = await Promise.all([
          tx
            .select({ exigirCorteParaCobrar: sucursales.exigirCorteParaCobrar })
            .from(sucursales)
            .where(and(eq(sucursales.id, cita.sucursalId), eq(sucursales.organizacionId, input.organizacionId)))
            .limit(1),
          tx
            .select({ id: cortesCaja.id })
            .from(cortesCaja)
            .where(
              and(
                eq(cortesCaja.sucursalId, cita.sucursalId),
                eq(cortesCaja.organizacionId, input.organizacionId),
                eq(cortesCaja.estado, "abierto"),
                eq(cortesCaja.activo, true),
              ),
            )
            .limit(1),
        ]);
        if (sucursalRow?.exigirCorteParaCobrar && !corteAbierto) {
          return actionError("La sucursal exige un corte de caja abierto para cobrar. Abre caja primero.");
        }

        const monto = Math.round(input.monto * 100) / 100;
        const [anticipo] = await tx
          .insert(anticipos)
          .values({
            organizacionId: input.organizacionId,
            sucursalId: cita.sucursalId,
            citaId: cita.id,
            clienteId: cita.clienteId,
            monto: monto.toFixed(2),
            medioPagoId: input.medioPagoId,
            referencia: input.referencia || null,
            corteId: corteAbierto?.id ?? null,
            estado: "vigente",
            notas: input.notas || null,
            usuarioId: user.id,
            createdBy: user.id,
          })
          .returning({ id: anticipos.id });

        // El depósito entra físicamente al cajón: entrada sobre el corte
        // abierto para que el esperado del cierre lo incluya.
        if (corteAbierto) {
          await tx.insert(movimientosCaja).values({
            organizacionId: input.organizacionId,
            sucursalId: cita.sucursalId,
            corteId: corteAbierto.id,
            medioPagoId: input.medioPagoId,
            tipo: "entrada",
            monto: monto.toFixed(2),
            notas: `Anticipo de cita${input.notas ? ` — ${input.notas}` : ""}`,
            usuarioId: user.id,
            createdBy: user.id,
          });
        }

        await tx.insert(citasHistorial).values({
          citaId: cita.id,
          organizacionId: input.organizacionId,
          usuarioId: user.id,
          accion: "anticipo",
          detalle: { monto, medio: medio.nombre },
        });
        await auditEvent(tx, {
          organizacionId: input.organizacionId,
          sucursalId: cita.sucursalId,
          usuarioId: user.id,
          accion: "anticipo.cobrado",
          entidad: "anticipo",
          entidadId: anticipo.id,
          detalle: { monto, citaId: cita.id, medioPagoId: input.medioPagoId, corteId: corteAbierto?.id ?? null },
        });
        return actionSuccess("Anticipo registrado correctamente.");
      }),
    );
  } catch (error) {
    if (error instanceof PosOperationError) return actionError(error.message);
    console.error("cobrarAnticipo", error);
    return actionError("No se pudo registrar el anticipo. Intenta de nuevo.");
  }

  if (outcome.success) {
    revalidatePath("/admin/agenda");
    revalidatePath("/admin/caja");
    revalidatePath("/admin/pos");
  }
  return outcome;
}

const devolverAnticipoSchema = z.object({
  organizacionId: z.string().uuid(),
  anticipoId: z.string().uuid(),
  motivo: z.string().trim().min(3, "Indica el motivo de la devolución.").max(500),
});

/**
 * Devuelve un anticipo vigente (la cita no se concretó o se cobró de más).
 * Si hay un corte abierto registra el retiro del cajón por el mismo medio
 * con el que se cobró el depósito.
 */
export async function devolverAnticipo(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(devolverAnticipoSchema, Object.fromEntries(formData.entries()), "Revisa los datos.");
  if (!parsed.success) return parsed.state;
  const input = parsed.data;

  const access = await checkPermission(input.organizacionId, "ventas.cancelar");
  if (!access) return actionError("No tienes permiso para devolver anticipos.");
  const { user } = access;
  const db = getDatabase();

  let outcome: ActionState;
  try {
    outcome = await withDbRetry(() =>
      db.transaction(async (tx): Promise<ActionState> => {
        const [anticipo] = await tx
          .select()
          .from(anticipos)
          .where(and(eq(anticipos.id, input.anticipoId), eq(anticipos.organizacionId, input.organizacionId), eq(anticipos.activo, true)))
          .limit(1)
          .for("update");
        if (!anticipo) return actionError("El anticipo no existe.");
        if (!canAccessBranch(access, anticipo.sucursalId)) {
          return actionError("El anticipo pertenece a otra sucursal.");
        }
        if (anticipo.estado !== "vigente") {
          return actionError(
            anticipo.estado === "aplicado"
              ? "El anticipo ya se aplicó a una venta; cancela la venta para liberarlo."
              : "El anticipo ya fue devuelto.",
          );
        }

        const [corteAbierto] = await tx
          .select({ id: cortesCaja.id })
          .from(cortesCaja)
          .where(
            and(
              eq(cortesCaja.sucursalId, anticipo.sucursalId),
              eq(cortesCaja.organizacionId, input.organizacionId),
              eq(cortesCaja.estado, "abierto"),
              eq(cortesCaja.activo, true),
            ),
          )
          .limit(1);
        if (corteAbierto) {
          await tx.insert(movimientosCaja).values({
            organizacionId: input.organizacionId,
            sucursalId: anticipo.sucursalId,
            corteId: corteAbierto.id,
            medioPagoId: anticipo.medioPagoId,
            tipo: "retiro",
            monto: anticipo.monto,
            notas: `Devolución de anticipo — ${input.motivo}`,
            usuarioId: user.id,
            createdBy: user.id,
          });
        }

        await tx
          .update(anticipos)
          .set({ estado: "devuelto", notas: input.motivo, updatedBy: user.id })
          .where(eq(anticipos.id, anticipo.id));

        await tx.insert(citasHistorial).values({
          citaId: anticipo.citaId,
          organizacionId: input.organizacionId,
          usuarioId: user.id,
          accion: "anticipo_devuelto",
          detalle: { monto: Number(anticipo.monto), motivo: input.motivo },
        });
        await auditEvent(tx, {
          organizacionId: input.organizacionId,
          sucursalId: anticipo.sucursalId,
          usuarioId: user.id,
          accion: "anticipo.devuelto",
          entidad: "anticipo",
          entidadId: anticipo.id,
          detalle: { monto: Number(anticipo.monto), motivo: input.motivo, citaId: anticipo.citaId },
        });
        return actionSuccess("Anticipo devuelto correctamente.");
      }),
    );
  } catch (error) {
    if (error instanceof PosOperationError) return actionError(error.message);
    console.error("devolverAnticipo", error);
    return actionError("No se pudo devolver el anticipo. Intenta de nuevo.");
  }

  if (outcome.success) {
    revalidatePath("/admin/agenda");
    revalidatePath("/admin/caja");
    revalidatePath("/admin/pos");
  }
  return outcome;
}

