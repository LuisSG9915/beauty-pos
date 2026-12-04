import { notFound } from "next/navigation";

import { AdminPageHeader } from "@/components/admin/page-header";
import { Paginacion } from "@/components/admin/paginacion";
import { VistaAdaptativa } from "@/components/admin/vista-adaptativa";
import { EmptyState } from "@/components/empty-state";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel, Input, Select } from "@/components/ui/field";
import { getDatabase } from "@/db/client";
import { getAdminContext, type AdminSearchParams } from "@/lib/admin-context";
import { cargarPantallaAuditoria } from "@/modules/auditoria/queries";
import { requireAccessPermission } from "@/lib/auth/authorization";
import { PlanUpgradeNotice } from "@/components/plan-gate";
import { contextoSuscripcionCache as contextoSuscripcion } from "@/modules/billing/queries";
import { formatDate, formatTime } from "@/lib/format";
import { buildAdminHref, firstParam } from "@/lib/url-context";

export const dynamic = "force-dynamic";

type SearchParams = Promise<AdminSearchParams>;

const PAGE_SIZE = 50;

export default async function AuditoriaPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const context = await getAdminContext(params, { loadBranches: false });
  if (!context.organization) notFound();
  requireAccessPermission(context.access, "auditoria.ver");
  const organizationId = context.organization.id;
  const db = getDatabase();

  const desde = firstParam(params.desde) ?? "";
  const hasta = firstParam(params.hasta) ?? "";
  const accion = firstParam(params.accion) ?? "";
  const usuarioId = firstParam(params.usuarioId) ?? "";
  const page = Math.max(1, Number(firstParam(params.page) ?? "1") || 1);

  // Eventos paginados + usuarios con actividad + acciones registradas en UNA
  // sola consulta SQL (antes 3 consultas en `Promise.all`). El contexto de
  // suscripción corre en la MISMA ronda: comparte la promesa en vuelo de
  // `AdminLayout` (React.cache), así la página paga 2 rondas y no 3.
  const [suscripcion, datos] = await Promise.all([
    contextoSuscripcion(organizationId),
    cargarPantallaAuditoria(db, { organizationId, desde, hasta, accion, usuarioId, page, pageSize: PAGE_SIZE }),
  ]);

  if (!suscripcion.capacidades.has("auditoria")) {
    return (
      <PlanUpgradeNotice
        capacidad="auditoria"
        planNombre={suscripcion.plan?.nombre}
        suscripcionHref={buildAdminHref("/suscripcion", { organizationId })}
      />
    );
  }

  const eventos = (datos?.eventos ?? []).map((e) => ({ ...e, createdAt: new Date(e.createdAt) }));
  const usuariosRows = datos?.usuarios ?? [];
  const accionesRows = datos?.acciones ?? [];

  const hasMore = eventos.length > PAGE_SIZE;
  const pageRows = eventos.slice(0, PAGE_SIZE);
  const baseParams = { organizationId, extra: { desde, hasta, accion, usuarioId } };

  return (
    <div className="space-y-6">
      <AdminPageHeader
        description="Bitácora de eventos sensibles: quién hizo qué, dónde y cuándo."
        title="Auditoría"
      />

      <form className="grid grid-cols-2 sm:flex sm:flex-wrap sm:items-end gap-2 rounded-2xl border border-border bg-card p-2.5 shadow-sm" method="get">
        <input name="organizationId" type="hidden" value={organizationId} />
        <Field className="w-full sm:w-40">
          <FieldLabel>Desde</FieldLabel>
          <Input defaultValue={desde} name="desde" type="date" />
        </Field>
        <Field className="w-full sm:w-40">
          <FieldLabel>Hasta</FieldLabel>
          <Input defaultValue={hasta} name="hasta" type="date" />
        </Field>
        <Field className="w-full sm:w-52">
          <FieldLabel>Acción</FieldLabel>
          <Select defaultValue={accion} name="accion">
            <option value="">Todas</option>
            {accionesRows.map((row) => (
              <option key={row.accion} value={row.accion}>{row.accion}</option>
            ))}
          </Select>
        </Field>
        <Field className="w-full sm:w-52">
          <FieldLabel>Usuario</FieldLabel>
          <Select defaultValue={usuarioId} name="usuarioId">
            <option value="">Todos</option>
            {usuariosRows.map((row) => (
              <option key={row.id} value={row.id}>{row.nombre}</option>
            ))}
          </Select>
        </Field>
        <Button className="col-span-2 min-h-11 rounded-xl w-full sm:w-auto" data-action-clave="1" data-action-id="auditoria.filtro.aplicar" size="lg" type="submit">Filtrar</Button>
      </form>

      {pageRows.length === 0 ? (
        <EmptyState description="No hay eventos registrados con esos filtros." title="Sin eventos" />
      ) : (
        <VistaAdaptativa>
          <div className="space-y-3 md:hidden">
            {pageRows.map((evento, index) => (
              <article className="anim-entrada rounded-xl border border-border bg-card p-4 shadow-sm" key={evento.id} style={{ animationDelay: `${Math.min(index, 8) * 30}ms` }}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="text-sm font-semibold leading-5 text-foreground">{evento.usuario ?? "Sistema"}</h3>
                    <p className="mt-0.5 text-op-xs leading-5 text-muted-foreground">
                      {formatDate(evento.createdAt)} · {formatTime(evento.createdAt)}
                    </p>
                  </div>
                  <span className="shrink-0 rounded-full bg-muted/60 px-2.5 py-1 text-op-xs font-medium text-primary">
                    {evento.accion}
                  </span>
                </div>
                <dl className="mt-3 space-y-1.5">
                  <div className="flex items-baseline justify-between gap-3 text-sm">
                    <dt className="shrink-0 text-op-xs text-muted-foreground">Sucursal</dt>
                    <dd className="min-w-0 text-right font-medium text-foreground">{evento.sucursal ?? "—"}</dd>
                  </div>
                  <div className="flex items-baseline justify-between gap-3 text-sm">
                    <dt className="shrink-0 text-op-xs text-muted-foreground">Detalle</dt>
                    <dd className="min-w-0 truncate text-right text-op-xs text-muted-foreground" title={evento.detalle ? JSON.stringify(evento.detalle) : undefined}>
                      {evento.detalle ? JSON.stringify(evento.detalle) : evento.entidad ? `${evento.entidad} ${evento.entidadId ?? ""}` : "—"}
                    </dd>
                  </div>
                </dl>
              </article>
            ))}
          </div>
          <div className="hidden overflow-hidden rounded-2xl border border-border bg-card shadow-sm md:block">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border bg-muted/60 text-left text-op-xs uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-3 font-medium">Fecha</th>
                <th className="px-4 py-3 font-medium">Usuario</th>
                <th className="px-4 py-3 font-medium">Acción</th>
                <th className="hidden px-4 py-3 font-medium md:table-cell">Sucursal</th>
                <th className="hidden px-4 py-3 font-medium lg:table-cell">Detalle</th>
              </tr>
            </thead>
            <tbody>
              {pageRows.map((evento) => (
                <tr className="border-b border-border last:border-0" key={evento.id}>
                  <td className="whitespace-nowrap px-4 py-3 text-muted-foreground">
                    {formatDate(evento.createdAt)} <span className="text-muted-foreground">{formatTime(evento.createdAt)}</span>
                  </td>
                  <td className="px-4 py-3 font-medium text-foreground">{evento.usuario ?? "Sistema"}</td>
                  <td className="px-4 py-3">
                    <span className="rounded-full bg-muted/60 px-2.5 py-1 text-op-xs font-medium text-primary">
                      {evento.accion}
                    </span>
                  </td>
                  <td className="hidden px-4 py-3 text-muted-foreground md:table-cell">{evento.sucursal ?? "—"}</td>
                  <td className="hidden max-w-72 px-4 py-3 lg:table-cell">
                    <span className="block truncate text-op-xs text-muted-foreground" title={evento.detalle ? JSON.stringify(evento.detalle) : undefined}>
                      {evento.detalle ? JSON.stringify(evento.detalle) : evento.entidad ? `${evento.entidad} ${evento.entidadId ?? ""}` : "—"}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </VistaAdaptativa>
      )}

      <Paginacion
        hasMore={hasMore}
        hrefAnterior={
          page > 1
            ? buildAdminHref("/auditoria", { ...baseParams, extra: { ...baseParams.extra, page: String(page - 1) } })
            : null
        }
        hrefSiguiente={
          hasMore
            ? buildAdminHref("/auditoria", { ...baseParams, extra: { ...baseParams.extra, page: String(page + 1) } })
            : null
        }
        pagina={page}
      />
    </div>
  );
}
