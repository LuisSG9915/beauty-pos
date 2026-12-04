# Mapa del código (lee esto primero)

Next.js (App Router) + Drizzle/Postgres + better-auth, desplegado en Cloudflare Workers.
Una sola app multi-negocio: cada salón es una **organización**.

## 1. Modelo de datos: quién es quién

```
usuarios (personas, 1 fila por persona)
   │  miembros_organizaciones  (usuario ↔ organización, estado)
   ▼
organizaciones  = el NEGOCIO ("Casa Magnolia"). Aquí se paga el plan.
   ├─ sucursales        = cada local físico. Cuelgan de una organización.
   ├─ clientes, servicios, productos, ventas, citas… (todo lleva organizacion_id)
   ├─ suscripciones     → planes (billing)
   ├─ roles → permisos  (rel_miembros_roles: qué puede hacer un miembro EN esa org)
   └─ rel_usuarios_sucursales: a qué sucursales puede entrar un usuario
```

- Esquemas: `src/db/schema/` — `core.ts` (organizaciones, sucursales, usuarios,
  miembros), `access.ts` (roles/permisos), `billing.ts`, `operations.ts` (barrel; tablas en `op-agenda`, `op-ventas`, `op-caja`, `op-paquetes`, `op-inventario`, `op-expedientes`, `op-facturacion`, `op-notificaciones`, `op-sistema`), `finance.ts`, etc.
- **Regla de oro:** toda consulta filtra por `organizacion_id`. Es el aislamiento
  entre negocios. Si falta, hay fuga de datos entre salones.
- **Admin de plataforma** (`usuarios.es_administrador_plataforma`): dueño de la
  app, ve todas las organizaciones y las crea (`src/app/admin/actions.ts`
  → `createOrganization`). No es un rol de salón.
- En la UI se llama "negocio"/"organización"; `slug` es su identificador en URL
  (`/reservar/[slug]`).

## 2. Contexto de cada petición

Toda página admin empieza igual:

```ts
const context = await getAdminContext(params);   // src/lib/admin-context.ts
requireAccessPermission(context.access, "gastos.ver"); // src/lib/auth/authorization.ts
```

`getAdminContext` resuelve de una sola vez: usuario, organización activa,
sucursal activa (cookie `sucursal-cookie`), zona horaria, moneda y `access`
(permisos efectivos + sucursales permitidas). Cacheado por request.

Permisos = strings `modulo.accion` (`gastos.ver`, `gastos.editar`).
Catálogo en `src/lib/auth/permissions.ts`; defaults de roles en `defaults.ts`.

## 3. Capas (de fuera hacia dentro)

| Capa | Dónde | Qué hace |
|---|---|---|
| Página | `src/app/admin/<modulo>/page.tsx` | Server component: contexto, permiso, consulta, render |
| Formularios | `.../*-form.tsx` | Client components, usan `useActionState` |
| Server actions | `.../actions.ts` | Validan con zod, chequean permiso, llaman al servicio |
| Dominio | `src/modules/<modulo>/` | `service.ts` (escrituras/transacciones), `queries.ts` (lecturas), `rules.ts` (lógica pura, con `*.test.ts`) |
| Datos | `src/db/` | `client.ts` (`getDatabase()` pool por request), `schema/` |
| Transversal | `src/lib/` | auth, formato, glosario, caché KV, audit, email |

Las páginas no llevan SQL: cada pantalla llama a una función `cargarPantalla*` / `listar*` de `src/modules/<modulo>/queries.ts` (una sola consulta fusionada con subselects `jsonb`; ver `AGENTS.md`).

Ejemplo completo: gastos = `src/app/admin/gastos/` (UI) + `src/modules/gastos/` (lógica).
**Copia ese patrón al crear un módulo nuevo.**

## 4. Dónde buscar según la tarea

| Quiero… | Voy a |
|---|---|
| Cambiar un texto/vocabulario | `src/lib/glosario.ts` |
| Qué puede hacer un rol | `src/lib/auth/permissions.ts`, `defaults.ts` |
| Cobro / POS | `src/modules/pos/` (lógica), `src/app/admin/pos/acciones/` (server actions por caso de uso: `venta`, `lineas`, `cobro`, `promociones`, `cancelacion`, `paquetes`, `membresias`, `anticipos`; helpers compartidos en `comun.ts`, que NO es `"use server"`) |
| Agenda y citas | `src/modules/agenda/` (lógica), `src/app/admin/agenda/acciones/` (server actions: `citas`, `estado`, `movimiento`, `config`, `recursos`, `formulas`; `tipos.ts` solo tipos; `comun.ts` helpers sin `"use server"`) |
| Planes y límites | `src/modules/billing/capacidades.ts` |
| Reservas públicas | `src/app/reservar/`, `src/app/mi-cita/` |
| Migración de BD | `pnpm db:generate` → `pnpm db:migrate` |
| Despliegue/Workers | `AGENTS.md` (sección Base de datos y despliegue) |

## 5. Trampas conocidas

- Nada que guarde una conexión puede vivir en un global (Workers). Usa
  `getRequestScope()` para cachés que toquen BD.
- Fusiona consultas con subselects `jsonb` en vez de muchas en paralelo
  (detalle y gotchas en `AGENTS.md`).
- No renderizar layout móvil y escritorio a la vez: usa `<VistaAdaptativa>`.
