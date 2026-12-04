import { index, jsonb, pgTable, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { organizaciones } from "@/db/schema/core";

// Claves de idempotencia: el cliente genera una clave por intento de operación
// (p. ej. cobrar). Si el request se repite (doble click, retry de red), la
// segunda ejecución devuelve el resultado guardado en vez de duplicar efectos.
export const clavesIdempotencia = pgTable(
  "claves_idempotencia",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    clave: varchar("clave", { length: 80 }).notNull(),
    accion: varchar("accion", { length: 60 }).notNull(),
    resultado: jsonb("resultado").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("claves_idempotencia_org_clave_uq").on(table.organizacionId, table.clave),
    index("claves_idempotencia_fecha_idx").on(table.createdAt),
  ],
);

/**
 * Eventos para rate limiting persistente (antiabuso de reservas públicas y
 * búsquedas por token). Sobrevive a reinicios del servidor a diferencia de un
 * contador en memoria. Se podan filas viejas en cada escritura.
 */
export const rateLimitEventos = pgTable(
  "rate_limit_eventos",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    /** Ámbito: reserva_create | reserva_manage | token_lookup */
    bucket: varchar("bucket", { length: 40 }).notNull(),
    /** Clave del límite, p.ej. `org:ip` o `contacto:<hash>`. */
    clave: varchar("clave", { length: 160 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("rate_limit_eventos_bucket_clave_idx").on(table.bucket, table.clave, table.createdAt),
  ],
);
