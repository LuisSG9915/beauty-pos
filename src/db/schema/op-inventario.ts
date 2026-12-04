import { index, numeric, pgTable, text, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { organizaciones, sucursales } from "@/db/schema/core";
import { productos } from "@/db/schema/catalogs";
import { compras } from "@/db/schema/compras";
import { opAuditColumns } from "./op-base";
import { ventas } from "./op-ventas";

export const inventarioStock = pgTable(
  "inventario_stock",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    sucursalId: uuid("sucursal_id").notNull().references(() => sucursales.id),
    productoId: uuid("producto_id").notNull().references(() => productos.id),
    stockActual: numeric("stock_actual", { precision: 12, scale: 3 }).default("0").notNull(),
    ...opAuditColumns,
  },
  (table) => [
    uniqueIndex("inventario_stock_sucursal_producto_uq").on(table.sucursalId, table.productoId),
    index("inventario_stock_organizacion_idx").on(table.organizacionId),
    index("inventario_stock_producto_idx").on(table.productoId),
  ],
);

export const movimientosInventario = pgTable(
  "movimientos_inventario",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    sucursalId: uuid("sucursal_id").notNull().references(() => sucursales.id),
    productoId: uuid("producto_id").notNull().references(() => productos.id),
    ventaId: uuid("venta_id").references(() => ventas.id),
    // Trazabilidad de la entrada por compra (plan 10); null en el resto.
    compraId: uuid("compra_id").references(() => compras.id),
    tipo: varchar("tipo", { length: 20 }).notNull(),
    cantidad: numeric("cantidad", { precision: 12, scale: 3 }).notNull(),
    stockResultante: numeric("stock_resultante", { precision: 12, scale: 3 }).notNull(),
    notas: text("notas"),
    ...opAuditColumns,
  },
  (table) => [
    index("movimientos_inventario_organizacion_idx").on(table.organizacionId),
    index("movimientos_inventario_sucursal_producto_idx").on(table.sucursalId, table.productoId),
    index("movimientos_inventario_venta_idx").on(table.ventaId),
    index("movimientos_inventario_compra_idx").on(table.compraId),
  ],
);
