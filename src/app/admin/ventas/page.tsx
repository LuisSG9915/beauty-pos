import Link from "next/link";
import { notFound } from "next/navigation";

import { AdminNavTabs, CAJA_VENTAS_TABS } from "@/components/admin/admin-nav-tabs";
import { AdminPageHeader } from "@/components/admin/page-header";
import { Paginacion } from "@/components/admin/paginacion";
import { DataTable, type DataTableColumn } from "@/components/admin/data-table";
import { VistaAdaptativa } from "@/components/admin/vista-adaptativa";
import { RegistroCard, RegistroList } from "@/components/admin/registro-lista";
import { EmptyState } from "@/components/empty-state";
import { StatusBadge, type StatusTone } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel, Input, Select } from "@/components/ui/field";
import { getDatabase } from "@/db/client";
import { getAdminContext, type AdminSearchParams } from "@/lib/admin-context";
import { requireAccessPermission } from "@/lib/auth/authorization";
import { formatCurrency, formatDate, formatFolioVenta, formatTime, todayDateInput } from "@/lib/format";
import { buildAdminHref, firstParam, normalizeDateInput } from "@/lib/url-context";
import { GLOSARIO } from "@/lib/glosario";
import { dayBoundsUtc, shiftDateKey } from "@/modules/agenda";
import { listarVentasPagina } from "@/modules/pos/ventas-listado";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 40;
const ESTADOS = ["en_proceso", "completada", "cancelada"] as const;
const ESTADO_LABEL: Record<(typeof ESTADOS)[number], string> = {
  en_proceso: "En proceso",
  completada: "Completada",
  cancelada: "Cancelada",
};
const ESTADO_TONE: Record<(typeof ESTADOS)[number], StatusTone> = {
  en_proceso: "warning",
  completada: "success",
  cancelada: "destructive",
};

type SearchParams = Promise<AdminSearchParams>;

/** Historial paginado de ventas de la sucursal activa. */
export default async function VentasPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const context = await getAdminContext(params);
  const { organization, branch, organizationId, sucursalId, timeZone, currency } = context;
  if (!organization || !branch || !organizationId || !sucursalId) notFound();
  requireAccessPermission(context.access, "ventas.ver");

  const hoy = todayDateInput(timeZone);
  let desde = normalizeDateInput(params.desde, shiftDateKey(hoy, -29) ?? hoy) ?? hoy;
  let hasta = normalizeDateInput(params.hasta, hoy) ?? hoy;
  if (desde > hasta) [desde, hasta] = [hasta, desde];
  const boundsDesde = dayBoundsUtc(desde, timeZone);
  const boundsHasta = dayBoundsUtc(hasta, timeZone);
  if (!boundsDesde || !boundsHasta) notFound();

  const q = firstParam(params.q) ?? "";
  const estado = ESTADOS.includes(firstParam(params.estado) as (typeof ESTADOS)[number])
    ? (firstParam(params.estado) as (typeof ESTADOS)[number])
    : "";
  const page = Math.max(1, Number(firstParam(params.page) ?? "1") || 1);

  const db = getDatabase();
  const sqlRows = await listarVentasPagina(db, {
    organizacionId: organizationId,
    sucursalId,
    iniciaAt: boundsDesde.iniciaAt,
    terminaAt: boundsHasta.terminaAt,
    estado,
    q,
    page,
    pageSize: PAGE_SIZE,
  });

  const rows = sqlRows.map((r) => ({ ...r, fecha: new Date(r.fecha) }));
  const hasMore = rows.length > PAGE_SIZE;
  const pageRows = rows.slice(0, PAGE_SIZE);
  const currentHref = buildAdminHref("/ventas", {
    organizationId,
    sucursalId,
    extra: { desde, hasta, estado, q, page: String(page) },
  });
  const pageHref = (nextPage: number) =>
    buildAdminHref("/ventas", {
      organizationId,
      sucursalId,
      extra: { desde, hasta, estado, q, page: String(nextPage) },
    });

  type VentaRow = (typeof pageRows)[number];
  const estadoVentaDe = (venta: VentaRow) =>
    ESTADOS.includes(venta.estado as (typeof ESTADOS)[number])
      ? (venta.estado as (typeof ESTADOS)[number])
      : "en_proceso";
  const ticketHref = (ventaId: string) =>
    buildAdminHref("/pos", {
      organizationId,
      sucursalId,
      extra: { ventaId, returnTo: currentHref },
    });

  const columns: Array<DataTableColumn<VentaRow>> = [
    {
      id: "folio",
      header: "Folio",
      cell: (venta) => (
        <span className="tabular-nums text-muted-foreground">{formatFolioVenta(venta.folio)}</span>
      ),
    },
    {
      id: "fecha",
      header: "Fecha de cobro",
      cell: (venta) => (
        <span className="whitespace-nowrap text-muted-foreground">
          {formatDate(venta.fecha, { timeZone })} · {formatTime(venta.fecha, { timeZone })}
        </span>
      ),
    },
    {
      id: "cliente",
      header: "Cliente",
      cell: (venta) => (
        <p className="font-medium text-foreground">
          {[venta.clienteNombre, venta.clienteApellidoPaterno].filter(Boolean).join(" ") || GLOSARIO.clienteDePaso}
        </p>
      ),
    },
    {
      id: "vendedor",
      header: "Vendedor",
      cell: (venta) => <span className="text-muted-foreground">{venta.vendedorNombre ?? "—"}</span>,
      hideBelow: "lg",
    },
    {
      id: "articulos",
      header: "Artículos",
      cell: (venta) => <span className="tabular-nums text-muted-foreground">{venta.articulos}</span>,
      align: "right",
    },
    {
      id: "estado",
      header: "Estado",
      cell: (venta) => {
        const estadoVenta = estadoVentaDe(venta);
        return <StatusBadge tone={ESTADO_TONE[estadoVenta]}>{ESTADO_LABEL[estadoVenta]}</StatusBadge>;
      },
    },
    {
      id: "total",
      header: "Total",
      cell: (venta) => (
        <span className="font-semibold tabular-nums">
          {formatCurrency(Number(venta.total) + Number(venta.propina), { currency })}
        </span>
      ),
      align: "right",
    },
    {
      id: "accion",
      header: "Acción",
      cell: (venta) => (
        <Link
          className="inline-flex min-h-9 items-center rounded-lg border border-border px-3 text-op-xs font-medium text-primary hover:bg-muted/60"
          data-action-id="ventas.ticket.abrir"
          href={ticketHref(venta.id)}
        >
          Abrir ticket
        </Link>
      ),
      align: "right",
      stickyEnd: true,
    },
  ];

  return (
    <div className="space-y-6">
      <AdminPageHeader
        actions={
          <Button
            data-action-clave="1" size="lg"
            data-action-id="ventas.nueva"
            nativeButton={false}
            render={
              <Link
                href={buildAdminHref("/pos", {
                  organizationId,
                  sucursalId,
                  extra: { nueva: "1" },
                })}
              />
            }
          >
            Nueva venta
          </Button>
        }
        description={`${branch.nombre} · ${desde} → ${hasta}. La fecha mostrada es el cobro confirmado; las ventas antiguas usan su fecha de creación.`}
        tabs={
          <AdminNavTabs
            organizationId={organizationId}
            sucursalId={sucursalId}
            tabs={CAJA_VENTAS_TABS}
          />
        }
        title="Historial de ventas"
      />

      <form className="grid grid-cols-2 sm:flex sm:flex-wrap sm:items-end gap-2 rounded-2xl border border-border bg-card p-2.5 shadow-sm w-full min-w-0" method="get">
        <input name="organizationId" type="hidden" value={organizationId} />
        <input name="sucursalId" type="hidden" value={sucursalId} />
        <Field className="w-full sm:w-40">
          <FieldLabel htmlFor="filtro-ventas-desde">Desde</FieldLabel>
          <Input className="min-h-11" defaultValue={desde} id="filtro-ventas-desde" name="desde" type="date" />
        </Field>
        <Field className="w-full sm:w-40">
          <FieldLabel htmlFor="filtro-ventas-hasta">Hasta</FieldLabel>
          <Input className="min-h-11" defaultValue={hasta} id="filtro-ventas-hasta" name="hasta" type="date" />
        </Field>
        <Field className="w-full sm:w-44">
          <FieldLabel htmlFor="filtro-ventas-estado">Estado</FieldLabel>
          <Select className="min-h-11" defaultValue={estado} id="filtro-ventas-estado" name="estado">
            <option value="">Todos</option>
            {ESTADOS.map((value) => <option key={value} value={value}>{ESTADO_LABEL[value]}</option>)}
          </Select>
        </Field>
        <Field className="w-full sm:w-auto sm:min-w-56 sm:flex-1">
          <FieldLabel htmlFor="filtro-ventas-buscar">Buscar cliente</FieldLabel>
          <Input className="min-h-11" defaultValue={q} id="filtro-ventas-buscar" name="q" placeholder="Nombre del cliente" />
        </Field>
        <Button className="col-span-2 min-h-11 rounded-xl w-full sm:w-auto" data-action-id="ventas.filtro.aplicar" type="submit">Filtrar</Button>
      </form>

      {pageRows.length === 0 ? (
        <EmptyState description="Prueba otro rango, estado o búsqueda. Las ventas abiertas también aparecen aquí." title="No hay ventas" />
      ) : (
        <VistaAdaptativa>
          <RegistroList>
            {pageRows.map((venta) => {
              const estadoVenta = estadoVentaDe(venta);
              const cliente = [venta.clienteNombre, venta.clienteApellidoPaterno].filter(Boolean).join(" ") || GLOSARIO.clienteDePaso;
              return (
                <RegistroCard
                  acciones={
                    <Link
                      className="inline-flex min-h-11 items-center rounded-lg border border-border px-3 text-op-xs font-medium text-primary hover:bg-muted/60"
                      data-action-id="ventas.ticket.abrir"
                      href={ticketHref(venta.id)}
                    >
                      Abrir ticket
                    </Link>
                  }
                  badge={<StatusBadge tone={ESTADO_TONE[estadoVenta]}>{ESTADO_LABEL[estadoVenta]}</StatusBadge>}
                  campos={[
                    ...(venta.folio != null ? [{ label: "Folio", value: formatFolioVenta(venta.folio) }] : []),
                    { label: "Cobro", value: `${formatDate(venta.fecha, { timeZone })} · ${formatTime(venta.fecha, { timeZone })}` },
                    ...(venta.vendedorNombre ? [{ label: "Vendedor", value: venta.vendedorNombre }] : []),
                    { label: "Artículos", value: String(venta.articulos) },
                    { label: "Total", value: formatCurrency(Number(venta.total) + Number(venta.propina), { currency }) },
                  ]}
                  key={venta.id}
                  titulo={
                    <Link
                      className="inline-flex min-h-11 items-center hover:text-primary hover:underline font-semibold"
                      href={ticketHref(venta.id)}
                    >
                      {cliente}
                    </Link>
                  }
                />
              );
            })}
          </RegistroList>
          <div className="hidden overflow-hidden rounded-2xl border border-border bg-card shadow-sm md:block">
            <DataTable
              columns={columns}
              minWidth="860px"
              rowKey={(venta) => venta.id}
              rows={pageRows}
            />
          </div>
        </VistaAdaptativa>
      )}

      <Paginacion
        hasMore={hasMore}
        hrefAnterior={page > 1 ? pageHref(page - 1) : null}
        hrefSiguiente={hasMore ? pageHref(page + 1) : null}
        pagina={page}
      />
    </div>
  );
}
