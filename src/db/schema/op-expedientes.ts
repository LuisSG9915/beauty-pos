import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, pgTable, text, uuid, varchar } from "drizzle-orm/pg-core";
import { clientes, organizaciones, usuarios } from "@/db/schema/core";
import { servicios } from "@/db/schema/catalogs";
import { citas } from "./op-agenda";
import { opAuditColumns } from "./op-base";

export const FICHA_TIPOS = ["color", "tratamiento", "alergia", "nota"] as const;

export type FichaTipo = (typeof FICHA_TIPOS)[number];

export type FichaInsumo = {
  id: string;
  productoId?: string | null;
  nombre: string;
  cantidad: number;
  unidad: "g" | "ml" | "oz" | "gotas" | "unidad";
  proporcion?: string | null;
  descontarStock?: boolean;
};

export type FichaFotoDetalle = {
  claveR2: string;
  rol: "antes" | "despues" | "proceso";
};

// Ficha técnica del cliente: fórmulas de color, tratamientos, alergias y notas
// registradas durante el servicio. `fotos` guarda URLs/claves (antes/después)
// y `fotosDetalle` preserva los roles para comparativas.
export const clientesFichasTecnicas = pgTable(
  "clientes_fichas_tecnicas",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    clienteId: uuid("cliente_id").notNull().references(() => clientes.id),
    citaId: uuid("cita_id").references(() => citas.id),
    servicioId: uuid("servicio_id").references(() => servicios.id),
    usuarioId: uuid("usuario_id").references(() => usuarios.id),
    tipo: varchar("tipo", { length: 20 }).notNull(),
    formula: text("formula"),
    insumos: jsonb("insumos").$type<FichaInsumo[]>().default(sql`'[]'::jsonb`).notNull(),
    tiempoPoseMinutos: integer("tiempo_pose_minutos"),
    notas: text("notas"),
    // Notas privadas del expediente: solo las ve/crea quien tiene el permiso
    // `expedientes.privado` (observaciones internas, datos sensibles).
    privada: boolean("privada").default(false).notNull(),
    fotos: jsonb("fotos").$type<string[]>().default(sql`'[]'::jsonb`).notNull(),
    fotosDetalle: jsonb("fotos_detalle").$type<FichaFotoDetalle[]>().default(sql`'[]'::jsonb`).notNull(),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("clientes_fichas_organizacion_idx").on(table.organizacionId),
    index("clientes_fichas_cliente_idx").on(table.clienteId),
    index("clientes_fichas_cita_idx").on(table.citaId),
    check("clientes_fichas_tipo_chk", sql`${table.tipo} in ('color','tratamiento','alergia','nota')`),
  ],
);

export const CONSENTIMIENTO_RESPUESTAS = ["aceptado", "rechazado"] as const;

export type ConsentimientoRespuesta = (typeof CONSENTIMIENTO_RESPUESTAS)[number];

// Consentimiento informado del cliente: el texto que aceptó (o rechazó) antes
// de un servicio. Se conserva como evidencia legal — no se borra, se desactiva.
export const clientesConsentimientos = pgTable(
  "clientes_consentimientos",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    clienteId: uuid("cliente_id").notNull().references(() => clientes.id),
    citaId: uuid("cita_id").references(() => citas.id),
    servicioId: uuid("servicio_id").references(() => servicios.id),
    usuarioId: uuid("usuario_id").references(() => usuarios.id),
    titulo: varchar("titulo", { length: 160 }).notNull(),
    contenido: text("contenido").notNull(),
    // Nombre de quien firma (el cliente o su representante).
    firmadoPor: varchar("firmado_por", { length: 160 }).notNull(),
    respuesta: varchar("respuesta", { length: 20 }).default("aceptado").notNull(),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("clientes_consentimientos_organizacion_idx").on(table.organizacionId),
    index("clientes_consentimientos_cliente_idx").on(table.clienteId),
    index("clientes_consentimientos_cita_idx").on(table.citaId),
    check("clientes_consentimientos_respuesta_chk", sql`${table.respuesta} in ('aceptado','rechazado')`),
  ],
);
