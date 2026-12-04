import { sql } from "drizzle-orm";
import { boolean, check, date, index, integer, numeric, pgTable, text, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { clientes, organizaciones, sucursales, usuarios } from "@/db/schema/core";
import { catMediosPago, comisiones, membresias, productos, promociones, servicios } from "@/db/schema/catalogs";
import { citas } from "./op-agenda";
import { opAuditColumns } from "./op-base";
import { cortesCaja, movimientosCaja } from "./op-caja";

export const ventas = pgTable(
  "ventas",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    sucursalId: uuid("sucursal_id").notNull().references(() => sucursales.id),
    citaId: uuid("cita_id").references(() => citas.id),
    clienteId: uuid("cliente_id").references(() => clientes.id),
    usuarioId: uuid("usuario_id").references(() => usuarios.id),
    corteId: uuid("corte_id").references(() => cortesCaja.id),
    /** Momento confirmado del cobro; null en ventas históricas aún no migradas. */
    cobradaAt: timestamp("cobrada_at", { withTimezone: true }),
    /** Folio consecutivo por sucursal asignado al confirmar el cobro; null mientras la venta está en proceso. */
    folio: integer("folio"),
    estado: varchar("estado", { length: 30 }).default("en_proceso").notNull(),
    subtotal: numeric("subtotal", { precision: 12, scale: 2 }).default("0").notNull(),
    descuento: numeric("descuento", { precision: 12, scale: 2 }).default("0").notNull(),
    // Promoción del catálogo aplicada al ticket: el descuento promocional se
    // recalcula con cada cambio de líneas y queda congelado al cobrar.
    promocionId: uuid("promocion_id").references(() => promociones.id),
    descuentoPromocion: numeric("descuento_promocion", { precision: 12, scale: 2 }).default("0").notNull(),
    // Membresía vigente del cliente aplicada a la venta (descuento guardado
    // para trazabilidad histórica del ticket).
    membresiaId: uuid("membresia_id").references(() => membresias.id),
    descuentoMembresia: numeric("descuento_membresia", { precision: 12, scale: 2 }).default("0").notNull(),
    total: numeric("total", { precision: 12, scale: 2 }).default("0").notNull(),
    propina: numeric("propina", { precision: 12, scale: 2 }).default("0").notNull(),
    idempotencyKey: text("idempotency_key"),
    notas: text("notas"),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("ventas_organizacion_idx").on(table.organizacionId),
    index("ventas_sucursal_idx").on(table.sucursalId),
    uniqueIndex("ventas_sucursal_idempotency_uq").on(table.sucursalId, table.idempotencyKey),
    index("ventas_cita_idx").on(table.citaId),
    index("ventas_corte_idx").on(table.corteId),
    index("ventas_sucursal_cobrada_idx").on(table.sucursalId, table.cobradaAt),
    uniqueIndex("ventas_sucursal_folio_uq").on(table.sucursalId, table.folio),
    index("ventas_estado_idx").on(table.estado),
    index("ventas_org_cliente_idx").on(table.organizacionId, table.clienteId),
    index("ventas_org_usuario_idx").on(table.organizacionId, table.usuarioId),
    index("ventas_promocion_idx").on(table.promocionId),
    index("ventas_membresia_idx").on(table.membresiaId),
  ],
);

// Contador del folio de venta por sucursal: una fila por sucursal. El
// incremento atómico (INSERT … ON CONFLICT DO UPDATE … RETURNING) ocurre
// dentro de la transacción del cobro, así dos cobros simultáneos nunca
// repiten número ni dejan huecos por reintentos idempotentes.
export const foliosVenta = pgTable("folios_venta", {
  sucursalId: uuid("sucursal_id").primaryKey().references(() => sucursales.id),
  ultimo: integer("ultimo").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull().$onUpdate(() => new Date()),
});

export const detalleVentasServicios = pgTable(
  "detalle_ventas_servicios",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ventaId: uuid("venta_id").notNull().references(() => ventas.id),
    servicioId: uuid("servicio_id").notNull().references(() => servicios.id),
    usuarioId: uuid("usuario_id").references(() => usuarios.id),
    // Snapshot del nombre al cobrar: el ticket histórico no depende del catálogo.
    nombre: varchar("nombre", { length: 160 }),
    precio: numeric("precio", { precision: 12, scale: 2 }).notNull(),
    cantidad: integer("cantidad").default(1).notNull(),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("detalle_ventas_servicios_venta_idx").on(table.ventaId),
    index("detalle_ventas_servicios_usuario_idx").on(table.usuarioId),
    index("detalle_ventas_servicios_servicio_idx").on(table.servicioId),
  ],
);

export const detalleVentasProductos = pgTable(
  "detalle_ventas_productos",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ventaId: uuid("venta_id").notNull().references(() => ventas.id),
    productoId: uuid("producto_id").notNull().references(() => productos.id),
    // Snapshot del nombre al cobrar: el ticket histórico no depende del catálogo.
    nombre: varchar("nombre", { length: 160 }),
    cantidad: integer("cantidad").default(1).notNull(),
    precio: numeric("precio", { precision: 12, scale: 2 }).notNull(),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("detalle_ventas_productos_venta_idx").on(table.ventaId),
    index("detalle_ventas_productos_producto_idx").on(table.productoId),
  ],
);

export const detalleVentasMediosPagos = pgTable(
  "detalle_ventas_medios_pagos",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ventaId: uuid("venta_id").notNull().references(() => ventas.id),
    medioPagoId: uuid("medio_pago_id").notNull().references(() => catMediosPago.id),
    // Monto aplicado a la venta (lo que queda en caja). En efectivo puede ser
    // menor que `recibido` cuando hubo cambio.
    monto: numeric("monto", { precision: 12, scale: 2 }).notNull(),
    // Efectivo físicamente recibido; en medios no efectivo coincide con monto.
    recibido: numeric("recibido", { precision: 12, scale: 2 }).default("0").notNull(),
    cambio: numeric("cambio", { precision: 12, scale: 2 }).default("0").notNull(),
    referencia: varchar("referencia", { length: 120 }),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("detalle_ventas_medios_pagos_venta_idx").on(table.ventaId),
    index("detalle_ventas_medios_pagos_medio_idx").on(table.medioPagoId),
  ],
);

export const ajustesPagosVenta = pgTable(
  "ajustes_pagos_venta",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    sucursalId: uuid("sucursal_id").notNull().references(() => sucursales.id),
    ventaId: uuid("venta_id").notNull().references(() => ventas.id),
    detalleVentaMedioPagoId: uuid("detalle_venta_medio_pago_id").notNull().references(() => detalleVentasMediosPagos.id),
    medioPagoOrigenId: uuid("medio_pago_origen_id").notNull().references(() => catMediosPago.id),
    medioPagoDestinoId: uuid("medio_pago_destino_id").notNull().references(() => catMediosPago.id),
    monto: numeric("monto", { precision: 12, scale: 2 }).notNull(),
    motivo: text("motivo").notNull(),
    usuarioId: uuid("usuario_id").notNull().references(() => usuarios.id),
    corteOrigenId: uuid("corte_origen_id").references(() => cortesCaja.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    createdBy: uuid("created_by"),
  },
  (table) => [
    index("ajustes_pagos_venta_organizacion_idx").on(table.organizacionId),
    index("ajustes_pagos_venta_venta_idx").on(table.ventaId),
    index("ajustes_pagos_venta_pago_idx").on(table.detalleVentaMedioPagoId),
    index("ajustes_pagos_venta_medio_origen_idx").on(table.medioPagoOrigenId),
    index("ajustes_pagos_venta_medio_destino_idx").on(table.medioPagoDestinoId),
    index("ajustes_pagos_venta_usuario_idx").on(table.usuarioId),
    check("ajustes_pagos_venta_monto_chk", sql`${table.monto} > 0`),
  ],
);

// Propinas repartidas por profesional al cobrar una venta.
export const detalleVentasPropinas = pgTable(
  "detalle_ventas_propinas",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ventaId: uuid("venta_id").notNull().references(() => ventas.id),
    usuarioId: uuid("usuario_id").notNull().references(() => usuarios.id),
    monto: numeric("monto", { precision: 12, scale: 2 }).notNull(),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("detalle_ventas_propinas_venta_idx").on(table.ventaId),
    index("detalle_ventas_propinas_usuario_idx").on(table.usuarioId),
  ],
);

/**
 * Pago de comisiones a un profesional por un periodo. Documento confirmado e
 * inmutable: las correcciones se hacen por reversión (estado `revertida` +
 * motivo) y las líneas devengadas vuelven a quedar pendientes.
 */
export const liquidacionesComisiones = pgTable(
  "liquidaciones_comisiones",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    sucursalId: uuid("sucursal_id").notNull().references(() => sucursales.id),
    /** Profesional al que se le pagan las comisiones del periodo. */
    usuarioId: uuid("usuario_id").notNull().references(() => usuarios.id),
    periodoDesde: date("periodo_desde").notNull(),
    periodoHasta: date("periodo_hasta").notNull(),
    total: numeric("total", { precision: 12, scale: 2 }).notNull(),
    medioPagoId: uuid("medio_pago_id").notNull().references(() => catMediosPago.id),
    /** Salida de efectivo del corte abierto cuando el medio es efectivo. */
    movimientoCajaId: uuid("movimiento_caja_id").references(() => movimientosCaja.id),
    notas: text("notas"),
    estado: varchar("estado", { length: 20 }).default("confirmada").notNull(),
    revertidaAt: timestamp("revertida_at", { withTimezone: true }),
    revertidaPor: uuid("revertida_por").references(() => usuarios.id),
    motivoReversion: text("motivo_reversion"),
    ...opAuditColumns,
  },
  (table) => [
    index("liquidaciones_comisiones_organizacion_idx").on(table.organizacionId),
    index("liquidaciones_comisiones_sucursal_idx").on(table.sucursalId, table.periodoHasta),
    index("liquidaciones_comisiones_usuario_idx").on(table.usuarioId),
    index("liquidaciones_comisiones_medio_pago_idx").on(table.medioPagoId),
    index("liquidaciones_comisiones_movimiento_idx").on(table.movimientoCajaId),
    check("liquidaciones_comisiones_estado_chk", sql`${table.estado} in ('confirmada','revertida')`),
    check("liquidaciones_comisiones_total_chk", sql`${table.total} > 0`),
  ],
);

// Comisiones devengadas por línea de servicio al cobrar una venta.
export const detalleVentasComisiones = pgTable(
  "detalle_ventas_comisiones",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ventaId: uuid("venta_id").notNull().references(() => ventas.id),
    detalleVentaServicioId: uuid("detalle_venta_servicio_id").notNull().references(() => detalleVentasServicios.id),
    usuarioId: uuid("usuario_id").notNull().references(() => usuarios.id),
    comisionId: uuid("comision_id").references(() => comisiones.id),
    tipo: varchar("tipo", { length: 20 }).notNull(),
    valor: numeric("valor", { precision: 12, scale: 3 }).notNull(),
    base: numeric("base", { precision: 12, scale: 2 }).notNull(),
    monto: numeric("monto", { precision: 12, scale: 2 }).notNull(),
    /** Liquidación que pagó esta línea; null = comisión pendiente de pago. */
    liquidacionId: uuid("liquidacion_id").references(() => liquidacionesComisiones.id),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("detalle_ventas_comisiones_venta_idx").on(table.ventaId),
    index("detalle_ventas_comisiones_usuario_idx").on(table.usuarioId),
    index("detalle_ventas_comisiones_linea_idx").on(table.detalleVentaServicioId),
    index("detalle_ventas_comisiones_liquidacion_idx").on(table.liquidacionId),
    index("detalle_ventas_comisiones_comision_idx").on(table.comisionId),
  ],
);

// Devoluciones/cancelaciones de ventas cobradas. Documento compensatorio: la
// venta original queda intacta (estado "cancelada") y la devolución registra
// monto, motivo y líneas devueltas; el stock de productos se revierte.
export const devoluciones = pgTable(
  "devoluciones",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    sucursalId: uuid("sucursal_id").notNull().references(() => sucursales.id),
    ventaId: uuid("venta_id").notNull().references(() => ventas.id),
    monto: numeric("monto", { precision: 12, scale: 2 }).notNull(),
    motivo: text("motivo").notNull(),
    usuarioId: uuid("usuario_id").notNull().references(() => usuarios.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    createdBy: uuid("created_by"),
  },
  (table) => [
    index("devoluciones_organizacion_idx").on(table.organizacionId),
    index("devoluciones_venta_idx").on(table.ventaId),
    index("devoluciones_sucursal_idx").on(table.sucursalId),
  ],
);

export const detalleDevoluciones = pgTable(
  "detalle_devoluciones",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    devolucionId: uuid("devolucion_id").notNull().references(() => devoluciones.id),
    tipo: varchar("tipo", { length: 20 }).notNull(),
    detalleId: uuid("detalle_id"),
    cantidad: numeric("cantidad", { precision: 12, scale: 3 }).notNull(),
    monto: numeric("monto", { precision: 12, scale: 2 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("detalle_devoluciones_devolucion_idx").on(table.devolucionId),
    check("detalle_devoluciones_tipo_chk", sql`${table.tipo} in ('servicio','producto','paquete','membresia')`),
  ],
);
