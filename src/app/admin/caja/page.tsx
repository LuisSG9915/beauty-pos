import { notFound } from "next/navigation";

import { AperturaCajaForm } from "@/app/admin/caja/apertura-caja-form";
import { CierreCajaForm } from "@/app/admin/caja/cierre-caja-form";
import { MovimientoCajaForm } from "@/app/admin/caja/movimiento-caja-form";
import { PoliticaCajaToggle } from "@/app/admin/caja/politica-caja-toggle";
import { AdminNavTabs, CAJA_VENTAS_TABS } from "@/components/admin/admin-nav-tabs";
import { AdminCard, AdminPageHeader } from "@/components/admin/page-header";
import { CorteCard } from "@/components/admin/corte-card";
import { TarjetaGananciaNeta } from "@/components/admin/tarjeta-ganancia-neta";
import { EmptyState } from "@/components/empty-state";
import { getDatabase } from "@/db/client";
import { getAdminContext, type AdminSearchParams } from "@/lib/admin-context";
import { hasPermission, requireAccessPermission } from "@/lib/auth/authorization";
import { formatCurrency, formatDate, formatTime, todayDateInput } from "@/lib/format";
import { leerViewportPreference } from "@/lib/viewport-preference";
import { cargarPantallaCaja } from "@/modules/caja/queries";
import { dayBoundsUtc } from "@/modules/agenda";
import { obtenerGananciaNetaPeriodo } from "@/modules/reportes/queries";

export const dynamic = "force-dynamic";

type SearchParams = Promise<AdminSearchParams>;

const num = (v: string | number | null | undefined) => Number(v ?? 0);

export default async function CajaPage({ searchParams }: { searchParams: SearchParams }) {
  const context = await getAdminContext(await searchParams);
  const { organization, branch, timeZone, currency } = context;
  if (!organization || !branch) notFound();
  requireAccessPermission(context.access, "caja.ver");
  const puedeFinancieros = hasPermission(context.access, "reportes.financieros");
  const viewport = await leerViewportPreference();
  const detalleAbierto = viewport !== "movil";

  const db = getDatabase();

  const hoyKey = todayDateInput(timeZone);
  const boundsHoy = dayBoundsUtc(hoyKey, timeZone);
  const desdeHoy = boundsHoy?.iniciaAt ?? new Date();
  const hastaHoy = boundsHoy?.terminaAt ?? new Date();

  const [data, gananciaHoy] = await Promise.all([
    cargarPantallaCaja(db, { organizacionId: organization.id, sucursalId: branch.id }),
    puedeFinancieros
      ? obtenerGananciaNetaPeriodo({
          organizacionId: organization.id,
          sucursalId: branch.id,
          desde: desdeHoy,
          hasta: hastaHoy,
        })
      : Promise.resolve(null),
  ]);

  const sucursalRow = { exigirCorteParaCobrar: data?.exigirCorteParaCobrar ?? false };
  const corteAbierto = data?.corteAbierto ?? null;
  const medios = data?.medios ?? [];
  const historial = data?.historial ?? [];
  const movimientosTurno = data?.movimientosTurno ?? [];
  const ventasDelCorte = { count: data?.ventasDelCorte ?? 0 };

  const fmt = (v: string | number | null | undefined) => formatCurrency(num(v), { currency });

  return (
    <div className="flex flex-col gap-6">
      <AdminPageHeader
        description={`${branch.nombre} · cierre ciego por turno`}
        tabs={
          <AdminNavTabs
            organizationId={organization.id}
            sucursalId={branch.id}
            tabs={CAJA_VENTAS_TABS}
          />
        }
        title="Caja"
      />

      {hasPermission(context.access, "caja.configurar") ? (
        <PoliticaCajaToggle
          exigir={sucursalRow?.exigirCorteParaCobrar ?? false}
          organizationId={organization.id}
          sucursalId={branch.id}
        />
      ) : null}

      {gananciaHoy ? (
        <div className="order-last lg:order-none">
          <TarjetaGananciaNeta
            currency={currency}
            detalleAbierto={detalleAbierto}
            ganancia={gananciaHoy}
            subtitulo="Ventas cobradas menos comisiones del equipo y gastos del día en esta sucursal."
            titulo="Tu Ganancia Real de Hoy (Caja Neta)"
            variante="compacta"
          />
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
        {corteAbierto ? (
          <div className="space-y-6 self-start">
            <AdminCard
              animate
              description={`Abierta ${formatDate(corteAbierto.createdAt, { timeZone })} ${formatTime(corteAbierto.createdAt, { timeZone })} · Fondo ${fmt(corteAbierto.fondoInicial)} · ${ventasDelCorte.count} venta(s) cobrada(s)`}
              title="Caja abierta — conteo del turno"
            >
              <CierreCajaForm corteId={corteAbierto.id} currency={currency} medios={medios} organizationId={organization.id} />
            </AdminCard>

            <AdminCard
              animate
              description="Entradas, retiros, gastos, depósitos y ajustes del turno (solo efectivo)."
              title="Movimientos de caja"
            >
              <MovimientoCajaForm
                mediosEfectivo={medios.filter((m) => m.categoria === "efectivo")}
                organizationId={organization.id}
                sucursalId={branch.id}
              />
              {movimientosTurno.length > 0 ? (
                <ul className="mt-4 space-y-2">
                  {movimientosTurno.map((mov, index) => (
                    <li
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border px-4 py-2.5 text-sm anim-entrada"
                      key={mov.id}
                      style={{ animationDelay: `${Math.min(index, 8) * 30}ms` }}
                    >
                      <div className="min-w-0">
                        <p className="font-medium capitalize text-foreground">{mov.tipo}</p>
                        <p className="text-op-xs text-muted-foreground">
                          {formatTime(mov.createdAt, { timeZone })} · {mov.medioNombre} · {mov.usuarioNombre}
                          {mov.notas ? ` · ${mov.notas}` : ""}
                        </p>
                      </div>
                      <span
                        className={`tabular-nums font-semibold ${
                          mov.tipo === "entrada" || (mov.tipo === "ajuste" && num(mov.monto) > 0)
                            ? "text-success"
                            : "text-destructive"
                        }`}
                      >
                        {mov.tipo === "entrada" || mov.tipo === "ajuste"
                          ? (num(mov.monto) > 0 ? "+" : "") + fmt(mov.monto)
                          : `-${fmt(mov.monto)}`}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </AdminCard>
          </div>
        ) : (
          <AdminCard animate className="self-start" description="Registra el fondo inicial para empezar a asociar ventas." title="Abrir caja">
            <AperturaCajaForm organizationId={organization.id} sucursalId={branch.id} />
          </AdminCard>
        )}

        <AdminCard animate className="self-start" description="Auditoría de arqueo ciego: esperado vs. contado físico por medio de pago." title="Cortes recientes">
          {historial.length === 0 ? (
            <EmptyState description="Aquí aparecerán los cortes cerrados con su reporte de discrepancias y arqueo." title="Sin cortes aún" />
          ) : (
            <div className="space-y-4">
              {historial.map((corte, index) => (
                <CorteCard
                  key={corte.id}
                  corte={corte}
                  currency={currency}
                  timeZone={timeZone}
                  esPrimero={index === 0}
                  animDelay={`${Math.min(index, 8) * 30}ms`}
                  viewport={viewport}
                />
              ))}
            </div>
          )}
        </AdminCard>
      </div>
    </div>
  );
}
