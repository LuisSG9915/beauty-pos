import { Download, Upload, UserPlus, Users } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";

import { AdminPageHeader } from "@/components/admin/page-header";
import { StatCard, StatCardGrid } from "@/components/admin/stat-card";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel, Input, Select } from "@/components/ui/field";
import { getDatabase } from "@/db/client";
import { getAdminContext, type AdminSearchParams } from "@/lib/admin-context";
import { cargarPantallaClientes } from "@/modules/clientes/queries";
import { hasPermission, requireAccessPermission } from "@/lib/auth/authorization";
import { firstParam } from "@/lib/url-context";
import { leerViewportPreference } from "@/lib/viewport-preference";
import { ClientesList } from "./clientes-list";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 25;

type SearchParams = Promise<AdminSearchParams>;

export default async function ClientsPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const context = await getAdminContext(params, { loadBranches: false });
  if (!context.organization) notFound();
  requireAccessPermission(context.access, "clientes.ver");
  const organizationId = context.organization.id;
  const puedeEditar = hasPermission(context.access, "clientes.editar");
  const puedeExportar = hasPermission(context.access, "clientes.exportar");
  const db = getDatabase();

  const query = firstParam(params.q) ?? "";
  const sortParam = firstParam(params.sort);
  const directionParam = firstParam(params.direction);
  const pagina = Math.max(1, Number.parseInt(firstParam(params.pagina) ?? "1", 10) || 1);

  const inicioMes = new Date();
  inicioMes.setDate(1);
  inicioMes.setHours(0, 0, 0, 0);

  const editId = firstParam(params.edit);

  // Una sola ronda SQL: KPIs + conteo filtrado + página de clientes (con sus
  // enriquecimientos como subselects) + el cliente en edición cuando ?edit=
  // viene presente. Antes eran 4 consultas repartidas en 2 rondas; cada
  // consulta paralela abre una conexión fría al pool (~60 ms handshake +
  // ~100 ms RT).
  const data = await cargarPantallaClientes(db, {
    organizacionId: organizationId,
    query,
    sortParam,
    directionParam,
    pagina,
    pageSize: PAGE_SIZE,
    inicioMes,
    editId,
  });
  const kpi = data?.stats ?? { total: 0, conTelefono: 0, conCorreo: 0, nuevosMes: 0 };
  const totalFiltrado = Number(data?.totalFiltrado ?? kpi.total);
  const totalPaginas = Math.max(1, Math.ceil(totalFiltrado / PAGE_SIZE));
  const paginaActual = Math.min(pagina, totalPaginas);
  const clientRows = data?.clientes ?? [];

  const editingClient = data?.editingClient
    ? {
        id: data.editingClient.id,
        organizacionId: data.editingClient.organizacion_id,
        nombre: data.editingClient.nombre,
        apellidoPaterno: data.editingClient.apellido_paterno,
        apellidoMaterno: data.editingClient.apellido_materno,
        telefono: data.editingClient.telefono,
        correo: data.editingClient.correo,
        fechaNacimiento: data.editingClient.fecha_nacimiento,
        notasOperativas: data.editingClient.notas_operativas,
        rfc: data.editingClient.rfc,
        razonSocial: data.editingClient.razon_social,
        codigoPostalFiscal: data.editingClient.codigo_postal_fiscal,
        regimenFiscal: data.editingClient.regimen_fiscal,
        usoCfdi: data.editingClient.uso_cfdi,
        updatedAt: data.editingClient.updated_at ? new Date(data.editingClient.updated_at) : null,
      }
    : undefined;
  const modoNuevo = firstParam(params.nuevo) === "1";
  const modoImportar = firstParam(params.importar) === "1";

  const viewport = await leerViewportPreference();

  return (
    <div className="space-y-6">
      <AdminPageHeader
        actions={
          <>
            {puedeExportar ? (
              <Button
                data-action-id="clientes.exportar"
                nativeButton={false}
                render={<a download href={`/admin/clientes/export?organizationId=${organizationId}`} />}
                variant="outline"
              >
                <Download aria-hidden="true" />
                Exportar
              </Button>
            ) : null}
            {puedeEditar ? (
              <Button
                data-action-id="clientes.importar"
                nativeButton={false}
                render={<Link href={`/admin/clientes?organizationId=${organizationId}&importar=1`} prefetch={false} />}
                variant="outline"
              >
                <Upload aria-hidden="true" />
                Importar
              </Button>
            ) : null}
            {puedeEditar ? (
              <Button
                data-action-clave="1"
                data-action-id="clientes.nuevo"
                nativeButton={false}
                render={<Link href={`/admin/clientes?organizationId=${organizationId}&nuevo=1`} prefetch={false} />}
                size="lg"
              >
                <UserPlus aria-hidden="true" />
                Nuevo cliente
              </Button>
            ) : null}
          </>
        }
        description="Contactos, historial y expedientes de tu salón."
        title="Clientes"
      />

      <StatCardGrid>
        <StatCard icon={Users} label="Clientes registrados" value={kpi.total} />
        <StatCard hint="Altas desde el día 1" label="Nuevos este mes" value={kpi.nuevosMes} />
        <StatCard hint="Listos para confirmar citas" label="Con teléfono" value={kpi.conTelefono} />
        <StatCard hint="A quienes puedes escribir" label="Con correo" value={kpi.conCorreo} />
      </StatCardGrid>

      <form className="flex flex-col sm:flex-row flex-wrap items-stretch sm:items-end gap-2 w-full min-w-0" method="get">
        <input name="organizationId" type="hidden" value={organizationId} />
        <Field className="w-full sm:w-auto sm:min-w-56 sm:flex-1">
          <FieldLabel htmlFor="buscar-clientes">Buscar</FieldLabel>
          <Input id="buscar-clientes" defaultValue={query} key={query} name="q" placeholder="Nombre, teléfono o correo" />
        </Field>
        <div className="flex items-center gap-2">
          <Button className="min-h-11" type="submit" variant="secondary">Buscar</Button>
          {query ? (
            <Button className="min-h-11" nativeButton={false} render={<Link href={`/admin/clientes?organizationId=${organizationId}`} prefetch={false} />} variant="ghost">
              Limpiar
            </Button>
          ) : null}
        </div>
        <details className="w-full">
          <summary className="cursor-pointer list-none text-sm font-medium text-muted-foreground hover:text-primary">
            Cambiar el orden de la lista
          </summary>
          <div className="mt-3 grid grid-cols-1 max-w-md gap-3 sm:grid-cols-2">
            <Field>
              <FieldLabel>Orden</FieldLabel>
              <Select defaultValue={sortParam ?? "nombre"} key={sortParam ?? "nombre"} name="sort">
                <option value="nombre">Por nombre</option>
                <option value="createdAt">Más recientes</option>
              </Select>
            </Field>
            <Field>
              <FieldLabel>Dirección</FieldLabel>
              <Select defaultValue={directionParam ?? "asc"} key={directionParam ?? "asc"} name="direction">
                <option value="asc">Ascendente</option>
                <option value="desc">Descendente</option>
              </Select>
            </Field>
          </div>
        </details>
      </form>

      <ClientesList
        rows={clientRows}
        organizationId={organizationId}
        paginaActual={paginaActual}
        totalPaginas={totalPaginas}
        totalFiltrado={totalFiltrado}
        puedeEditar={puedeEditar}
        timeZone={context.timeZone}
        currency={context.currency}
        query={query}
        modoNuevo={modoNuevo}
        editingClient={editingClient}
        modoImportar={modoImportar}
        viewport={viewport}
      />
    </div>
  );
}