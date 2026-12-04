import Link from "next/link";

import { MiDiaBoard, type MiDiaCita } from "@/app/admin/mi-dia/mi-dia-board";
import { AdminPageHeader } from "@/components/admin/page-header";
import { EmptyState } from "@/components/empty-state";
import { Button } from "@/components/ui/button";
import { getDatabase } from "@/db/client";
import { getAdminContext } from "@/lib/admin-context";
import { hasPermission, requireAccessPermission } from "@/lib/auth/authorization";
import { todayDateInput } from "@/lib/format";
import { GLOSARIO } from "@/lib/glosario";
import { buildAdminHref } from "@/lib/url-context";
import { dayBoundsUtc } from "@/modules/agenda";
import { cargarMiDia } from "@/modules/mi-dia/queries";
import { conAlergias } from "@/modules/expedientes/alergias";

export const dynamic = "force-dynamic";

type SearchParams = Promise<{
  organizationId?: string | string[];
  sucursalId?: string | string[];
}>;

/**
 * Vista personal del estilista: solo las citas asignadas al usuario logueado
 * en la sucursal activa, con su resumen de propinas y comisiones del día.
 */
export default async function MiDiaPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const context = await getAdminContext(params);
  const { user, organization, branch, organizationId, timeZone, currency } = context;

  if (!organization) {
    return (
      <div className="space-y-6">
        <AdminPageHeader
          description="Tus citas, propinas y comisiones del día."
          title="Mi día"
        />
        <EmptyState
          description="Tu cuenta no tiene un negocio activo asignado."
          title="Sin negocio"
        />
      </div>
    );
  }

  if (!branch) {
    return (
      <div className="space-y-6">
        <AdminPageHeader
          description={organization.nombre}
          title="Mi día"
        />
        <EmptyState
          description={`${organization.nombre} no tiene una sucursal activa para operar.`}
          title="No hay sucursales activas"
        />
      </div>
    );
  }

  requireAccessPermission(context.access, "agenda.ver");

  const fecha = todayDateInput(timeZone);
  const bounds = dayBoundsUtc(fecha, timeZone);
  if (!bounds) {
    return (
      <div className="space-y-6">
        <AdminPageHeader description={branch.nombre} title="Mi día" />
        <EmptyState description="No se pudo resolver el día actual." title="Fecha inválida" />
      </div>
    );
  }

  const db = getDatabase();
  const puedeVerAlergias = hasPermission(context.access, "expedientes.alergias_ver");
  const puedeAlergiaPrivada = hasPermission(context.access, "expedientes.privado");

  const miDia = await cargarMiDia(db, {
    organizacionId: organization.id,
    sucursalId: branch.id,
    usuarioId: user.id,
    iniciaAt: bounds.iniciaAt,
    terminaAt: bounds.terminaAt,
    puedeVerAlergias,
    puedeAlergiaPrivada,
  });

  const citaRows = miDia?.citas ?? [];

  const propinas = Number(miDia?.propinasTotal ?? 0);
  const comisiones = Number(miDia?.comisionesTotal ?? 0);

  const citasSerializadas: MiDiaCita[] = citaRows.map(({ alergias, ...row }) => ({
    ...row,
    clienteNombre: row.clienteNombre ?? GLOSARIO.clienteDePaso,
    clienteNotas: conAlergias(row.clienteNotas, alergias ?? undefined),
  }));

  // Cuando hay citas operables, la acción primaria la marca el board (la
  // siguiente cita del profesional); si no, la lleva "Ver agenda".
  const hayAccionable = citasSerializadas.some((c) =>
    ["pendiente", "confirmada", "en_proceso"].includes(c.estado),
  );

  return (
    <div className="space-y-6">
      <AdminPageHeader
        actions={
          <Button
            data-action-clave={hayAccionable ? undefined : "1"}
            data-action-id="mi_dia.agenda.abrir"
            nativeButton={false}
            render={<Link href={buildAdminHref("/agenda", { organizationId: organization.id, sucursalId: branch.id })} />}
            size="lg"
            variant="outline"
          >
            Ver agenda
          </Button>
        }
        description={branch.nombre}
        title="Mi día"
      />
      <MiDiaBoard
        citas={citasSerializadas}
        currency={currency}
        fecha={fecha}
        organizationId={organizationId ?? organization.id}
        resumen={{
          completadas: citasSerializadas.filter((cita) => cita.estado === "completada").length,
          pendientes: citasSerializadas.filter((cita) =>
            ["pendiente", "confirmada", "en_proceso"].includes(cita.estado),
          ).length,
          propinas,
          comisiones,
        }}
        sucursalId={branch.id}
        timeZone={timeZone}
      />
      <Button
        aria-label="Ver agenda"
        className="fixed bottom-20 right-4 z-30 rounded-full shadow-lg lg:hidden"
        data-action-id="mi_dia.agenda.abrir.fab"
        nativeButton={false}
        render={<Link href={buildAdminHref("/agenda", { organizationId: organization.id, sucursalId: branch.id })} />}
        size="touch"
        variant="outline"
      >
        Ver agenda
      </Button>
    </div>
  );
}
