import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, numeric, pgTable, text, timestamp, uuid, varchar } from "drizzle-orm/pg-core";
import { clientes, organizaciones, sucursales } from "@/db/schema/core";
import { opAuditColumns } from "./op-base";
import { ventas } from "./op-ventas";

// ── Facturación (CFDI) ─────────────────────────────────────────────────────
// Datos del emisor por organización. Las credenciales/sello digital las
// maneja el PAC — aquí solo va la identidad fiscal y la serie/folio.
export const facturacionConfig = pgTable(
  "facturacion_config",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id")
      .notNull()
      .references(() => organizaciones.id)
      .unique(),
    rfc: varchar("rfc", { length: 13 }),
    razonSocial: varchar("razon_social", { length: 254 }),
    regimenFiscal: varchar("regimen_fiscal", { length: 3 }),
    codigoPostal: varchar("codigo_postal", { length: 5 }),
    serie: varchar("serie", { length: 10 }).default("A"),
    folioActual: integer("folio_actual").default(0).notNull(),
    // Los precios del POS normalmente llevan IVA incluido: al emitir se
    // desglosa subtotal = total / (1 + tasa). Si es false, el IVA se suma.
    preciosIncluyenIva: boolean("precios_incluyen_iva").default(true).notNull(),
    tasaIva: numeric("tasa_iva", { precision: 5, scale: 4 }).default("0.16").notNull(),
    pacProveedor: varchar("pac_proveedor", { length: 40 }).default("stub"),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [index("facturacion_config_organizacion_idx").on(table.organizacionId)],
);

export const COMPROBANTE_ESTADOS = ["borrador", "timbrada", "cancelada", "error"] as const;

export type ComprobanteEstado = (typeof COMPROBANTE_ESTADOS)[number];

// Comprobante fiscal ligado a una venta cobrada. El receptor se guarda como
// snapshot (el cliente puede editar sus datos después sin alterar el CFDI).
export const comprobantes = pgTable(
  "comprobantes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    sucursalId: uuid("sucursal_id").notNull().references(() => sucursales.id),
    ventaId: uuid("venta_id").notNull().references(() => ventas.id),
    clienteId: uuid("cliente_id").references(() => clientes.id),
    estado: varchar("estado", { length: 20 }).default("borrador").notNull(),
    receptorRfc: varchar("receptor_rfc", { length: 13 }).notNull(),
    receptorNombre: varchar("receptor_nombre", { length: 254 }).notNull(),
    receptorRegimen: varchar("receptor_regimen", { length: 3 }).notNull(),
    receptorCp: varchar("receptor_cp", { length: 5 }).notNull(),
    usoCfdi: varchar("uso_cfdi", { length: 4 }).notNull(),
    metodoPago: varchar("metodo_pago", { length: 3 }).default("PUE").notNull(),
    formaPago: varchar("forma_pago", { length: 2 }).notNull(),
    serie: varchar("serie", { length: 10 }),
    folio: integer("folio"),
    subtotal: numeric("subtotal", { precision: 12, scale: 2 }).notNull(),
    impuestos: numeric("impuestos", { precision: 12, scale: 2 }).default("0").notNull(),
    total: numeric("total", { precision: 12, scale: 2 }).notNull(),
    moneda: varchar("moneda", { length: 3 }).default("MXN").notNull(),
    // Folio fiscal (UUID) que devuelve el PAC al timbrar.
    uuid: varchar("uuid", { length: 36 }),
    pacProveedor: varchar("pac_proveedor", { length: 40 }),
    pacRespuesta: jsonb("pac_respuesta"),
    error: text("error"),
    motivoCancelacion: varchar("motivo_cancelacion", { length: 2 }),
    uuidSustitucion: varchar("uuid_sustitucion", { length: 36 }),
    timbradoAt: timestamp("timbrado_at", { withTimezone: true }),
    canceladoAt: timestamp("cancelado_at", { withTimezone: true }),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("comprobantes_organizacion_idx").on(table.organizacionId),
    index("comprobantes_venta_idx").on(table.ventaId),
    index("comprobantes_organizacion_estado_idx").on(table.organizacionId, table.estado),
    index("comprobantes_sucursal_idx").on(table.sucursalId),
    index("comprobantes_cliente_idx").on(table.clienteId),
    check("comprobantes_estado_chk", sql`${table.estado} in ('borrador','timbrada','cancelada','error')`),
  ],
);
