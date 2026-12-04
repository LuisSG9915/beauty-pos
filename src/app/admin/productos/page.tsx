import Link from "next/link";
import { notFound } from "next/navigation";

import { toggleProduct } from "@/app/admin/productos/actions";
import { ProductForm } from "@/app/admin/productos/product-form";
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
import { Field, FieldLabel, Input, Select } from "@/components/ui/field";
import { getDatabase } from "@/db/client";
import { getAdminContext, type AdminSearchParams } from "@/lib/admin-context";
import { cargarPantallaProductos } from "@/modules/catalogos/productos-queries";
import { hasPermission, requireAccessPermission } from "@/lib/auth/authorization";
import { formatCurrency, formatDate, formatQuantity } from "@/lib/format";
import { getAi } from "@/lib/ia/cliente";
import { buildAdminHref, firstParam } from "@/lib/url-context";

export const dynamic = "force-dynamic";

type SearchParams = Promise<AdminSearchParams>;

const TIPO_LABEL: Record<string, string> = { producto: "Producto", insumo: "Insumo", ambos: "Ambos" };

/** Margen sobre el precio de venta ((precio - costo) / precio) en porcentaje. */
function margenPorcentaje(costo: string, precioVenta: string): number | null {
  const precio = Number(precioVenta);
  if (!Number.isFinite(precio) || precio <= 0) return null;
  return ((precio - Number(costo)) / precio) * 100;
}

/** Semáforo de stock: agotado en cero, bajo en/bajo el mínimo, disponible arriba. */
function stockSemaforo(stock: number, minimo: number) {
  if (stock <= 0) return { label: "🔴 Agotado (0)", tone: "destructive" as const };
  if (stock <= minimo) return { label: `🟡 Bajo (${formatQuantity(stock)})`, tone: "warning" as const };
  return { label: `🟢 ${formatQuantity(stock)} disp.`, tone: "success" as const };
}

export default async function ProductsPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const context = await getAdminContext(params, { loadBranches: false });
  if (!context.organization) notFound();
  requireAccessPermission(context.access, "catalogos.ver");
  // Costos, márgenes y últimas compras solo salen del servidor con
  // `reportes.financieros`; el resto de roles ve precio y stock.
  const puedeVerFinanzas = hasPermission(context.access, "reportes.financieros");
  const organizationId = context.organization.id;
  const db = getDatabase();

  const query = firstParam(params.q) ?? "";
  const tipo = firstParam(params.tipo) ?? "";
  const categoriaId = firstParam(params.categoriaId) ?? "";
  const estado = firstParam(params.estado) ?? "";
  const editId = firstParam(params.edit);

  const datos = await cargarPantallaProductos(db, { organizationId, query, tipo, categoriaId, estado, editId });
  const categories = datos?.categories ?? [];
  const units = datos?.units ?? [];
  const productRows = datos?.productos ?? [];
  const editing = datos?.editing
    ? {
        ...datos.editing,
        updatedAt: datos.editing.updatedAt ? new Date(datos.editing.updatedAt) : null,
      }
    : undefined;
  const editingData = editing
    ? {
        id: editing.id,
        organizacionId: editing.organizacionId,
        categoriaId: editing.categoriaId,
        unidadMedidaId: editing.unidadMedidaId,
        sku: editing.sku,
        codigoBarras: editing.codigoBarras,
        nombre: editing.nombre,
        descripcion: editing.descripcion,
        tipo: editing.tipo,
        costo: puedeVerFinanzas ? editing.costo : "0",
        precioVenta: editing.precioVenta,
        stockMinimo: editing.stockMinimo,
        visiblePos: editing.visiblePos,
        imagenClaveR2: editing.imagenClaveR2,
      }
    : undefined;

  const ultimasCompras = puedeVerFinanzas
    ? (datos?.ultimas_compras ?? []).map((fila) => ({
        proveedor: fila.proveedorNombre ?? fila.proveedorTexto ?? "Sin proveedor",
        fecha: formatDate(fila.fechaCompra ?? (fila.recibidaAt ? new Date(fila.recibidaAt) : null), { timeZone: context.timeZone }),
        cantidad: formatQuantity(fila.cantidadRecibida ?? fila.cantidad),
        costo: formatCurrency(fila.costoUnitario, { currency: context.currency }),
      }))
    : [];

  const preserved = { q: query || null, tipo: tipo || null, categoriaId: categoriaId || null, estado: estado || null };
  const hasFilters = Boolean(query || tipo || categoriaId || estado);

  type ProductRow = (typeof productRows)[number];
  const columns: Array<DataTableColumn<ProductRow>> = [
    {
      id: "clave",
      header: "Clave",
      cell: (product) => <span className="font-mono text-op-xs">{product.sku}</span>,
    },
    { id: "nombre", header: "Nombre", cell: (product) => <span className="font-medium">{product.nombre}</span> },
    {
      id: "categoria",
      header: "Categoría",
      cell: (product) => product.categoriaNombre ?? <span className="text-muted-foreground">—</span>,
      hideBelow: "xl",
    },
    {
      id: "tipo",
      header: "Tipo",
      cell: (product) => (
        <span className="rounded-full bg-muted/60 px-2.5 py-1 text-op-xs text-muted-foreground">
          {TIPO_LABEL[product.tipo] ?? product.tipo}
        </span>
      ),
      hideBelow: "lg",
    },
    ...(puedeVerFinanzas
      ? [
          {
            id: "costo",
            header: "Costo",
            cell: (product: ProductRow) => <span className="tabular-nums">{formatCurrency(product.costo, { currency: context.currency })}</span>,
            align: "right",
            hideBelow: "lg",
          } satisfies DataTableColumn<ProductRow>,
        ]
      : []),
    {
      id: "precio",
      header: "Precio",
      cell: (product) => <span className="tabular-nums">{formatCurrency(product.precioVenta, { currency: context.currency })}</span>,
      align: "right",
    },
    ...(puedeVerFinanzas
      ? [
          {
            id: "margen",
            header: "Margen",
            cell: (product: ProductRow) => {
              const margen = margenPorcentaje(product.costo, product.precioVenta);
              return margen === null ? (
                <span className="text-muted-foreground">—</span>
              ) : (
                <span className="tabular-nums">{Math.round(margen)}%</span>
              );
            },
            align: "right",
            hideBelow: "lg",
          } satisfies DataTableColumn<ProductRow>,
        ]
      : []),
    {
      id: "stock",
      header: "Stock total",
      cell: (product) => {
        const estado = stockSemaforo(Number(product.stockTotal), Number(product.stockMinimo));
        return <StatusBadge tone={estado.tone}>{estado.label}</StatusBadge>;
      },
      align: "right",
    },
    {
      id: "pos",
      header: "En POS",
      cell: (product) =>
        product.visiblePos ? "Sí" : <span className="text-muted-foreground">No</span>,
      hideBelow: "xl",
    },
    { id: "estado", header: "Estado", cell: (product) => <StatusBadge active={product.activo} /> },
    {
      id: "acciones",
      header: "Acciones",
      cell: (product) => (
        <div className="flex flex-wrap justify-end gap-2">
          <Link
            className="inline-flex min-h-9 items-center rounded-lg border border-border px-2.5 text-op-xs text-muted-foreground hover:bg-muted/60"
            data-action-id="catalogo.productos.editar"
            href={buildAdminHref("/productos", { organizationId, extra: { ...preserved, edit: product.id } })}
          >
            Editar
          </Link>
          <ToggleActivo
            action={toggleProduct}
            activo={product.activo}
            confirmHint="Dejará de aparecer en el punto de venta."
            entidad="producto"
            id={product.id}
            nombre={product.nombre}
            organizationId={organizationId}
            telemetryBase="catalogo.productos"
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
          <>
            <Button nativeButton={false} render={<Link href={buildAdminHref("/categorias-productos", { organizationId })} />} variant="outline">
              Categorías
            </Button>
            <Button nativeButton={false} render={<Link href={buildAdminHref("/unidades-medida", { organizationId })} />} variant="outline">
              Unidades
            </Button>
            <Button
              data-action-clave="1"
              data-action-id="catalogo.productos.nuevo"
              nativeButton={false}
              render={<Link href={buildAdminHref("/productos", { organizationId, extra: { ...preserved, nuevo: "1" } })} />}
              size="lg"
            >
              Nuevo
            </Button>
          </>
        }
        description="Productos vendibles e insumos consumidos por los servicios."
        tabs={
          <AdminNavTabs
            organizationId={organizationId}
            tabs={CATALOGO_TABS}
          />
        }
        title="Productos e insumos"
      />

      <form className="grid grid-cols-2 sm:flex sm:flex-wrap sm:items-end gap-2 rounded-2xl border border-border bg-card p-2.5" method="get">
        <input name="organizationId" type="hidden" value={organizationId} />
        <Field className="col-span-2 w-full sm:w-auto sm:min-w-56 sm:flex-1">
          <FieldLabel>Buscar</FieldLabel>
          <Input defaultValue={query} key={query} name="q" placeholder="Nombre, clave o código de barras" />
        </Field>
        <Field className="w-full sm:w-40">
          <FieldLabel>Tipo</FieldLabel>
          <Select defaultValue={tipo} name="tipo">
            <option value="">Todos</option>
            <option value="producto">Producto</option>
            <option value="insumo">Insumo</option>
            <option value="ambos">Ambos</option>
          </Select>
        </Field>
        <Field className="w-full sm:w-48">
          <FieldLabel>Categoría</FieldLabel>
          <Select defaultValue={categoriaId} name="categoriaId">
            <option value="">Todas</option>
            {categories.map((category) => (
              <option key={category.id} value={category.id}>
                {category.nombre}
              </option>
            ))}
          </Select>
        </Field>
        <Field className="col-span-2 w-full sm:w-40">
          <FieldLabel>Estado</FieldLabel>
          <Select defaultValue={estado} name="estado">
            <option value="">Todos</option>
            <option value="activo">Activos</option>
            <option value="oculto">Ocultos</option>
          </Select>
        </Field>
        <Button className="col-span-2 min-h-11 rounded-xl w-full sm:w-auto" type="submit">Filtrar</Button>
        {hasFilters ? (
          <Button className="col-span-2 min-h-11 rounded-xl w-full sm:w-auto" nativeButton={false} render={<Link href={buildAdminHref("/productos", { organizationId })} />} variant="outline">
            Limpiar
          </Button>
        ) : null}
      </form>

      {hasFilters ? (
        <div className="flex flex-wrap items-center gap-2 text-op-xs text-muted-foreground">
          <span>Filtros activos:</span>
          {query ? <span className="rounded-full bg-muted/60 px-2.5 py-1">Búsqueda: {query}</span> : null}
          {tipo ? <span className="rounded-full bg-muted/60 px-2.5 py-1">Tipo: {TIPO_LABEL[tipo] ?? tipo}</span> : null}
          {categoriaId ? (
            <span className="rounded-full bg-muted/60 px-2.5 py-1">
              Categoría: {categories.find((category) => category.id === categoriaId)?.nombre ?? categoriaId}
            </span>
          ) : null}
          {estado ? <span className="rounded-full bg-muted/60 px-2.5 py-1">Estado: {estado}</span> : null}
        </div>
      ) : null}

      <AdminCard
        actions={
          <Button
            nativeButton={false}
            render={<Link href={buildAdminHref("/productos", { organizationId, extra: { ...preserved, nuevo: "1" } })} />}
            variant="outline"
          >
            Nuevo
          </Button>
        }
        description={`${productRows.length} resultado(s)`}
        title="Productos registrados"
      >
        {productRows.length === 0 ? (
          <EmptyState description="Registra productos que vendes e insumos que consumes en los servicios." title="No hay productos" />
        ) : (
          <VistaAdaptativa>
            <RegistroList>
              {productRows.map((product) => {
                const semaforo = stockSemaforo(Number(product.stockTotal), Number(product.stockMinimo));
                const margen = margenPorcentaje(product.costo, product.precioVenta);
                return (
                  <RegistroCard
                    acciones={
                      <div className="flex flex-wrap gap-2">
                        <Link
                          className="inline-flex min-h-9 items-center rounded-lg border border-border px-2.5 text-op-xs text-muted-foreground hover:bg-muted/60"
                          data-action-id="catalogo.productos.editar"
                          href={buildAdminHref("/productos", { organizationId, extra: { ...preserved, edit: product.id } })}
                        >
                          Editar
                        </Link>
                        <ToggleActivo
                          action={toggleProduct}
                          activo={product.activo}
                          confirmHint="Dejará de aparecer en el punto de venta."
                          entidad="producto"
                          id={product.id}
                          nombre={product.nombre}
                          organizationId={organizationId}
                          telemetryBase="catalogo.productos"
                        />
                      </div>
                    }
                    badge={
                      <div className="flex flex-col items-end gap-1">
                        <StatusBadge tone={semaforo.tone}>{semaforo.label}</StatusBadge>
                        {product.activo ? null : <StatusBadge active={false} />}
                      </div>
                    }
                    campos={[
                      {
                        label: "Precio",
                        value: (
                          <span className="font-bold tabular-nums text-primary">
                            {formatCurrency(product.precioVenta, { currency: context.currency })}
                          </span>
                        ),
                      },
                      ...(product.categoriaNombre ? [{ label: "Categoría", value: product.categoriaNombre }] : []),
                      ...(puedeVerFinanzas
                        ? [
                            { label: "Costo", value: formatCurrency(product.costo, { currency: context.currency }) },
                            ...(margen !== null ? [{ label: "Margen", value: `${Math.round(margen)}%` }] : []),
                          ]
                        : []),
                      { label: "En el punto de venta", value: product.visiblePos ? "Sí" : "No" },
                    ]}
                    key={product.id}
                    subtitulo={<span className="font-mono">{product.sku} · {TIPO_LABEL[product.tipo] ?? product.tipo}</span>}
                    titulo={product.nombre}
                  />
                );
              })}
            </RegistroList>
            <DataTable
              className="hidden md:block"
              columns={columns}
              minWidth="980px"
              rowKey={(product) => product.id}
              rows={productRows}
            />
          </VistaAdaptativa>
        )}
      </AdminCard>
      {editing || firstParam(params.nuevo) === "1" ? (
        <FormSheet
          closeHref={buildAdminHref("/productos", { organizationId, extra: preserved })}
          description={editing ? "Ajusta los datos del producto o insumo." : "Registra un producto vendible o un insumo."}
          title={editing ? "Editar producto" : "Nuevo producto"}
          wide
        >
          <ProductForm capturaIa={Boolean(getAi())} categories={categories} initial={editingData} key={`${editing?.id ?? "nuevo"}-${editing?.updatedAt?.getTime() ?? ""}`} organizationId={organizationId} puedeVerFinanzas={puedeVerFinanzas} ultimasCompras={ultimasCompras} units={units} />
        </FormSheet>
      ) : null}
    </div>
  );
}
