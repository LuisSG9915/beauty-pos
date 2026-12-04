import { notFound, redirect } from "next/navigation";

import { CompraDetalle, type CompraLineaVista } from "@/app/admin/compras/[id]/compra-detalle";
import { AdminPageHeader } from "@/components/admin/page-header";
import { getDatabase } from "@/db/client";
import { canAccessBranch, hasPermission, requireAccessPermission } from "@/lib/auth/authorization";
import type { CompraEstado } from "@/db/schema/compras";
import { getAdminContext, type AdminSearchParams } from "@/lib/admin-context";
import { cargarCompraDetalle } from "@/modules/compras/queries";
import { getAi } from "@/lib/ia/cliente";
import { urlMedio } from "@/lib/media";
import { buildAdminHref, firstParam } from "@/lib/url-context";

export const dynamic = "force-dynamic";

type SearchParams = Promise<AdminSearchParams>;
type Params = Promise<{ id: string }>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;


/**
 * Detalle de la compra (plan 10): foto del ticket a la izquierda (escritorio)
 * o colapsable (móvil), datos del documento, líneas editables con
 * emparejamiento de producto y la recepción que da entrada al inventario.
 * `?analizar=1` (llega desde "Nueva compra") dispara la lectura con IA al
 * montar el cliente.
 */
export default async function CompraDetallePage({
  params,
  searchParams,
}: {
  params: Params;
  searchParams: SearchParams;
}) {
  const [{ id }, paramsQ] = await Promise.all([params, searchParams]);
  const context = await getAdminContext(paramsQ);
  const { organization, organizationId } = context;

  if (!organization) notFound();
  requireAccessPermission(context.access, "compras.ver");
  if (!UUID_RE.test(id)) notFound();

  const db = getDatabase();
  // Cabecera + líneas + catálogos auxiliares en UNA sola consulta SQL (antes
  // 6 consultas en 2 rondas secuenciales).
  const datos = await cargarCompraDetalle(db, { organizacionId: organization.id, compraId: id });
  const compra = datos?.compra
    ? {
        ...datos.compra,
        recibidaAt: datos.compra.recibidaAt ? new Date(datos.compra.recibidaAt) : null,
        createdAt: new Date(datos.compra.createdAt),
      }
    : null;

  if (!compra) notFound();
  // La compra pertenece a una sucursal: fuera del alcance del usuario no se ve.
  if (!canAccessBranch(context.access, compra.sucursalId)) {
    redirect(buildAdminHref("/compras", { organizationId }));
  }

  const lineas: CompraLineaVista[] = (datos?.lineas ?? []).map((l) => ({
    ...l,
    descripcion: l.descripcion ?? "",
    origen: l.origen ?? "manual",
  }));
  const proveedoresOrg = datos?.proveedores ?? [];
  const productosOrg = datos?.productos ?? [];
  const categories = datos?.categorias ?? [];
  const units = datos?.unidades ?? [];

  const sucursalNombre =
    context.branches.find((sucursal) => sucursal.id === compra.sucursalId)?.nombre ?? "";

  // Dudas ya enriquecidas por el post-proceso (incluye renglones descartados).
  const analisis = compra.analisisIa as { dudas?: unknown } | null;
  const dudas = Array.isArray(analisis?.dudas)
    ? (analisis!.dudas as unknown[]).filter((duda): duda is string => typeof duda === "string")
    : [];

  const autoAnalizar =
    firstParam(paramsQ.analizar) === "1" && compra.estado === "borrador" && Boolean(compra.medioClaveR2);

  return (
    <div className="space-y-6">
      <AdminPageHeader
        breadcrumbs={[
          {
            label: "Compras",
            href: buildAdminHref("/compras", { organizationId, sucursalId: compra.sucursalId }),
          },
          { label: compra.folio ? `Folio ${compra.folio}` : "Detalle de compra" },
        ]}
        description={`${sucursalNombre} · revisa el ticket, empareja las líneas y registra lo que llegó.`}
        title="Detalle de compra"
      />
      <CompraDetalle
        autoAnalizar={autoAnalizar}
        capturaIa={Boolean(getAi())}
        categories={categories}
        compra={{
          id: compra.id,
          sucursalId: compra.sucursalId,
          estado: compra.estado as CompraEstado,
          proveedorId: compra.proveedorId,
          proveedorNombre: compra.proveedorNombre,
          proveedorTexto: compra.proveedorTexto,
          folio: compra.folio,
          fechaCompra: compra.fechaCompra,
          totalTicket: compra.totalTicket,
          totalCalculado: compra.totalCalculado,
          medioUrl: compra.medioClaveR2 ? urlMedio(compra.medioClaveR2) : null,
          analisisError: compra.analisisError,
          observaciones: compra.observaciones,
          actualizarCostos: compra.actualizarCostos,
          recibidaPorNombre: compra.recibidaPorNombre,
          recibidaAt: compra.recibidaAt?.toISOString() ?? null,
          creadaAt: compra.createdAt.toISOString(),
          dudas,
        }}
        currency={context.currency}
        lineas={lineas}
        organizacionId={organization.id}
        puedeEditar={hasPermission(context.access, "compras.editar")}
        // El alta rápida exige `catalogos.editar` (plan 03); sin él el
        // combobox solo permite emparejar productos existentes.
        puedeCrearProducto={hasPermission(context.access, "catalogos.editar")}
        puedeRecibir={hasPermission(context.access, "compras.recibir")}
        productos={productosOrg}
        proveedores={proveedoresOrg}
        sucursalId={compra.sucursalId}
        units={units}
      />
    </div>
  );
}
