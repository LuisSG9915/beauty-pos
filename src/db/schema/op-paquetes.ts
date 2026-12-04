import { sql } from "drizzle-orm";
import { boolean, check, date, index, integer, numeric, pgTable, text, uuid, varchar } from "drizzle-orm/pg-core";
import { clientes, organizaciones, sucursales } from "@/db/schema/core";
import { membresias, paquetes } from "@/db/schema/catalogs";
import { opAuditColumns } from "./op-base";
import { detalleVentasServicios, ventas } from "./op-ventas";

// Línea de venta: compra de un paquete prepagado del catálogo. Al cobrar la
// venta se crean `cliente_paquetes` con el saldo de sesiones.
export const detalleVentasPaquetes = pgTable(
  "detalle_ventas_paquetes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ventaId: uuid("venta_id").notNull().references(() => ventas.id),
    paqueteId: uuid("paquete_id").notNull().references(() => paquetes.id),
    // Snapshot del nombre al cobrar: el ticket histórico no depende del catálogo.
    nombre: varchar("nombre", { length: 160 }),
    precio: numeric("precio", { precision: 12, scale: 2 }).notNull(),
    cantidad: integer("cantidad").default(1).notNull(),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("detalle_ventas_paquetes_venta_idx").on(table.ventaId),
    index("detalle_ventas_paquetes_paquete_idx").on(table.paqueteId),
  ],
);

export const CLIENTE_PAQUETE_ESTADOS = ["vigente", "agotado", "cancelado"] as const;

export type ClientePaqueteEstado = (typeof CLIENTE_PAQUETE_ESTADOS)[number];

// Saldo de un paquete comprado por un cliente. `sesiones_restantes` baja con
// cada `paquete_usos`; al llegar a cero pasa a "agotado". Si la venta de
// compra se cancela, el paquete queda "cancelado" (solo si no tiene usos).
const baseClientePaquetes = pgTable(
  "cliente_paquetes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    sucursalId: uuid("sucursal_id").notNull().references(() => sucursales.id),
    clienteId: uuid("cliente_id").notNull().references(() => clientes.id),
    paqueteId: uuid("paquete_id").notNull().references(() => paquetes.id),
    // Venta en la que se compró el paquete.
    ventaId: uuid("venta_id").notNull().references(() => ventas.id),
    sesionesTotal: integer("sesiones_total").notNull(),
    sesionesRestantes: integer("sesiones_restantes").notNull(),
    estado: varchar("estado", { length: 20 }).default("vigente").notNull(),
    notas: text("notas"),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("cliente_paquetes_organizacion_idx").on(table.organizacionId),
    index("cliente_paquetes_cliente_estado_idx").on(table.clienteId, table.estado),
    index("cliente_paquetes_venta_idx").on(table.ventaId),
    index("cliente_paquetes_paquete_idx").on(table.paqueteId),
    check("cliente_paquetes_estado_chk", sql`${table.estado} in ('vigente','agotado','cancelado')`),
    check("cliente_paquetes_sesiones_chk", sql`${table.sesionesTotal} > 0 and ${table.sesionesRestantes} between 0 and ${table.sesionesTotal}`),
  ],
);

Object.defineProperty(baseClientePaquetes, "usosRestantes", {
  get() {
    return this.sesionesRestantes;
  },
});

export type ClientePaquetesTable = typeof baseClientePaquetes & {
  usosRestantes: typeof baseClientePaquetes.sesionesRestantes;
};

export const clientePaquetes: ClientePaquetesTable = baseClientePaquetes as ClientePaquetesTable;

export const paquetesClientes = clientePaquetes;

// Consumo de una sesión del paquete contra una línea de servicio del ticket.
// Mientras el uso esté activo, la línea ligada no suma al subtotal de la venta
// (el trabajo ya se pagó por adelantado) pero sí genera comisión normal.
export const paqueteUsos = pgTable(
  "paquete_usos",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    clientePaqueteId: uuid("cliente_paquete_id").notNull().references(() => clientePaquetes.id),
    ventaId: uuid("venta_id").notNull().references(() => ventas.id),
    detalleVentaServicioId: uuid("detalle_venta_servicio_id").notNull().references(() => detalleVentasServicios.id),
    // Sesiones consumidas (normalmente 1; una línea con cantidad N consume N).
    cantidad: integer("cantidad").default(1).notNull(),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("paquete_usos_organizacion_idx").on(table.organizacionId),
    index("paquete_usos_cliente_paquete_idx").on(table.clientePaqueteId),
    index("paquete_usos_venta_idx").on(table.ventaId),
    index("paquete_usos_detalle_idx").on(table.detalleVentaServicioId),
  ],
);

// Línea de venta: compra de una membresía del catálogo. Al cobrar la venta se
// crea `cliente_membresias` con vigencia desde hoy hasta +duracion_dias.
export const detalleVentasMembresias = pgTable(
  "detalle_ventas_membresias",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ventaId: uuid("venta_id").notNull().references(() => ventas.id),
    membresiaId: uuid("membresia_id").notNull().references(() => membresias.id),
    // Snapshot del nombre al cobrar: el ticket histórico no depende del catálogo.
    nombre: varchar("nombre", { length: 160 }),
    precio: numeric("precio", { precision: 12, scale: 2 }).notNull(),
    cantidad: integer("cantidad").default(1).notNull(),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("detalle_ventas_membresias_venta_idx").on(table.ventaId),
    index("detalle_ventas_membresias_membresia_idx").on(table.membresiaId),
  ],
);

export const CLIENTE_MEMBRESIA_ESTADOS = ["vigente", "vencida", "cancelado"] as const;

export type ClienteMembresiaEstado = (typeof CLIENTE_MEMBRESIA_ESTADOS)[number];

// Membresía comprada por un cliente: vigente mientras hoy ∈ [desde, hasta].
// Otorga el descuento del catálogo en ventas donde se aplique.
export const clienteMembresias = pgTable(
  "cliente_membresias",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    sucursalId: uuid("sucursal_id").notNull().references(() => sucursales.id),
    clienteId: uuid("cliente_id").notNull().references(() => clientes.id),
    membresiaId: uuid("membresia_id").notNull().references(() => membresias.id),
    // Venta en la que se compró la membresía.
    ventaId: uuid("venta_id").notNull().references(() => ventas.id),
    vigenciaDesde: date("vigencia_desde").notNull(),
    vigenciaHasta: date("vigencia_hasta").notNull(),
    estado: varchar("estado", { length: 20 }).default("vigente").notNull(),
    notas: text("notas"),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("cliente_membresias_organizacion_idx").on(table.organizacionId),
    index("cliente_membresias_cliente_estado_idx").on(table.clienteId, table.estado),
    index("cliente_membresias_venta_idx").on(table.ventaId),
    index("cliente_membresias_membresia_idx").on(table.membresiaId),
    index("cliente_membresias_sucursal_idx").on(table.sucursalId),
    check("cliente_membresias_estado_chk", sql`${table.estado} in ('vigente','vencida','cancelado')`),
    check("cliente_membresias_vigencia_chk", sql`${table.vigenciaHasta} >= ${table.vigenciaDesde}`),
  ],
);
