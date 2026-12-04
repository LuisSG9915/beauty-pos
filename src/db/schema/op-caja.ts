import { sql } from "drizzle-orm";
import { boolean, check, index, numeric, pgTable, text, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { clientes, organizaciones, sucursales, usuarios } from "@/db/schema/core";
import { catMediosPago } from "@/db/schema/catalogs";
import { citas } from "./op-agenda";
import { opAuditColumns } from "./op-base";
import { ventas } from "./op-ventas";

export const CORTE_ESTADOS = ["abierto", "cerrado"] as const;

// Corte de caja por sucursal: se abre con fondo inicial, las ventas cobradas se
// asocian al corte abierto y el cierre es "ciego" (el cajero declara el conteo
// sin ver el esperado; la diferencia se calcula al confirmar).
export const cortesCaja = pgTable(
  "cortes_caja",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    sucursalId: uuid("sucursal_id").notNull().references(() => sucursales.id),
    usuarioId: uuid("usuario_id").notNull().references(() => usuarios.id),
    fondoInicial: numeric("fondo_inicial", { precision: 12, scale: 2 }).default("0").notNull(),
    estado: varchar("estado", { length: 20 }).default("abierto").notNull(),
    cerradoAt: timestamp("cerrado_at", { withTimezone: true }),
    cerradoPor: uuid("cerrado_por").references(() => usuarios.id),
    notas: text("notas"),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("cortes_caja_organizacion_idx").on(table.organizacionId),
    index("cortes_caja_sucursal_estado_idx").on(table.sucursalId, table.estado),
    // Un solo corte abierto por sucursal, garantizado a nivel de base de datos
    // aunque dos aperturas lleguen en paralelo.
    uniqueIndex("cortes_caja_abierto_sucursal_uq")
      .on(table.sucursalId)
      .where(sql`${table.estado} = 'abierto' and ${table.activo}`),
    check("cortes_caja_estado_chk", sql`${table.estado} in ('abierto','cerrado')`),
  ],
);

export const MOVIMIENTO_CAJA_TIPOS = ["entrada", "retiro", "gasto", "deposito", "ajuste"] as const;

export type MovimientoCajaTipo = (typeof MOVIMIENTO_CAJA_TIPOS)[number];

// Movimientos manuales de caja durante el turno: entradas no-venta, retiros,
// gastos, depósitos y ajustes. Inmutables; las correcciones son movimientos
// compensatorios. El signo se deriva del tipo (ajuste admite monto negativo).
export const movimientosCaja = pgTable(
  "movimientos_caja",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    sucursalId: uuid("sucursal_id").notNull().references(() => sucursales.id),
    corteId: uuid("corte_id").notNull().references(() => cortesCaja.id),
    medioPagoId: uuid("medio_pago_id").notNull().references(() => catMediosPago.id),
    tipo: varchar("tipo", { length: 20 }).notNull(),
    monto: numeric("monto", { precision: 12, scale: 2 }).notNull(),
    notas: text("notas"),
    usuarioId: uuid("usuario_id").notNull().references(() => usuarios.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    createdBy: uuid("created_by"),
  },
  (table) => [
    index("movimientos_caja_organizacion_idx").on(table.organizacionId),
    index("movimientos_caja_corte_idx").on(table.corteId),
    index("movimientos_caja_sucursal_idx").on(table.sucursalId),
    check("movimientos_caja_tipo_chk", sql`${table.tipo} in ('entrada','retiro','gasto','deposito','ajuste')`),
    check("movimientos_caja_monto_chk", sql`${table.monto} <> 0`),
  ],
);

// Conteo por medio de pago registrado al cerrar el corte (esperado vs. contado).
export const detalleCortes = pgTable(
  "detalle_cortes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    corteId: uuid("corte_id").notNull().references(() => cortesCaja.id),
    medioPagoId: uuid("medio_pago_id").notNull().references(() => catMediosPago.id),
    esperado: numeric("esperado", { precision: 12, scale: 2 }).default("0").notNull(),
    contado: numeric("contado", { precision: 12, scale: 2 }).default("0").notNull(),
    diferencia: numeric("diferencia", { precision: 12, scale: 2 }).default("0").notNull(),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    uniqueIndex("detalle_cortes_corte_medio_uq").on(table.corteId, table.medioPagoId),
    index("detalle_cortes_corte_idx").on(table.corteId),
  ],
);

export const ANTICIPO_ESTADOS = ["vigente", "aplicado", "devuelto"] as const;

export type AnticipoEstado = (typeof ANTICIPO_ESTADOS)[number];

// Anticipo/depósito cobrado al agendar una cita. El dinero entra al cajón del
// turno abierto (movimiento de entrada por su medio de pago); al cobrar la
// venta de la cita se aplica contra el total (nunca contra la propina) y el
// cliente paga solo el resto. Si la venta se cancela el anticipo vuelve a
// "vigente"; si la cita no se concreta se puede devolver (retiro del cajón).
export const anticipos = pgTable(
  "anticipos",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    sucursalId: uuid("sucursal_id").notNull().references(() => sucursales.id),
    citaId: uuid("cita_id").notNull().references(() => citas.id),
    clienteId: uuid("cliente_id").references(() => clientes.id),
    // Venta en la que se aplicó (null mientras siga vigente/devuelto).
    ventaId: uuid("venta_id").references(() => ventas.id),
    monto: numeric("monto", { precision: 12, scale: 2 }).notNull(),
    medioPagoId: uuid("medio_pago_id").notNull().references(() => catMediosPago.id),
    referencia: varchar("referencia", { length: 120 }),
    // Corte de caja que recibió el dinero; null si se cobró sin corte (política).
    corteId: uuid("corte_id").references(() => cortesCaja.id),
    estado: varchar("estado", { length: 20 }).default("vigente").notNull(),
    notas: text("notas"),
    usuarioId: uuid("usuario_id").notNull().references(() => usuarios.id),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("anticipos_organizacion_idx").on(table.organizacionId),
    index("anticipos_cita_idx").on(table.citaId),
    index("anticipos_venta_idx").on(table.ventaId),
    index("anticipos_sucursal_estado_idx").on(table.sucursalId, table.estado),
    index("anticipos_cliente_idx").on(table.clienteId),
    index("anticipos_medio_pago_idx").on(table.medioPagoId),
    index("anticipos_usuario_idx").on(table.usuarioId),
    check("anticipos_estado_chk", sql`${table.estado} in ('vigente','aplicado','devuelto')`),
    check("anticipos_monto_chk", sql`${table.monto} > 0`),
  ],
);
