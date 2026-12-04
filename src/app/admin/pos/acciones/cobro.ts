"use server";

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { getDatabase } from "@/db/client";
import { withDbRetry } from "@/db/retry";
import { catMediosPago } from "@/db/schema/catalogs";
import { sucursales } from "@/db/schema/core";
import { ajustesPagosVenta, anticipos, clavesIdempotencia, cortesCaja, detalleVentasMediosPagos, detalleVentasMembresias, detalleVentasPaquetes, detalleVentasProductos, detalleVentasServicios, ventas } from "@/db/schema/operations";
import { actionError, actionSuccess, parseWithSchema, type ActionState } from "@/lib/action-state";
import { auditEvent } from "@/lib/audit";
import { canAccessBranch, checkPermission } from "@/lib/auth/authorization";
import { contextoSuscripcion, tieneCapacidad } from "@/modules/billing/queries";
import { anticiposAplicables } from "@/modules/pos/anticipos";
import { resolverCobroPagos } from "@/modules/pos/pagos";
import { ejecutarVentaTransaccional } from "@/modules/pos/service";
import { PosOperationError, lockVentaEditable, recalcularVenta, registrarClaveIdempotencia } from "@/app/admin/pos/acciones/comun";

const pagoSchema = z.object({
  medioPagoId: z.string().uuid(),
  monto: z.coerce.number().positive("Monto inválido.").max(9_999_999),
  referencia: z.string().trim().max(120).optional().or(z.literal("")),
});

const cobroSchema = z.object({
  organizacionId: z.string().uuid(),
  ventaId: z.string().uuid(),
  pagos: z.string().min(2).max(4000),
  propina: z.coerce.number().min(0).max(9_999_999).default(0),
  // Clave generada por el formulario de cobro; un reenvío con la misma clave
  // devuelve el resultado original sin duplicar pagos ni movimientos.
  idempotencia: z.string().uuid().optional().or(z.literal("")),
  idempotencyKey: z.string().uuid().optional().or(z.literal("")),
  modo: z.enum(["inline"]).optional().or(z.literal("")),
  returnTo: z.string().trim().max(500).optional().or(z.literal("")),
});

export type CobroActionState = ActionState<{ ventaId: string }>;

export async function cobrarVenta(_previousState: CobroActionState, formData: FormData): Promise<CobroActionState> {
  const parsed = parseWithSchema(cobroSchema, Object.fromEntries(formData.entries()), "Revisa los datos del cobro.");
  if (!parsed.success) return parsed.state;
  const input = parsed.data;

  // La lista puede ir vacía cuando un anticipo vigente cubre todo el total;
  // dentro de la transacción se exige al menos un pago si queda saldo.
  const pagosRaw = z.array(pagoSchema).min(0).max(8).safeParse(JSON.parse(input.pagos));
  if (!pagosRaw.success) {
    return actionError("Lista de pagos inválida.", { fieldErrors: { pagos: ["Revisa los pagos capturados."] } });
  }
  const pagosInput = pagosRaw.data;

  const access = await checkPermission(input.organizacionId, "ventas.cobrar");
  if (!access) return actionError("No tienes permiso para cobrar ventas.");
  const { user } = access;
  const db = getDatabase();

  let outcome: CobroActionState;
  let ventaSucursalId: string | undefined;
  try {
    outcome = await withDbRetry(() =>
      db.transaction(async (tx): Promise<CobroActionState> => {
      // Idempotencia: una repetición del mismo request devuelve el resultado
      // del primer cobro en lugar de insertar pagos/movimientos duplicados.
      const idem = await registrarClaveIdempotencia(tx, {
        organizacionId: input.organizacionId,
        clave: input.idempotencia || undefined,
        accion: "venta.cobrar",
      });
      if (idem.repetida) {
        const ventaIdRepetida = typeof idem.resultado?.ventaId === "string" ? idem.resultado.ventaId : input.ventaId;
        const [ventaRow] = await tx
          .select({ sucursalId: ventas.sucursalId })
          .from(ventas)
          .where(eq(ventas.id, ventaIdRepetida))
          .limit(1);
        ventaSucursalId = ventaRow?.sucursalId;
        return actionSuccess("Venta cobrada correctamente.", { ventaId: ventaIdRepetida });
      }

      const venta = await lockVentaEditable(tx, input.organizacionId, input.ventaId);
      if (!venta) return actionError("Venta no encontrada o ya cerrada.");
      ventaSucursalId = venta.sucursalId;
      if (!venta) return actionError("Venta no encontrada o ya cerrada.");
      if (!canAccessBranch(access, venta.sucursalId)) {
        return actionError("La venta pertenece a otra sucursal.");
      }

      const medioIds = [...new Set(pagosInput.map((p) => p.medioPagoId))];
      const medios = await tx
        .select()
        .from(catMediosPago)
        .where(and(inArray(catMediosPago.id, medioIds), eq(catMediosPago.organizacionId, input.organizacionId), eq(catMediosPago.activo, true)));
      const mediosPorId = new Map(medios.map((m) => [m.id, m]));

      // `total` puede quedar en $0 cuando todas las líneas están cubiertas
      // por sesiones de paquete; el cobro sigue siendo válido sin pagos.
      const { subtotal, total, lineasActivas } = await recalcularVenta(tx, venta.id, user.id);
      if (lineasActivas === 0) return actionError("Agrega al menos un servicio o producto antes de cobrar.");

      // Las líneas de paquete/membresía requieren cliente: el saldo o la
      // vigencia se crean a su nombre.
      const lineasPaquetes = await tx
        .select({ id: detalleVentasPaquetes.id, paqueteId: detalleVentasPaquetes.paqueteId, cantidad: detalleVentasPaquetes.cantidad, nombre: detalleVentasPaquetes.nombre })
        .from(detalleVentasPaquetes)
        .where(and(eq(detalleVentasPaquetes.ventaId, venta.id), eq(detalleVentasPaquetes.activo, true)));
      if (lineasPaquetes.length > 0 && !venta.clienteId) {
        return actionError("Asigna un cliente a la venta: el paquete genera saldo a su nombre.");
      }
      const lineasMembresias = await tx
        .select({ id: detalleVentasMembresias.id, membresiaId: detalleVentasMembresias.membresiaId, cantidad: detalleVentasMembresias.cantidad, nombre: detalleVentasMembresias.nombre })
        .from(detalleVentasMembresias)
        .where(and(eq(detalleVentasMembresias.ventaId, venta.id), eq(detalleVentasMembresias.activo, true)));
      if (lineasMembresias.length > 0 && !venta.clienteId) {
        return actionError("Asigna un cliente a la venta: la membresía queda registrada a su nombre.");
      }

      // Última verificación de entitlements dentro del lock: un ticket
      // compuesto antes de un cambio de plan no puede cobrar lo que el plan
      // ya no incluye. El canje de sesiones/vigencias ya pagadas sí se honra.
      const suscripcion = await contextoSuscripcion(input.organizacionId, tx);
      if (lineasPaquetes.length > 0 && !tieneCapacidad(suscripcion, "paquetes")) {
        return actionError("El ticket vende un paquete y tu plan actual no los incluye. Quita la línea o cambia de plan.");
      }
      if (lineasMembresias.length > 0 && !tieneCapacidad(suscripcion, "membresias")) {
        return actionError("El ticket vende una membresía y tu plan actual no las incluye. Quita la línea o cambia de plan.");
      }
      if (venta.promocionId && !tieneCapacidad(suscripcion, "promociones")) {
        return actionError("El ticket tiene una promoción aplicada y tu plan actual no las incluye. Quita la promoción o cambia de plan.");
      }

      // Política de sucursal: si exige corte abierto para cobrar, el cobro se
      // rechaza antes de registrar cualquier pago (la tx no escribe nada).
      const [[sucursalRow], [corteAbierto]] = await Promise.all([
        tx
          .select({ exigirCorteParaCobrar: sucursales.exigirCorteParaCobrar, zonaHoraria: sucursales.zonaHoraria })
          .from(sucursales)
          .where(and(eq(sucursales.id, venta.sucursalId), eq(sucursales.organizacionId, input.organizacionId)))
          .limit(1),
        tx
          .select({ id: cortesCaja.id })
          .from(cortesCaja)
          .where(
            and(
              eq(cortesCaja.sucursalId, venta.sucursalId),
              eq(cortesCaja.organizacionId, input.organizacionId),
              eq(cortesCaja.estado, "abierto"),
              eq(cortesCaja.activo, true),
            ),
          )
          .limit(1),
      ]);
      if (sucursalRow?.exigirCorteParaCobrar && !corteAbierto) {
        return actionError("La sucursal exige un corte de caja abierto para cobrar. Abre caja primero.", {
          fieldErrors: { pagos: ["No hay corte abierto en esta sucursal."] },
        });
      }

      // Anticipos vigentes de la cita: se aplican completos contra el total
      // (la propina siempre se cobra aparte). Un anticipo que no cabe entero
      // queda vigente para devolución manual desde la cita.
      let anticipoAplicado = 0;
      const anticiposAplicados: string[] = [];
      if (venta.citaId) {
        const vigentes = await tx
          .select({ id: anticipos.id, monto: anticipos.monto })
          .from(anticipos)
          .where(
            and(
              eq(anticipos.citaId, venta.citaId),
              eq(anticipos.organizacionId, input.organizacionId),
              eq(anticipos.estado, "vigente"),
              eq(anticipos.activo, true),
            ),
          )
          .orderBy(asc(anticipos.createdAt))
          .for("update");
        const { aplicados, suma } = anticiposAplicables(vigentes, total);
        anticipoAplicado = suma;
        for (const ant of aplicados) anticiposAplicados.push(ant.id);
      }

      const propina = Math.round(input.propina * 100) / 100;
      const aCubrir = Math.max(Math.round((total + propina - anticipoAplicado) * 100) / 100, 0);
      const cobro = resolverCobroPagos({ pagos: pagosInput, aCubrir, mediosPorId });
      if (!cobro.ok) {
        return actionError(cobro.error, { fieldErrors: { pagos: [cobro.detalle ?? cobro.error] } });
      }

      const [lineasProductos, lineasServicio] = await Promise.all([
        tx
          .select({
            id: detalleVentasProductos.id,
            productoId: detalleVentasProductos.productoId,
            precio: detalleVentasProductos.precio,
            cantidad: detalleVentasProductos.cantidad,
          })
          .from(detalleVentasProductos)
          .where(and(eq(detalleVentasProductos.ventaId, venta.id), eq(detalleVentasProductos.activo, true))),
        tx
          .select({
            id: detalleVentasServicios.id,
            servicioId: detalleVentasServicios.servicioId,
            usuarioId: detalleVentasServicios.usuarioId,
            precio: detalleVentasServicios.precio,
            cantidad: detalleVentasServicios.cantidad,
          })
          .from(detalleVentasServicios)
          .where(and(eq(detalleVentasServicios.ventaId, venta.id), eq(detalleVentasServicios.activo, true))),
      ]);

      const resultadoVenta = await ejecutarVentaTransaccional(tx, {
        organizacionId: input.organizacionId,
        sucursalId: venta.sucursalId,
        ventaId: venta.id,
        corteId: corteAbierto?.id ?? null,
        idempotencyKey: input.idempotencyKey || input.idempotencia || undefined,
        subtotal,
        total,
        propina,
        pagos: cobro.lineas.map((linea) => ({
          medioPagoId: linea.medioPagoId,
          monto: linea.aplicado,
          recibido: linea.recibido,
          cambio: linea.cambio,
          referencia: linea.referencia,
        })),
        anticiposAplicados,
        paquetes: lineasPaquetes.map((l) => ({ paqueteId: l.paqueteId, cantidad: l.cantidad })),
        membresias: lineasMembresias.map((l) => ({ membresiaId: l.membresiaId, cantidad: l.cantidad })),
        zonaHoraria: sucursalRow?.zonaHoraria ?? undefined,
        servicios: lineasServicio.map((l) => ({
          id: l.id,
          servicioId: l.servicioId,
          usuarioId: l.usuarioId,
          precio: Number(l.precio),
          cantidad: l.cantidad,
        })),
        productos: lineasProductos.map((l) => ({
          id: l.id,
          productoId: l.productoId,
          precio: Number(l.precio),
          cantidad: l.cantidad,
        })),
        citaId: venta.citaId,
        clienteId: venta.clienteId,
        usuarioId: venta.usuarioId,
        userId: user.id,
      });

      if (resultadoVenta.yaProcesada) {
        return actionSuccess("Venta cobrada correctamente.", { ventaId: resultadoVenta.ventaId });
      }
      await auditEvent(tx, {
        organizacionId: input.organizacionId,
        sucursalId: venta.sucursalId,
        usuarioId: user.id,
        accion: "venta.cobrada",
        entidad: "venta",
        entidadId: venta.id,
        detalle: {
          total,
          subtotal,
          propina,
          cambio: cobro.cambioTotal,
          anticipo: anticipoAplicado,
          medios: pagosInput.map((p) => p.medioPagoId).length,
          paquetes: lineasPaquetes.length,
          membresias: lineasMembresias.length,
          citaId: venta.citaId,
        },
      });
      if (idem.claveId) {
        await tx
          .update(clavesIdempotencia)
          .set({ resultado: { ventaId: venta.id } })
          .where(eq(clavesIdempotencia.id, idem.claveId));
      }
      return actionSuccess("Venta cobrada correctamente.", { ventaId: venta.id });
      }),
    );
  } catch (error) {
    if (error instanceof PosOperationError) return actionError(error.message);
    console.error("cobrarVenta", error);
    return actionError("No se pudo cobrar la venta. Intenta de nuevo.");
  }

  if (outcome.success) {
    revalidatePath("/admin/agenda");
    revalidatePath("/admin/pos");
    revalidatePath("/admin/inventario");
    if (input.modo === "inline") {
      return outcome;
    }
    // Tras cobrar, ir a la página de confirmación (tipo Northud) en lugar de
    // volver directamente al punto de venta. Desde ahí el usuario puede enviar
    // el ticket por WhatsApp, imprimir, copiar el enlace, ver la venta o abrir
    // una nueva venta. Si no se pudo resolver la sucursal, ir al POS general.
    if (ventaSucursalId) {
      redirect(`/admin/pos/cobrado/${input.ventaId}?organizationId=${input.organizacionId}&sucursalId=${ventaSucursalId}`);
    }
    redirect(`/admin/pos?organizationId=${input.organizacionId}`);
  }
  return outcome;
}

const ajusteMedioPagoSchema = z.object({
  organizacionId: z.string().uuid(),
  ventaId: z.string().uuid(),
  pagoId: z.string().uuid(),
  medioPagoId: z.string().uuid(),
  monto: z.coerce.number().positive().max(9_999_999),
  motivo: z.string().trim().min(3, "Indica el motivo de la corrección.").max(500),
});

/** Reclasifica un pago sin editar el registro original ni alterar un corte cerrado. */
export async function ajustarMedioPagoVenta(_previousState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = parseWithSchema(ajusteMedioPagoSchema, Object.fromEntries(formData.entries()), "Revisa la corrección del medio de pago.");
  if (!parsed.success) return parsed.state;
  const input = parsed.data;

  // `ventas.ajustar_pago` es el permiso explícito. El fallback temporal permite
  // operar organizaciones creadas antes de que se agregara el permiso; `access:seed`
  // sincroniza la relación para dejar solo el permiso específico.
  let access = await checkPermission(input.organizacionId, "ventas.ajustar_pago");
  if (!access) access = await checkPermission(input.organizacionId, "ventas.cancelar");
  if (!access) return actionError("No tienes permiso para corregir medios de pago.");
  const { user } = access;
  const db = getDatabase();

  let outcome: ActionState;
  try {
    outcome = await withDbRetry(() =>
      db.transaction(async (tx): Promise<ActionState> => {
        const [venta] = await tx
          .select({ id: ventas.id, sucursalId: ventas.sucursalId, estado: ventas.estado, corteId: ventas.corteId })
          .from(ventas)
          .where(and(eq(ventas.id, input.ventaId), eq(ventas.organizacionId, input.organizacionId), eq(ventas.activo, true)))
          .limit(1)
          .for("update");
        if (!venta) return actionError("La venta no existe.");
        if (venta.estado !== "completada") return actionError("Solo se pueden corregir pagos de ventas cobradas.");
        if (!canAccessBranch(access, venta.sucursalId)) return actionError("La venta pertenece a otra sucursal.");

        const [pago] = await tx
          .select({ id: detalleVentasMediosPagos.id, medioPagoId: detalleVentasMediosPagos.medioPagoId, monto: detalleVentasMediosPagos.monto })
          .from(detalleVentasMediosPagos)
          .where(and(eq(detalleVentasMediosPagos.id, input.pagoId), eq(detalleVentasMediosPagos.ventaId, venta.id), eq(detalleVentasMediosPagos.activo, true)))
          .limit(1)
          .for("update");
        if (!pago) return actionError("El pago no existe o ya no está activo.");
        if (pago.medioPagoId === input.medioPagoId) return actionError("Selecciona un medio de pago diferente.");

        const [medioDestino] = await tx
          .select({ id: catMediosPago.id })
          .from(catMediosPago)
          .where(and(eq(catMediosPago.id, input.medioPagoId), eq(catMediosPago.organizacionId, input.organizacionId), eq(catMediosPago.activo, true)))
          .limit(1);
        if (!medioDestino) return actionError("El medio de pago destino no es válido.");

        const [ajustesPrevios] = await tx
          .select({ total: sql<string>`coalesce(sum(${ajustesPagosVenta.monto}), 0)` })
          .from(ajustesPagosVenta)
          .where(and(eq(ajustesPagosVenta.detalleVentaMedioPagoId, pago.id), eq(ajustesPagosVenta.ventaId, venta.id)));
        const restante = Math.round((Number(pago.monto) - Number(ajustesPrevios?.total ?? 0)) * 100) / 100;
        if (input.monto > restante + 0.005) {
          return actionError(`Solo quedan ${Math.max(restante, 0).toFixed(2)} por reclasificar en este pago.`);
        }

        await tx.insert(ajustesPagosVenta).values({
          organizacionId: input.organizacionId,
          sucursalId: venta.sucursalId,
          ventaId: venta.id,
          detalleVentaMedioPagoId: pago.id,
          medioPagoOrigenId: pago.medioPagoId,
          medioPagoDestinoId: input.medioPagoId,
          monto: input.monto.toFixed(2),
          motivo: input.motivo,
          usuarioId: user.id,
          corteOrigenId: venta.corteId,
          createdBy: user.id,
        });
        await auditEvent(tx, {
          organizacionId: input.organizacionId,
          sucursalId: venta.sucursalId,
          usuarioId: user.id,
          accion: "venta.medio_pago_ajustado",
          entidad: "venta",
          entidadId: venta.id,
          detalle: { pagoId: pago.id, medioPagoOrigenId: pago.medioPagoId, medioPagoDestinoId: input.medioPagoId, monto: input.monto, motivo: input.motivo, corteOrigenId: venta.corteId },
        });
        return actionSuccess("Corrección de medio de pago registrada.", { ventaId: venta.id });
      }),
    );
  } catch (error) {
    console.error("ajustarMedioPagoVenta", error);
    return actionError("No se pudo corregir el medio de pago. Intenta de nuevo.");
  }

  if (outcome.success) {
    revalidatePath("/admin/pos");
    revalidatePath("/admin/ventas");
    revalidatePath("/admin/reportes");
  }
  return outcome;
}


export const registrarVentaAction = cobrarVenta;
