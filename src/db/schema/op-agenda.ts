import { type SQL, sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, numeric, pgTable, text, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { clientes, organizaciones, sucursales, usuarios } from "@/db/schema/core";
import { servicios } from "@/db/schema/catalogs";
import { opAuditColumns } from "./op-base";

const baseCitas = pgTable(
  "citas",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    sucursalId: uuid("sucursal_id").notNull().references(() => sucursales.id),
    clienteId: uuid("cliente_id").references(() => clientes.id),
    usuarioId: uuid("usuario_id").references(() => usuarios.id),
    fechaHora: timestamp("fecha_hora", { withTimezone: true }).notNull(),
    duracionMinutos: integer("duracion_minutos").default(60).notNull(),
    estado: varchar("estado", { length: 30 }).default("pendiente").notNull(),
    // Canal de creación: "panel" (equipo) o "web" (portal público de reservas).
    origen: varchar("origen", { length: 20 }).default("panel").notNull(),
    notas: text("notas"),
    totalEstimado: numeric("total_estimado", { precision: 12, scale: 2 }).default("0").notNull(),
    // Concurrencia optimista: cada mutación la incrementa; el formulario de
    // edición envía la versión que leyó y falla si otro usuario ya la cambió.
    version: integer("version").default(1).notNull(),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("citas_organizacion_idx").on(table.organizacionId),
    index("citas_sucursal_fecha_idx").on(table.sucursalId, table.fechaHora),
    // La agenda filtra siempre por activo=true: el índice parcial omite las
    // citas ocultas/canceladas históricas (las más numerosas con el tiempo).
    index("citas_sucursal_fecha_activas_idx")
      .on(table.sucursalId, table.fechaHora)
      .where(sql`${table.activo}`),
    index("citas_cliente_idx").on(table.clienteId),
    index("citas_usuario_idx").on(table.usuarioId),
    index("citas_sucursal_usuario_fecha_idx").on(table.sucursalId, table.usuarioId, table.fechaHora),
    index("citas_estado_idx").on(table.estado),
  ],
);

Object.defineProperties(baseCitas, {
  inicioEn: {
    get() {
      return this.fechaHora;
    },
  },
  miembroId: {
    get() {
      return this.usuarioId;
    },
  },
  finEn: {
    get() {
      return sql`${this.fechaHora} + (${this.duracionMinutos} * interval '1 minute')`;
    },
  },
});

export type CitasTable = typeof baseCitas & {
  inicioEn: typeof baseCitas.fechaHora;
  miembroId: typeof baseCitas.usuarioId;
  finEn: SQL;
};

export const citas: CitasTable = baseCitas as CitasTable;

// Historial de cambios de la cita: creación, edición, movimientos,
// transiciones de estado, servicios agregados/quitados y ocultar/reactivar.
// Inmutable; el detalle JSON guarda valores previos/nuevos relevantes.
export const citasHistorial = pgTable(
  "citas_historial",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    citaId: uuid("cita_id").notNull().references(() => citas.id),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    usuarioId: uuid("usuario_id").references(() => usuarios.id),
    accion: varchar("accion", { length: 40 }).notNull(),
    detalle: jsonb("detalle").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("citas_historial_cita_idx").on(table.citaId),
    index("citas_historial_organizacion_idx").on(table.organizacionId),
  ],
);

export const detalleCitasServicios = pgTable(
  "detalle_citas_servicios",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    citaId: uuid("cita_id").notNull().references(() => citas.id),
    servicioId: uuid("servicio_id").notNull().references(() => servicios.id),
    precio: numeric("precio", { precision: 12, scale: 2 }).notNull(),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    uniqueIndex("detalle_citas_servicios_cita_servicio_uq").on(table.citaId, table.servicioId),
    index("detalle_citas_servicios_cita_idx").on(table.citaId),
    index("detalle_citas_servicios_servicio_idx").on(table.servicioId),
  ],
);

export const RECURSO_TIPOS = ["cabina", "silla", "equipo", "otro"] as const;

// Recursos físicos de la sucursal que compiten por horario: cabinas, sillas,
// equipo (p. ej. máquina de laser). capacidad > 1 = recurso compartible
// (p. ej. 2 sillas de manicura idénticas registradas como un solo recurso).
export const recursos = pgTable(
  "recursos",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    sucursalId: uuid("sucursal_id").notNull().references(() => sucursales.id),
    nombre: varchar("nombre", { length: 160 }).notNull(),
    tipo: varchar("tipo", { length: 30 }).default("equipo").notNull(),
    capacidad: integer("capacidad").default(1).notNull(),
    notas: text("notas"),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("recursos_organizacion_idx").on(table.organizacionId),
    index("recursos_sucursal_idx").on(table.sucursalId),
    check("recursos_tipo_chk", sql`${table.tipo} in ('cabina','silla','equipo','otro')`),
    check("recursos_capacidad_chk", sql`${table.capacidad} between 1 and 100`),
  ],
);

// Recursos asignados a la cita. Mismo patrón que detalle_citas_servicios:
// único por (cita, recurso) y baja lógica con `activo`.
export const citaRecursos = pgTable(
  "cita_recursos",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    citaId: uuid("cita_id").notNull().references(() => citas.id),
    recursoId: uuid("recurso_id").notNull().references(() => recursos.id),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    uniqueIndex("cita_recursos_cita_recurso_uq").on(table.citaId, table.recursoId),
    index("cita_recursos_cita_idx").on(table.citaId),
    index("cita_recursos_recurso_idx").on(table.recursoId),
  ],
);

// Turnos de atención por sucursal. diaSemana usa la convención JS: 0=domingo … 6=sábado.
// iniciaMinutos/terminaMinutos son minutos desde medianoche local (0-1440), lo que
// permite varios turnos por día (p.ej. 08:00-13:00 y 15:00-21:00).
export const horariosSucursales = pgTable(
  "horarios_sucursales",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    sucursalId: uuid("sucursal_id").notNull().references(() => sucursales.id),
    diaSemana: integer("dia_semana").notNull(),
    iniciaMinutos: integer("inicia_minutos").notNull(),
    terminaMinutos: integer("termina_minutos").notNull(),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("horarios_sucursales_organizacion_idx").on(table.organizacionId),
    index("horarios_sucursales_sucursal_dia_idx").on(table.sucursalId, table.diaSemana),
    check("horarios_sucursales_dia_chk", sql`${table.diaSemana} between 0 and 6`),
    check("horarios_sucursales_rango_chk", sql`${table.iniciaMinutos} >= 0 and ${table.terminaMinutos} <= 1440 and ${table.iniciaMinutos} < ${table.terminaMinutos}`),
  ],
);

// Bloqueos de agenda: descansos, cierres, mantenimiento o tiempo personal.
// usuarioId NULL = bloqueo general de la sucursal; con valor = solo ese profesional.
export const bloqueosAgenda = pgTable(
  "bloqueos_agenda",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    sucursalId: uuid("sucursal_id").notNull().references(() => sucursales.id),
    usuarioId: uuid("usuario_id").references(() => usuarios.id),
    iniciaAt: timestamp("inicia_at", { withTimezone: true }).notNull(),
    terminaAt: timestamp("termina_at", { withTimezone: true }).notNull(),
    tipo: varchar("tipo", { length: 30 }).default("personal").notNull(),
    motivo: text("motivo"),
    activo: boolean("activo").default(true).notNull(),
    ...opAuditColumns,
  },
  (table) => [
    index("bloqueos_agenda_organizacion_idx").on(table.organizacionId),
    index("bloqueos_agenda_sucursal_inicia_idx").on(table.sucursalId, table.iniciaAt),
    index("bloqueos_agenda_usuario_idx").on(table.usuarioId),
    check("bloqueos_agenda_rango_chk", sql`${table.iniciaAt} < ${table.terminaAt}`),
  ],
);

/**
 * Token de autogestión de una cita pública (/mi-cita/[token]). Se guarda solo
 * el hash SHA-256 del token; el enlace con el token en claro se entrega una
 * sola vez (pantalla de éxito y correo). Quien tiene el enlace puede consultar
 * el estado, cancelar y reagendar según la política de la sucursal.
 */
export const reservasGestionTokens = pgTable(
  "reservas_gestion_tokens",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizacionId: uuid("organizacion_id").notNull().references(() => organizaciones.id),
    citaId: uuid("cita_id").notNull().references(() => citas.id),
    tokenHash: varchar("token_hash", { length: 64 }).notNull(),
    ultimoUsoAt: timestamp("ultimo_uso_at", { withTimezone: true }),
    revocadoAt: timestamp("revocado_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("reservas_gestion_tokens_cita_uq").on(table.citaId),
    uniqueIndex("reservas_gestion_tokens_hash_uq").on(table.tokenHash),
    index("reservas_gestion_tokens_organizacion_idx").on(table.organizacionId),
  ],
);
