import Link from "next/link";
import { notFound } from "next/navigation";

import { toggleService } from "@/app/admin/servicios/actions";
import { ComisionesManager } from "@/app/admin/servicios/comisiones-manager";
import { InsumosManager } from "@/app/admin/servicios/insumos-manager";
import { ServiceForm } from "@/app/admin/servicios/service-form";
import { DataTable, type DataTableColumn } from "@/components/admin/data-table";
import { FormSheet } from "@/components/admin/form-sheet";
import { AdminNavTabs, CATALOGO_TABS } from "@/components/admin/admin-nav-tabs";
import { AdminCard, AdminPageHeader } from "@/components/admin/page-header";
import { VistaAdaptativa } from "@/components/admin/vista-adaptativa";
import { RegistroCard, RegistroList } from "@/components/admin/registro-lista";
import { ToggleActivo } from "@/components/admin/toggle-activo";
import { EmptyState } from "@/components/empty-state";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel, Input } from "@/components/ui/field";
import { getDatabase } from "@/db/client";
import { getAdminContext, type AdminSearchParams } from "@/lib/admin-context";
import { cargarPantallaServicios } from "@/modules/catalogos/servicios-queries";
import { requireAccessPermission } from "@/lib/auth/authorization";
import { formatCurrency } from "@/lib/format";
import { buildAdminHref, firstParam } from "@/lib/url-context";

export const dynamic = "force-dynamic";

type SearchParams = Promise<AdminSearchParams>;

export default async function ServicesPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const context = await getAdminContext(params, { loadBranches: false });
  if (!context.organization) notFound();
  requireAccessPermission(context.access, "catalogos.ver");
  const organizationId = context.organization.id;
  const db = getDatabase();

  const query = firstParam(params.q) ?? "";
  const editId = firstParam(params.edit);
  const datos = await cargarPantallaServicios(db, { organizationId, query, editId });
  const categories = datos?.categories ?? [];
  const serviceRows = datos?.servicios ?? [];
  const roles = datos?.roles ?? [];
  const editing = datos?.editing
    ? {
        ...datos.editing,
        updatedAt: datos.editing.updatedAt ? new Date(datos.editing.updatedAt) : null,
      }
    : undefined;
  const insumosData = datos?.insumos_data ?? [];
  const insumosDisponibles = datos?.insumos_disponibles ?? [];
  const comisionesData = datos?.comisiones_data ?? [];

  type ServiceRow = (typeof serviceRows)[number];
  const columns: Array<DataTableColumn<ServiceRow>> = [
    {
      id: "clave",
      header: "Clave",
      cell: (service) => <span className="font-mono text-op-xs">{service.clave}</span>,
    },
    { id: "nombre", header: "Nombre", cell: (service) => <span className="font-medium">{service.nombre}</span> },
    {
      id: "categoria",
      header: "Categoría",
      cell: (service) => service.categoriaNombre ?? <span className="text-muted-foreground">—</span>,
      hideBelow: "xl",
    },
    {
      id: "duracion",
      header: "Duración",
      cell: (service) => <span className="text-muted-foreground">{service.duracionMinutos} min</span>,
    },
    {
      id: "precio",
      header: "Precio",
      cell: (service) => <span className="tabular-nums">{formatCurrency(service.precioBase, { currency: context.currency })}</span>,
      align: "right",
    },
    {
      id: "vendidos",
      header: "Vendidos (30 días)",
      cell: (service) => <span className="tabular-nums">{service.vecesVendido}</span>,
      align: "right",
      hideBelow: "lg",
    },
    { id: "estado", header: "Estado", cell: (service) => <StatusBadge active={service.activo} /> },
    {
      id: "acciones",
      header: "Acciones",
      cell: (service) => (
        <div className="flex flex-wrap justify-end gap-2">
          <Link
            className="inline-flex min-h-9 items-center rounded-lg border border-border px-2.5 text-op-xs text-muted-foreground hover:bg-muted/60"
            data-action-id="catalogo.servicios.editar"
            href={buildAdminHref("/servicios", { organizationId, extra: { edit: service.id, q: query || null } })}
          >
            Editar
          </Link>
          <ToggleActivo
            action={toggleService}
            activo={service.activo}
            confirmHint="Dejará de aparecer en la agenda y en el punto de venta."
            entidad="servicio"
            id={service.id}
            nombre={service.nombre}
            organizationId={organizationId}
            telemetryBase="catalogo.servicios"
          />
        </div>
      ),
      align: "right",
      stickyEnd: true,
    },
  ];

  return (
    <div className="space-y-6">
      <AdminPageHeader
        actions={
          <Button nativeButton={false} render={<Link href={buildAdminHref("/categorias-servicios", { organizationId })} />} variant="outline">
            Categorías de servicios
          </Button>
        }
        description="Catálogo de servicios, insumos y comisiones."
        tabs={
          <AdminNavTabs
            organizationId={organizationId}
            tabs={CATALOGO_TABS}
          />
        }
        title="Servicios"
      />

      <form className="flex flex-wrap items-end gap-2 rounded-2xl border border-border bg-card p-2.5" method="get">
        <input name="organizationId" type="hidden" value={organizationId} />
        <Field className="w-full sm:w-auto sm:min-w-56 sm:flex-1">
          <FieldLabel>Buscar</FieldLabel>
          <Input defaultValue={query} key={query} name="q" placeholder="Nombre del servicio" />
        </Field>
        <Button className="rounded-xl" type="submit">Buscar</Button>
      </form>

      <AdminCard
        actions={
          <Button
            data-action-clave="1" size="lg"
            data-action-id="catalogo.servicios.nuevo"
            nativeButton={false}
            render={<Link href={buildAdminHref("/servicios", { organizationId, extra: { nuevo: "1", q: query || null } })} />}
          >
            Nuevo
          </Button>
        }
        description={`${serviceRows.length} resultado(s)`}
        title="Servicios registrados"
      >
        {serviceRows.length === 0 ? (
          <EmptyState description="Crea servicios para el salón: cortes, tratamientos, manicure, etc." title="No hay servicios" />
        ) : (
          <VistaAdaptativa>
            <RegistroList>
              {serviceRows.map((service) => (
                <RegistroCard
                  acciones={
                    <div className="flex flex-wrap gap-2">
                      <Link
                        className="inline-flex min-h-9 items-center rounded-lg border border-border px-2.5 text-op-xs text-muted-foreground hover:bg-muted/60"
                        data-action-id="catalogo.servicios.editar"
                        href={buildAdminHref("/servicios", { organizationId, extra: { edit: service.id, q: query || null } })}
                      >
                        Editar
                      </Link>
                      <ToggleActivo
                        action={toggleService}
                        activo={service.activo}
                        confirmHint="Dejará de aparecer en la agenda y en el punto de venta."
                        entidad="servicio"
                        id={service.id}
                        nombre={service.nombre}
                        organizationId={organizationId}
                        telemetryBase="catalogo.servicios"
                      />
                    </div>
                  }
                  badge={<StatusBadge active={service.activo} />}
                  campos={[
                    ...(service.categoriaNombre ? [{ label: "Categoría", value: service.categoriaNombre }] : []),
                    { label: "Duración", value: `${service.duracionMinutos} min` },
                    { label: "Precio", value: formatCurrency(service.precioBase, { currency: context.currency }) },
                    { label: "Vendidos (30 días)", value: String(service.vecesVendido) },
                  ]}
                  key={service.id}
                  subtitulo={<span className="font-mono">{service.clave}</span>}
                  titulo={service.nombre}
                />
              ))}
            </RegistroList>
            <DataTable
              className="hidden md:block"
              columns={columns}
              minWidth="760px"
              rowKey={(service) => service.id}
              rows={serviceRows}
            />
          </VistaAdaptativa>
        )}
      </AdminCard>
      {editing || firstParam(params.nuevo) === "1" ? (
        <FormSheet
          closeHref={buildAdminHref("/servicios", { organizationId, extra: { q: query || null } })}
          description={editing ? "Ajusta datos, insumos y comisiones del servicio." : "Crea un servicio para agendarlo y cobrarlo."}
          title={editing ? "Editar servicio" : "Nuevo servicio"}
          wide
        >
          <ServiceForm categories={categories} initial={editing} key={`${editing?.id ?? "nuevo"}-${editing?.updatedAt?.getTime() ?? ""}`} organizationId={organizationId} />
          {editing ? (
            <InsumosManager disponibles={insumosDisponibles} insumos={insumosData} organizationId={organizationId} servicioId={editing.id} />
          ) : null}
          {editing ? (
            <ComisionesManager comisiones={comisionesData} organizationId={organizationId} roles={roles} servicioId={editing.id} />
          ) : null}
        </FormSheet>
      ) : null}
    </div>
  );
}
